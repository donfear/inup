import { vi } from 'vitest'
import type { PostOptions } from '../../src/shared/http/post'

/*
 * Careful: this is not the way the shipped CLI goes. It sends the advisory request over `node:http`
 * (src/shared/http/post.ts). The tests that stand in for the registry by stubbing `fetch` get it
 * there instead, so they say nothing about the transport. What does, against a real server and
 * with this turned off: test/integration/advisory-request.test.ts and advisory-report.test.ts.
 */
vi.mock('../../src/shared/http/post', () => ({
  post: async (url: URL, { headers, body, signal, onBody }: PostOptions) => {
    const init = { method: 'POST', headers, body, signal, redirect: 'manual' } as const
    const answer = await fetch(url.href, init)
    if (answer.ok) onBody?.()
    return answer
  },
}))
