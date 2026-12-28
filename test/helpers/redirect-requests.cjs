/**
 * For a CLI in a process of its own: `node --require redirect-requests.cjs dist/cli.js`.
 *
 * Every HTTP request goes to the server of `recordRegistries` on TEST_PORT, whatever its host. A
 * connection to anywhere else is refused and said on stderr. TEST_EXEC_PATH is where the program
 * finds its Node.js, and so the npm beside it.
 */
const http = require('node:http')
const https = require('node:https')
const { Socket } = require('node:net')

const port = Number(process.env.TEST_PORT)
if (process.env.TEST_SHOW_ENV) {
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(home|path|prefix|userprofile|npm_config.*|test_.*)$/i.test(name)) console.error(`ENV ${name}=${value.slice(0, 160)}`)
  }
}
process.execPath = process.env.TEST_EXEC_PATH || process.execPath

const { request } = http
const redirected = (protocol) => (options, callback) =>
  request(
    {
      ...options,
      protocol: 'http:',
      hostname: '127.0.0.1',
      port,
      agent: undefined,
      headers: {
        ...options.headers,
        'x-test-origin': `${protocol}//${options.hostname}:${options.port ?? ''}`,
      },
    },
    callback
  )
http.request = redirected('http:')
https.request = redirected('https:')

const { fetch } = globalThis
globalThis.fetch = (input, init = {}) => {
  const url = new URL(input)
  return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
    ...init,
    headers: { ...init.headers, 'x-test-origin': url.origin },
  })
}

const { connect } = Socket.prototype
Socket.prototype.connect = function (...args) {
  // node:http hands over its arguments as one normalized list.
  const [options] = args.flat()
  if (Number(options.port) === port) return Reflect.apply(connect, this, args)
  console.error(`REFUSED: a connection to ${options.host}:${options.port}`)
  return this.destroy(new Error('a test may not leave this machine'))
}
