import { describe, expect, it } from 'vitest'
import { measure } from '../../lab/metrics.mts'

describe('measure', () => {
  const list = (at: number, total: number, loading: boolean) => ({
    ...{ at, bytes: 1024, clears: 0, alternate: true },
    lines: [
      '  inup (npm) - Deps, Dev, Peer, Optional',
      `  Showing 1-${Math.min(total, 9)} of ${total} packages`,
      ...(loading ? [`  Loading packages... (${total}/1200 checked)`] : []),
    ],
  })

  it('counts a list as loaded after the last "Loading", not at a frame that came before it', () => {
    // inup 1.9.1 shows the first packages before it says that it loads more.
    const paints = [list(900, 4, false), list(950, 9, true), list(7200, 1200, true)]
    expect(measure([...paints, list(7300, 1206, false), list(8000, 1206, false)])).toMatchObject({
      opened: 900,
      loaded: 7300,
      updates: 4,
      longestPause: 6250,
    })
    expect(measure(paints).loaded).toBeNull()
  })
})
