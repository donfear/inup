import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFrameScheduler } from '../../../../src/features/interactive/session/frame-scheduler'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
})

function scheduler(draw = vi.fn()) {
  const fail = vi.fn()
  return { frames: createFrameScheduler(draw, fail), draw, fail }
}

describe('when the picker draws', () => {
  it('draws once for any number of keys, and again for the next read', async () => {
    const { frames, draw } = scheduler()
    for (let key = 0; key < 5; key++) frames.afterKeys(false)
    expect(draw).not.toHaveBeenCalled()
    await tick()
    expect(draw).toHaveBeenCalledTimes(1)

    frames.afterKeys(false)
    await tick()
    expect(draw).toHaveBeenCalledTimes(2)
  })

  it('draws once for keys after it had to draw between them', async () => {
    const { frames, draw } = scheduler()
    frames.afterKeys(false)
    frames.catchUp()
    frames.afterKeys(true)
    await tick()
    expect(draw).toHaveBeenCalledTimes(2)
  })

  it('has nothing to catch up with after keys that only scrolled', async () => {
    const { frames, draw } = scheduler()
    frames.afterKeys(true)
    frames.catchUp()
    expect(draw).not.toHaveBeenCalled()
    frames.flush()
    expect(draw).toHaveBeenCalledTimes(1)
  })

  it('flushes what keys wait for, not what the background does', () => {
    const { frames, draw } = scheduler()
    frames.inBackground()
    frames.flush()
    expect(draw).not.toHaveBeenCalled()
    vi.advanceTimersByTime(16)
    expect(draw).toHaveBeenCalledTimes(1)
  })

  it('draws nothing once stopped, whoever asks', async () => {
    const { frames, draw } = scheduler()
    frames.inBackground()
    frames.afterKeys(false)
    frames.stop()
    frames.afterKeys(false)
    frames.inBackground()
    frames.flush()
    frames.catchUp()
    await tick()
    vi.advanceTimersByTime(100)
    expect(draw).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['keys', 'background'])('hands on what a frame for %s throws', async (from) => {
    const error = new Error('renderer exploded')
    const { frames, fail } = scheduler(
      vi.fn(() => {
        throw error
      })
    )
    if (from === 'keys') frames.afterKeys(false)
    else frames.inBackground()
    await tick()
    vi.advanceTimersByTime(16)
    expect(fail).toHaveBeenCalledExactlyOnceWith(error)
  })
})
