import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A `--json` run as it is shipped, against a real registry on this machine: whatever happens to the
 * advisory request, the report has the advisories or says that they could not be checked.
 */

// The other tests answer the advisory request through a stubbed `fetch`.
vi.unmock('../../src/shared/http/post')

vi.mock('../../src/shared/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/config')>()),
  AUDIT_TIMEOUT_MS: 400,
  AUDIT_BODY_TIMEOUT_MS: 800,
}))

import { runCli } from '../../src/cli'
import { getDebugLogPath } from '../../src/shared/debug-logger'
import { advisoryEndpoint } from '../helpers/advisory-endpoint'

const TOKEN = 'made-up-token-of-the-report-test'
// The declared version has a hole, and so has the one with the `latest` tag. 2.0.0 is above the tag
// and has none, which only a second request can tell.
const HOLES = {
  vuln: [{ ghsa: 'GHSA-1', severity: 'high', ranges: { 1: '<1.2.0', 2: '>=3.0.0' } }],
}
const PACKUMENT = {
  name: 'vuln',
  'dist-tags': { latest: '1.1.0' },
  versions: Object.fromEntries(
    ['1.0.0', '1.1.0', '2.0.0', '3.0.0'].map((version) => [version, { name: 'vuln', version }])
  ),
}

/** What the registry does with the nth advisory request. */
type Advisories = (
  usual: () => void,
  request: { n: number; response: ServerResponse; socket: Socket; answer: string }
) => void

let dir: string
let close: () => Promise<unknown>
let advisories: Advisories
let posted: { path: string; token: string | undefined }[]
let printed: string
let warned: string
const originalExitCode = process.exitCode

beforeEach(async () => {
  posted = []
  printed = ''
  warned = ''
  advisories = (usual) => usual()
  const endpoint = advisoryEndpoint(HOLES)
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = []
    incoming.on('data', (chunk) => chunks.push(chunk))
    incoming.on('end', async () => {
      if (incoming.method !== 'POST') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(PACKUMENT))
        return
      }
      posted.push({ path: String(incoming.url), token: incoming.headers.authorization })
      const n = posted.length
      const answer = await (
        await endpoint.fetch('', { body: String(Buffer.concat(chunks)) })
      ).text()
      const usual = () => response.writeHead(200).end(answer)
      advisories(usual, { n, response, socket: incoming.socket, answer })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`
  close = () => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  }
  dir = mkdtempSync(join(tmpdir(), 'inup-advisory-'))
  writeFileSync(join(dir, '.npmrc'), `registry=http://${host}/\n//${host}/:_authToken=${TOKEN}\n`)
  writeFileSync(join(dir, 'package-lock.json'), '{}\n')
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: 'p', dependencies: { vuln: '1.0.0' } }, null, 2)}\n`
  )
})

afterEach(async () => {
  vi.restoreAllMocks()
  process.exitCode = originalExitCode
  await close()
  rmSync(dir, { recursive: true, force: true })
})

async function report() {
  vi.spyOn(console, 'log').mockImplementation((text) => {
    printed += `${text}\n`
  })
  vi.spyOn(console, 'error').mockImplementation((text) => {
    warned += `${text}\n`
  })
  await runCli({
    dir,
    exclude: '',
    maxDepth: '10',
    native: false,
    packages: [],
    json: true,
    debug: true,
    minimumReleaseAge: '0',
  } as any)
  const log = readFileSync(getDebugLogPath() as string, 'utf-8')
  expect(`${printed}${warned}${log}`).not.toContain(TOKEN)
  return JSON.parse(printed)
}

function expectFound({ outdated, summary }: any) {
  expect(outdated[0].vulnerability).toMatchObject({ count: 1, notOfferedFix: { version: '2.0.0' } })
  expect(summary.auditFailed).toBe(0)
}

describe('the advisories in a --json report', () => {
  it('are found, with the token sent to the registry', async () => {
    expectFound(await report())
    // For the declared version, for the versions of the report, and for a fix that isn't on offer.
    expect(posted.map((one) => one.token)).toEqual(Array(3).fill(`Bearer ${TOKEN}`))
  })

  it('are found behind a redirect', async () => {
    advisories = (usual, { response }) => {
      if (posted.at(-1)?.path === '/moved') return usual()
      response.writeHead(307, { location: '/moved' }).end()
    }

    expectFound(await report())
  })

  it('are found in a gzip answer', async () => {
    advisories = (_usual, { response, answer }) => {
      response.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(answer))
    }

    expectFound(await report())
  })

  it('are found when the server has closed the connection that was kept', async () => {
    advisories = (usual, { n, socket }) => {
      if (n === 2) socket.destroy()
      else usual()
    }

    expectFound(await report())
    expect(posted).toHaveLength(4)
  })

  it.each([
    ['API returned HTTP 401', (({ response }) => response.writeHead(401).end()) as Refusal],
    ['no answer within 0.4 s', (() => {}) as Refusal],
    [
      'terminated',
      (({ response, answer }) => {
        response.writeHead(200)
        response.write(answer.slice(0, 20), () => response.socket?.destroy())
      }) as Refusal,
    ],
  ])('are reported as unchecked: %s', async (message, refuse) => {
    advisories = (_usual, request) => refuse(request)

    const { outdated, summary, unaudited } = await report()

    expect(unaudited).toEqual([expect.objectContaining({ reason: message })])
    expect(summary.auditFailed).toBe(1)
    expect(outdated[0].auditFailed).toBe(true)
    expect(outdated[0]).not.toHaveProperty('advisoriesByVersion')
    expect(warned).toContain(`vulnerabilities could not be checked`)
    expect(warned).toContain(message)
  })
})

type Refusal = (request: Parameters<Advisories>[1]) => void
