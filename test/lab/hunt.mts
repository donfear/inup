import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Finding } from './checks.mts'
import { publish } from './evidence.mts'
import { parseKeys } from './fuzz.mts'
import type { Issue, IssueStore, NewIssue } from './issues.mts'
import {
  mainFinding,
  randomUpgrade,
  runUpgrade,
  shrinkCase,
  traitsOf,
  type UpgradeCase,
} from './upgrades.mts'

// Connects what finds bugs with the list of issues.

export interface UpgradeFailure {
  seed: number
  found: Finding
  traits: string[]
  /** The smallest repository that still fails the same way. */
  small: UpgradeCase
}

export const describeFailure = ({ found, traits }: UpgradeFailure) =>
  `${found.check}${traits.length > 0 ? ` with ${traits.join(', ')}` : ''}`

/** Runs one random upgrade. A failure that is `explained` is not looked into. */
export async function tryUpgrade(
  seed: number,
  cli: string | undefined,
  explained: (check: string, traits: string[]) => boolean = () => false
): Promise<UpgradeFailure | null> {
  const one = randomUpgrade(seed)
  const findings = await runUpgrade(one, cli)
  if (findings.length === 0) return null
  const { check } = mainFinding(findings)
  if (explained(check, traitsOf(one))) return null
  const small = await shrinkCase(one, async (candidate) =>
    (await runUpgrade(candidate, cli).catch(() => [])).some((again) => again.check === check)
  )
  const found = (await runUpgrade(small, cli)).find((again) => again.check === check)
  return { seed, found: found ?? mainFinding(findings), traits: traitsOf(small), small }
}

/** Issues found by one hunt: every known one is counted once, however often it turned up. */
export class Catch {
  readonly added = new Set<number>()
  readonly known = new Set<number>()
  private readonly store: IssueStore

  constructor(store: IssueStore) {
    this.store = store
  }

  /** Whether an issue explains the failure already. */
  explains(check: string, traits: string[]): boolean {
    const issue = this.store.known(check, traits)
    if (issue && !this.added.has(issue.id) && !this.known.has(issue.id)) {
      this.known.add(issue.id)
      this.store.seenAgain(issue)
    }
    return issue !== undefined
  }

  add(found: NewIssue): void {
    // Something else may have added it while this one was made smaller.
    if (this.explains(found.check, found.traits)) return
    const { issue, isNew } = this.store.record(found)
    if (isNew) this.added.add(issue.id)
    else if (!this.added.has(issue.id)) this.known.add(issue.id)
    if (isNew) console.log(`✗ new issue ${issue.id}: ${issue.title}`)
  }

  addUpgrade(failure: UpgradeFailure): void {
    const { found, traits, small } = failure
    const title = describeFailure(failure)
    const evidence = found.detail
    this.add({ check: found.check, traits, title, evidence, again: 'upgrade {id}', data: small })
  }

  /** Something wrong on the screen. A busy machine can cause one too, so it has to happen again. */
  addPicker(name: string, { check, detail, screen }: Finding, again: string): void {
    const command = again.replace('pnpm lab ', '')
    const times = Array.from({ length: 5 }, () => runLab(command)).filter((code) => code === 1)
    if (times.length === 0) {
      console.log(`? ${name}: ${check} was seen once and not in 5 more tries (${again})`)
      return
    }
    // The same words about another package or number are the same bug.
    const words = detail.replace(/\d+|"[^"]*"/g, '…').replace(/\s*[,\n]\s*/g, ' ')
    this.add({
      check,
      traits: [name.startsWith('fuzz-') ? 'random keys' : name, words.slice(0, 120)],
      title: `${check} in the picker: ${detail.split('\n')[0].slice(0, 80)}`,
      evidence: `${detail}\n\nSeen in ${times.length} of 5 more tries.\n\n\`\`\`\n${screen ?? ''}\n\`\`\``,
      again: command,
    })
  }
}

/** Runs `pnpm lab <args>` and returns its exit code: 1 means it found something. */
export function runLab(args: string, cli?: string): number | null {
  const words = [process.execPath, process.argv[1]].map((word) => JSON.stringify(word))
  const build = cli ? ` --cli ${JSON.stringify(cli)}` : ''
  return spawnSync(`${words.join(' ')} ${args}${build}`, { shell: true, stdio: 'ignore' }).status
}

/** Runs the command of every issue, or of some. What no longer fails is fixed. */
export function checkIssues(store: IssueStore, ids: number[], cli?: string): number {
  const chosen =
    ids.length > 0
      ? ids.map((id) => store.get(id))
      : store.all().filter(({ status }) => status !== 'fixed' && status !== 'rejected')
  let left = 0
  for (const issue of chosen) {
    const code = issue.again ? runLab(issue.again, cli) : null
    if (code !== 0) left++
    // A build from somewhere else, or a branch in review, says nothing about this checkout.
    else if (!cli && issue.status !== 'review') store.fixed(issue.id)
    const verdict = code === 0 ? '✓ gone        ' : code === 1 ? '✗ still there ' : '? look by hand'
    console.log(`${verdict} ${String(issue.id).padStart(3)}  ${issue.title}`)
  }
  return left > 0 ? 1 : 0
}

/** One half of a comparison: what is wrong with this build, and a picture of it. */
async function look(issue: Issue, store: IssueStore, picture: string, cli?: string) {
  if (issue.again.startsWith('upgrade ')) {
    return runUpgrade(store.dataOf(issue.id) as UpgradeCase, cli, picture)
  }
  const { pictureOf } = await import('./fuzz.mts')
  const keys = /^replay (?:--preset (\S+) )?(?:--size (\d+)x(\d+) )?'?([^']*)'?$/.exec(issue.again)
  if (!keys)
    throw new Error(`no picture can be made of "${issue.again}", only of upgrade and replay`)
  const [, preset = 'mixed', columns = '120', rows = '40', pressed] = keys
  const session = { preset, columns: Number(columns), rows: Number(rows), keys: parseKeys(pressed) }
  return pictureOf(session, picture, cli)
}

/** Markdown for a pull request: every issue before and after, with pictures. */
export async function compareBuilds(
  store: IssueStore,
  ids: number[],
  before: string,
  { cli, folder, share }: { cli?: string; folder: string; share: boolean }
): Promise<string> {
  mkdirSync(folder, { recursive: true })
  const pictures: Record<string, string> = {}
  const parts: string[] = []
  for (const id of ids) {
    const issue = store.get(id)
    const sides: string[] = []
    for (const [name, build] of [
      ['before', before],
      ['after', cli],
    ] as const) {
      const file = `${id}-${name}.png`
      pictures[file] = join(folder, file)
      const findings = await look(issue, store, pictures[file], build)
      const lines = findings.map(({ check, detail }) => `- \`${check}\`: ${detail.split('\n')[0]}`)
      sides.push(
        `**${name === 'before' ? 'Before' : 'After'}**\n\n${lines.join('\n') || 'Nothing wrong.'}\n\n![${name}](${file})`
      )
    }
    parts.push(`### ${issue.title}\n\n${sides.join('\n\n')}`)
  }
  const text = parts.join('\n\n')
  if (!share) return text.replace(/\]\((\d+-(?:before|after)\.png)\)/g, `](${folder}/$1)`)
  const urls = publish(process.cwd(), folder.split('/').at(-1) as string, pictures)
  return text.replace(/\]\((\d+-(?:before|after)\.png)\)/g, (_, file) => `](${urls[file]})`)
}
