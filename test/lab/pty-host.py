"""Run a command in a pseudo-terminal, for test/lab/terminal.mts.

    python3 -I pty-host.py 120x40 <command> [args...]

stdin   keystrokes for the command; closing it kills the command
stdout  records of what happened when: a type, milliseconds since launch, a length, that many bytes
        "D": something was drawn    "K": a key reached the command
fd 3    control lines: "resize 80x24" or "signal WINCH"
fd 4    one JSON line once the command has exited: how it ended, what it cost (on macOS also
        how many instructions it ran), and whether it gave the terminal back the way it got it
"""

import ctypes
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

# Output closer together than this is one update of the screen. A pseudo-terminal passes on about
# a kilobyte at a time, so a single write by the command arrives here in many pieces.
SAME_UPDATE_SECONDS = 0.003

CONTROL, STATUS = 3, 4


def settings(fd):
    flags = termios.tcgetattr(fd)[:4]
    flags[3] &= ~termios.PENDIN  # The kernel's own mark for typed keys that nobody has read.
    return flags


def set_size(fd, size):
    columns, rows = (int(part) for part in size.split("x"))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def instructions(pid):
    """How many instructions the processor ran for `pid`, once it has ended. None but on macOS, and
    on a Mac with no counter to ask, as a virtual one.
    """
    if sys.platform != "darwin":
        return None
    libc = ctypes.CDLL(None)
    siginfo = ctypes.create_string_buffer(256)
    # waitid(P_PID, …, WEXITED | WNOWAIT): wait, but leave it there to be asked about.
    if libc.waitid(1, pid, siginfo, 0x04 | 0x20):
        return None
    usage = (ctypes.c_uint64 * 64)()
    # RUSAGE_INFO_V4, where ri_instructions is the 32nd number of 8 bytes.
    # It answers 0 where nothing counts: no program that ran did so without an instruction.
    return None if libc.proc_pid_rusage(pid, 4, usage) else usage[31] or None


def shell(fd, report):
    """Run the command the way a shell does, and tell `report` how it left the terminal.

    A terminal is taken away the moment its session leader exits, settings and all. So the
    leader is this process, which outlives the command, like the shell a user starts inup from.
    """
    os.setsid()
    fcntl.ioctl(fd, termios.TIOCSCTTY, 0)
    for target in (0, 1, 2):
        os.dup2(fd, target)
    before = settings(0)
    pid = os.fork()
    if pid == 0:
        signal.signal(signal.SIGINT, signal.SIG_DFL)
        os.closerange(3, 256)
        os.execvp(sys.argv[2], sys.argv[2:])
    os.write(report, b"%d\n" % pid)
    retired = instructions(pid)
    _, status, usage = os.wait4(pid, 0)
    code = os.waitstatus_to_exitcode(status)
    result = {
        "exitCode": code if code >= 0 else None,
        "signal": signal.Signals(-code).name if code < 0 else None,
        "cpuMs": round((usage.ru_utime + usage.ru_stime) * 1000),
        # Kilobytes on Linux, bytes on macOS.
        "maxRssMb": round(usage.ru_maxrss / (1024 if sys.platform != "darwin" else 1024 * 1024)),
        "instructions": retired,
        "terminalRestored": before == settings(0),
    }
    termios.tcdrain(1)
    os.write(report, json.dumps(result).encode() + b"\n")


# Ctrl+C in the lab's terminal is for the lab, which then ends this. The one typed here is for the
# command, not for the shell around it.
signal.signal(signal.SIGINT, signal.SIG_IGN)
master, slave = pty.openpty()
set_size(slave, sys.argv[1])
report_read, report_write = os.pipe()
leader = os.fork()
if leader == 0:
    os.close(master)
    shell(slave, report_write)
    os._exit(0)
os.close(slave)
os.close(report_write)
command = int(os.fdopen(os.dup(report_read), "rb", 0).readline())


def stop(*_):
    try:
        os.killpg(leader, signal.SIGKILL)
    except ProcessLookupError:
        pass
    os._exit(1)


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGPIPE, stop)  # The lab is gone.


started = time.monotonic()


def record(kind, at, data):
    os.write(1, struct.pack(">cdI", kind, (at - started) * 1000, len(data)) + data)


def forward(timeout):
    """Pass one update of the screen on. False when there was nothing."""
    data = b""
    at = 0.0
    while select.select([master], [], [], SAME_UPDATE_SECONDS if data else timeout)[0]:
        try:
            piece = os.read(master, 65536)
        except OSError:
            break
        if not piece:
            break
        data += piece
        at = time.monotonic()
    if data:
        record(b"D", at, data)
    return bool(data)


def control(line):
    verb, _, value = line.partition(" ")
    if verb == "resize":
        # The kernel tells the command about a real size change by itself.
        set_size(master, value)
    elif verb == "signal":
        os.kill(command, getattr(signal, "SIG" + value))


pending = b""
inputs = [master, 0, CONTROL, report_read]
while True:
    ready = select.select(inputs, [], [])[0]
    if master in ready and not forward(0):
        inputs.remove(master)
    if 0 in ready:
        keys = os.read(0, 4096)
        if not keys:
            stop()
        os.write(master, keys)
        record(b"K", time.monotonic(), keys)
    if CONTROL in ready:
        data = os.read(CONTROL, 4096)
        if not data:
            inputs.remove(CONTROL)
        pending += data
        *lines, pending = pending.split(b"\n")
        for line in lines:
            try:
                control(line.decode())
            except ProcessLookupError:
                pass
    if report_read in ready:
        report = os.read(report_read, 4096)
        break

while forward(0.05):
    pass
os.write(STATUS, report)
