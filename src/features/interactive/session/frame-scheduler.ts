/** Background work draws at most once in this time. */
const BACKGROUND_FRAME_MS = 16

/**
 * Decides when the picker draws. Keys that arrive together share one frame, which is drawn as soon
 * as the last of them is handled, before anything else gets a turn: a single key waits for nothing.
 * What happens in the background is drawn at most once in 16 ms, and with the keys if they are
 * first.
 *
 * `fail` takes what a frame throws when nobody is there to catch it.
 */
export function createFrameScheduler(draw: () => void, fail: (error: unknown) => void) {
  let keysDue = false
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Whether what is on screen may show something else than what would be drawn now. */
  let stale = false
  let stopped = false

  const clear = () => {
    keysDue = false
    clearTimeout(timer)
    timer = undefined
  }

  const now = () => {
    clear()
    stale = false
    draw()
  }

  const drawWhenDue = () => {
    try {
      now()
    } catch (error) {
      fail(error)
    }
  }

  return {
    now,

    /** A key changed the view. `onlyScrolled` when a box moved and shows nothing new. */
    afterKeys(onlyScrolled: boolean): void {
      if (stopped) return
      stale ||= !onlyScrolled
      if (keysDue) return
      clear()
      keysDue = true
      // Runs when the keys of this read are all handled, and before the next event.
      process.nextTick(() => {
        if (keysDue) drawWhenDue()
      })
    },

    inBackground(): void {
      if (stopped) return
      stale = true
      if (keysDue || timer !== undefined) return
      timer = setTimeout(drawWhenDue, BACKGROUND_FRAME_MS)
    },

    /** Draws the frame that keys are still waiting for, before something that would lose it. */
    flush(): void {
      if (keysDue) now()
    },

    /** For what reads something the last frame worked out, such as how far a box scrolls. */
    catchUp(): void {
      if (stale) now()
    },

    /** For good: nothing is drawn after this. */
    stop(): void {
      clear()
      stopped = true
      stale = false
    },
  }
}
