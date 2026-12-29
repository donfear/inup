/**
 * For a CLI in a process of its own: `node --require redirect-requests.cjs dist/cli.js`.
 *
 * Every HTTP request goes to the server of `recordRegistries` on TEST_PORT, whatever its host. A
 * connection to anywhere else is refused and said on stderr. TEST_EXEC_PATH is where the program
 * finds its Node.js, and so the npm beside it. The system names another folder of the user than HOME, as
 * it can on Windows: one that doesn't exist.
 */
const http = require('node:http')
const https = require('node:https')
const { Socket } = require('node:net')
const os = require('node:os')
const { join } = require('node:path')

const port = Number(process.env.TEST_PORT)
process.execPath = process.env.TEST_EXEC_PATH || process.execPath
os.homedir = () => join(process.env.HOME, '..', 'profile')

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
