import { createServer } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createCliProject } from '../helpers/cli-project'

/*
 * A package lookup that ends without an answer. Only the built CLI shows what comes of it: a request
 * that never settles leaves Node.js nothing to do, and it exits without a report.
 */
describe('a lookup that is answered by 101 Switching Protocols', () => {
  let project: Awaited<ReturnType<typeof createCliProject>>
  const open = new Set<Socket>()
  // The server leaves HTTP, and the connection open.
  const server = createServer((_request, response) => {
    response.socket?.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
    )
  }).on('connection', (socket) => open.add(socket))

  beforeAll(async () => {
    project = await createCliProject({})
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  }, 120_000)

  afterAll(async () => {
    for (const socket of open) socket.destroy()
    server.close()
    await project.close()
  })

  it('is reported as a package that could not be looked up', async () => {
    const { port } = server.address() as AddressInfo
    project.reset({ 'package.json': { name: 'p', dependencies: { left: '1.0.0' } } })
    project.write('.npmrc', `registry=http://127.0.0.1:${port}/\n`)

    const run = await project.inup(['--check', '--no-audit', '--minimum-release-age', '0'])

    expect(run.stdout).toContain('1 package(s) could not be checked')
    expect(run.exitCode).toBe(2)
  }, 60_000)
})
