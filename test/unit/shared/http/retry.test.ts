import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isCongestionStatus,
  isRetryableStatus,
  parseRetryAfterMs,
  sleep,
} from '../../../../src/shared/http/retry'

describe('isRetryableStatus', () => {
  it('retries timeouts, rate limits, and server errors', () => {
    expect(isRetryableStatus(408)).toBe(true)
    expect(isRetryableStatus(429)).toBe(true)
    expect(isRetryableStatus(500)).toBe(true)
    expect(isRetryableStatus(503)).toBe(true)
    expect(isRetryableStatus(599)).toBe(true)
  })

  it('does not retry client errors or success', () => {
    expect(isRetryableStatus(200)).toBe(false)
    expect(isRetryableStatus(404)).toBe(false)
    expect(isRetryableStatus(499)).toBe(false)
  })
})

describe('isCongestionStatus', () => {
  it('flags only explicit congestion signals', () => {
    expect(isCongestionStatus(429)).toBe(true)
    expect(isCongestionStatus(503)).toBe(true)
    expect(isCongestionStatus(500)).toBe(false)
    expect(isCongestionStatus(408)).toBe(false)
  })
})

describe('parseRetryAfterMs', () => {
  it('returns null when the header is absent or empty', () => {
    expect(parseRetryAfterMs(undefined)).toBeNull()
    expect(parseRetryAfterMs('')).toBeNull()
    expect(parseRetryAfterMs('   ')).toBeNull()
    expect(parseRetryAfterMs([])).toBeNull()
  })

  it('parses delta-seconds into milliseconds', () => {
    expect(parseRetryAfterMs('5')).toBe(5000)
    expect(parseRetryAfterMs('0')).toBe(0)
    expect(parseRetryAfterMs('2.5')).toBe(2500)
  })

  it('rejects negative delta-seconds', () => {
    expect(parseRetryAfterMs('-3')).toBeNull()
  })

  it('uses the first value of an array header', () => {
    expect(parseRetryAfterMs(['7', '9'])).toBe(7000)
  })

  it('parses an HTTP-date relative to now', () => {
    const now = 1_700_000_000_000
    const date = new Date(now + 30_000).toUTCString()

    expect(parseRetryAfterMs(date, now)).toBe(30_000)
  })

  it('clamps HTTP-dates in the past to zero', () => {
    const now = 1_700_000_000_000
    const date = new Date(now - 30_000).toUTCString()

    expect(parseRetryAfterMs(date, now)).toBe(0)
  })

  it('returns null for unparseable values', () => {
    expect(parseRetryAfterMs('soon')).toBeNull()
  })
})

describe('sleep', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves after the given delay', async () => {
    vi.useFakeTimers()
    const resolved = vi.fn()

    const promise = sleep(1000).then(resolved)
    await vi.advanceTimersByTimeAsync(999)
    expect(resolved).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await promise
    expect(resolved).toHaveBeenCalledOnce()
  })

  it('ends the wait at once when its signal does, and leaves no timer behind', async () => {
    vi.useFakeTimers()
    const stopped = new AbortController()
    const waiting = expect(sleep(1000, stopped.signal)).rejects.toBe('stopped')

    stopped.abort('stopped')

    await waiting
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not wait on a signal that has ended already', async () => {
    vi.useFakeTimers()

    await expect(sleep(1000, AbortSignal.abort('stopped'))).rejects.toBe('stopped')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops listening to the signal once the time is up', async () => {
    vi.useFakeTimers()
    const stopped = new AbortController()
    const remove = vi.spyOn(stopped.signal, 'removeEventListener')
    const waiting = sleep(1000, stopped.signal)

    await vi.advanceTimersByTimeAsync(1000)

    await expect(waiting).resolves.toBeUndefined()
    expect(remove).toHaveBeenCalledOnce()
  })
})
