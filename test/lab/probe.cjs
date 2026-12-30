// Loaded into the inup process under test (NODE_OPTIONS=--require). It does three things and
// changes nothing else about the run:
//
// - Requests to public hosts (api.github.com, registry.npmjs.org, …) go to the lab's own server
//   instead, so a run is offline and repeatable. The project's .npmrc already sends registry
//   lookups there; this covers the hosts inup has built in, and lookups that miss the .npmrc.
//   Any other connection is refused and written down, and the native core, which connects without
//   Node, stays off: a checkout has one after `pnpm native:build`.
// - The event loop is watched. While it is blocked nothing is drawn and no key is handled, so a
//   block is what a user feels as a freeze. The spans are written out when the process exits,
//   with the processor time and the memory that it took.
// - On SIGUSR2 it prints a mark that no terminal shows, as soon as every key and timer that was
//   waiting has been handled. The lab then knows that a key did nothing, instead of guessing it
//   from a screen that stays the same for a while, which a busy machine makes wrong.
'use strict'
const { INUP_LAB_CLI, INUP_LAB_ORIGIN, INUP_LAB_OUTSIDE, INUP_LAB_PROBE } = process.env

/**
 * The native core as inup is to see it. It connects by itself, past everything here, so what it is
 * asked to fetch from a public host is pointed at the lab on the way in. `taken` hears `true` when
 * inup takes the core: only then does it look for `fetchPackument`, having checked `abiVersion` and
 * `decodePackument`. It hears `false` when the core leaves a fetch to inup after all.
 */
function throughTheLab(core, origin, taken, asked = () => {}) {
  let left = false
  const fetchThroughTheLab = async (request) => {
    asked()
    const url = request.url.replace(/^https:\/\//, `${origin}/__host/`)
    const outcome = await core.fetchPackument({ ...request, url })
    if (outcome.kind === 'fallback') {
      left = true
      taken(false)
    }
    return outcome
  }
  return Object.create(core, {
    fetchPackument: {
      get: () => {
        taken(!left)
        return core.fetchPackument && fetchThroughTheLab
      },
    },
  })
}
module.exports = { throughTheLab }

// Only inup itself: NODE_OPTIONS is inherited, and package managers and workers are Node too.
if (process.argv[1] === INUP_LAB_CLI && require('node:worker_threads').isMainThread) {
  // The order in which a picker starts: its first lookup, its first screen with something to read,
  // and its check for a newer inup. In the order inup asks for them: milliseconds would depend on the
  // computer.
  const startOrder = []
  const began = (step) => {
    if (!startOrder.includes(step)) startOrder.push(step)
  }
  const asks = (path) => {
    if (path.endsWith('/inup/latest')) began('check')
    else if (!/advisories\/bulk|(^|\/)api\.(github\.com|npmjs\.org)\//.test(path)) began('lookup')
  }

  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input.url ?? input))
    asks(url.host === '127.0.0.1' ? url.pathname : `/${url.host}${url.pathname}`)
    if (url.hostname === '127.0.0.1') return realFetch(input, init)
    return realFetch(`${INUP_LAB_ORIGIN}/__host/${url.host}${url.pathname}${url.search}`, init)
  }
  // Registry lookups. The lab's registry is plain http, so https is always somebody else's.
  const http = require('node:http')
  const { request } = http
  http.request = (...args) => {
    asks(String(args[0]?.path ?? args[0]))
    return request.apply(http, args)
  }
  require('node:https').request = ({ headers, method, signal, ...to }, onResponse) => {
    const { hostname, port } = new URL(INUP_LAB_ORIGIN)
    const path = `/__host/${to.hostname}${to.path}`
    return http.request({ hostname, port, path, headers, method, signal }, onResponse)
  }

  // With INUP_LAB_NATIVE it may load it, and a run says whether inup took the core. Loading is not
  // enough: inup turns an incompatible one down and runs TypeScript.
  let isNative = false
  const { dlopen } = process
  process.dlopen = (module, ...rest) => {
    if (!process.env.INUP_LAB_NATIVE) throw new Error('the lab runs without the native core')
    dlopen.call(process, module, ...rest)
    module.exports = throughTheLab(
      module.exports,
      INUP_LAB_ORIGIN,
      (is) => {
        isNative = is
      },
      () => began('lookup')
    )
  }
  const { Socket } = require('node:net')
  const { connect } = Socket.prototype
  Socket.prototype.connect = function (...args) {
    const [to, second] = args.flat()
    const host = typeof to === 'object' ? to.host : typeof second === 'string' ? second : undefined
    if (host === undefined || /^(127\.0\.0\.1|::1|localhost)$/.test(host)) {
      return connect.apply(this, args)
    }
    require('node:fs').appendFileSync(INUP_LAB_OUTSIDE, `${host}\n`)
    return this.destroy(new Error(`the lab has no way to ${host}`))
  }

  const TICK_MS = 5
  const REPORT_ABOVE_MS = 30
  const blocked = []
  let last = performance.now()
  setInterval(() => {
    const now = performance.now()
    const late = now - last - TICK_MS
    if (late > REPORT_ABOVE_MS) blocked.push({ at: Math.round(last), ms: Math.round(late) })
    last = now
  }, TICK_MS).unref()

  if (require('node:tty').isatty(1)) {
    const { stripVTControlCharacters: plain } = require('node:util')
    const { write } = process.stdout
    process.stdout.write = function (chunk, ...rest) {
      if (plain(String(chunk)).trim()) began('screen')
      return write.call(this, chunk, ...rest)
    }
    const MARK = '\x1b]7777;idle\x07'
    // Timers that inup still has running: Esc, the next background frame, the pause before release
    // notes load. A long one, like the limit on a request, is not worth waiting for.
    const LONGEST_MS = 400
    const markWhenIdle = (since) => {
      const waiting = process.getActiveResourcesInfo().includes('Timeout')
      if (waiting && performance.now() - since < LONGEST_MS) {
        setTimeout(markWhenIdle, 5, since).unref()
      } else process.stdout.write(MARK)
    }
    process.on('SIGUSR2', () => {
      setTimeout(markWhenIdle, 30, performance.now()).unref()
    })
    // The first one says that the signal is safe to send: until now it would end the process.
    require('node:fs').writeSync(1, MARK)
  }

  process.on('exit', () => {
    const { user, system } = process.cpuUsage()
    const cpuMs = Math.round((user + system) / 1000)
    const memoryMb = Math.round(process.resourceUsage().maxRSS / 1024)
    const report = {
      ...{ startedAt: performance.timeOrigin, blocked, cpuMs, memoryMb, isNative, startOrder },
    }
    require('node:fs').writeFileSync(INUP_LAB_PROBE, JSON.stringify(report))
  })
}
