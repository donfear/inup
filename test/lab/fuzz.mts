import type { LaunchOptions } from './app.mts'
import type { Finding } from './checks.mts'
import { Random } from './presets.mts'
import { play } from './scenarios.mts'
import { saveScreenshot } from './screenshot.mts'
import { KEY_NAMES, type LabTerminal } from './terminal.mts'

/** A session anyone can play again: where it starts and what is pressed. `80x24` is a resize. */
export interface Session {
  preset: string
  columns: number
  rows: number
  keys: string[]
  /** More about how it starts. */
  launch?: Pick<LaunchOptions, 'network' | 'args'>
}

export const RESIZE = /^(\d+)x(\d+)$/

// How often a key comes up. Moving is what people do most; boxes hide the list, so they are rarer.
const WEIGHTS: Record<string, number> = {
  ...{ down: 8, up: 5, j: 2, k: 2, pagedown: 2, pageup: 2, g: 1, G: 1, home: 1, end: 1 },
  ...{ right: 4, left: 3, space: 5, m: 1, l: 1, u: 1, d: 2, p: 1, o: 1, v: 1, s: 1 },
  ...{ '/': 3, a: 1, c: 1, e: 1, r: 1, '@': 1, backspace: 2, enter: 3, esc: 3, tab: 1 },
  ...{ i: 2, '?': 1, '!': 1, t: 1, q: 1 },
}
const BAG = Object.entries(WEIGHTS).flatMap(([key, weight]) => Array<string>(weight).fill(key))
// Narrower than 60 columns the last column of versions is cut off, as documented.
const SIZES = ['160x45', '120x40', '100x30', '80x24', '70x16', '60x12']

/** The same seed gives the same project, window and keys. */
export function randomSession(seed: number, steps: number): Session {
  const random = new Random(seed)
  const preset = random.pick(['mixed', 'hostile', `random:${seed}`, `random:${seed}`])
  const keys = Array.from({ length: steps }, () =>
    random.chance(0.04) ? random.pick(SIZES) : random.pick(BAG)
  )
  return { preset, columns: 160, rows: random.int(14, 50), keys }
}

/** Plays a session and takes a picture where it ends, or where the first thing goes wrong. */
export async function pictureOf(session: Session, file: string, cli?: string): Promise<Finding[]> {
  return (await playSession(session, cli, (terminal) => saveScreenshot(terminal, file))).findings
}

/** Plays a session, checking the screen after every key. Stops at the first thing that is wrong. */
export async function playSession(
  session: Session,
  cli?: string,
  atEnd: (terminal: LabTerminal) => void = () => {}
) {
  const { preset, columns, rows, keys, launch } = session
  const options: LaunchOptions = { ...launch, preset, columns, rows, cli }
  const pressed: string[] = []
  const leftOut: string[] = []
  const result = await play(options, async (app, watch) => {
    await app.loaded()
    await watch.readList()
    for (const key of keys) {
      if (watch.findings.length > 0) break
      const { model } = watch
      const resize = RESIZE.exec(key)
      if (resize) {
        pressed.push(key)
        await app.terminal.resize(Number(resize[1]), Number(resize[2]))
        await watch.look(`after resizing to ${key}`)
        continue
      }
      // Leaving is for the scenarios: here the session goes on.
      if (model?.wouldLeave(key)) {
        leftOut.push(key)
        continue
      }
      pressed.push(key)
      await watch.press(key)
    }
    atEnd(app.terminal)
    return watch.quit()
  })
  return { ...result, keys: pressed, leftOut }
}

/** The shortest version of a failing session that still shows the same kind of problem. */
export async function shrink(session: Session, finding: Finding, cli?: string): Promise<Session> {
  let keys = session.keys
  const stillFails = async (candidate: string[]) => {
    const { findings } = await playSession({ ...session, keys: candidate }, cli)
    return findings.some((one) => one.check === finding.check)
  }
  for (
    let size = Math.ceil(keys.length / 2);
    size >= 1;
    size = size === 1 ? 0 : Math.ceil(size / 2)
  ) {
    // From the back: the last key is what shows the problem, the ones long before rarely matter.
    for (let end = keys.length - 1; end > 0; end -= size) {
      const candidate = [...keys.slice(0, Math.max(0, end - size)), ...keys.slice(end)]
      if (candidate.length < keys.length && (await stillFails(candidate))) keys = candidate
    }
  }
  return { ...session, keys }
}

export function parseKeys(text: string): string[] {
  const keys = text.split(/[\s,]+/).filter(Boolean)
  const unknown = keys.find(
    (key) => key.length > 1 && !KEY_NAMES.includes(key) && !RESIZE.test(key)
  )
  if (unknown)
    throw new Error(`unknown key "${unknown}": use a character, 80x24 or ${KEY_NAMES.join(', ')}`)
  return keys
}
