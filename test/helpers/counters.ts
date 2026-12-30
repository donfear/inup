import { spawnSync } from 'node:child_process'

/**
 * Whether this computer has to count the instructions of a program: a Mac, and not a virtual one, as
 * GitHub's Intel Mac is. Asked from the system, not from the reading under test.
 */
export const countsInstructions =
  process.platform === 'darwin' &&
  spawnSync('/usr/sbin/sysctl', ['-n', 'kern.hv_vmm_present'], { encoding: 'utf8' }).stdout ===
    '0\n'
