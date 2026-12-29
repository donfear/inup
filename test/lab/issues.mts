import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// What the lab has found, one Markdown file per bug: what happens, a command that shows it again,
// the cause and a proposed solution. Several agents can work from it: related issues share a theme,
// a theme is taken by one agent and becomes one pull request.

const STATUSES = ['open', 'question', 'taken', 'review', 'fixed', 'rejected'] as const
export type Status = (typeof STATUSES)[number]
const SEVERITIES = ['high', 'medium', 'low', '?']
const NOT_WRITTEN = '_Not written yet._'
const SAVED = /^```json\n(.*?)^```$/ms

export interface Issue {
  id: number
  path: string
  title: string
  status: Status
  severity: string
  /** Issues with the same theme are fixed together, in one pull request. */
  theme: string
  /** Who is fixing it, and where the fix can be reviewed. */
  by: string
  pr: string
  /** The rule that failed, and what is special about the project it failed on. */
  check: string
  traits: string[]
  /** Arguments for `pnpm lab` that show the bug: they exit with 1 while it is there. */
  again: string
  seen: number
  first: string
  last: string
  /** Where it is on its way to being fixed. */
  stage: string
}

export interface NewIssue {
  check: string
  traits: string[]
  title: string
  evidence: string
  /** `{id}` stands for the number the issue gets. */
  again: string
  /** Saved with the issue, for the command that shows it again. */
  data?: unknown
}

function stageOf(status: Status, body: string, by: string, pr: string): string {
  switch (status) {
    case 'open':
      return body.includes(NOT_WRITTEN) ? 'to look into' : 'ready to fix'
    case 'question':
      return 'needs an answer'
    case 'taken':
      return `taken by ${by}`
    case 'review':
      return `in review: ${pr}`
    default:
      return status
  }
}

/** Whether everything special about `simple` is also special about `other`. */
const partOf = (simple: string[], other: string[]) =>
  simple.length > 0 && simple.every((trait) => other.includes(trait))

export class IssueStore {
  private readonly directory: string
  /** The date and the build that findings are recorded with. */
  private readonly now: string

  constructor(directory: string, now: string) {
    this.directory = directory
    this.now = now
  }

  /** Issues live in the main checkout, so every worktree sees the same ones. Never in git. */
  static open(): IssueStore {
    const cwd = dirname(fileURLToPath(import.meta.url))
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    const shared = git('rev-parse', '--path-format=absolute', '--git-common-dir')
    const build = `${git('rev-parse', '--short', 'HEAD')}${git('status', '--porcelain') && '+'}`
    const today = new Date().toISOString().slice(0, 10)
    return new IssueStore(join(dirname(shared), '.lab', 'issues'), `${today} ${build}`)
  }

  private read(file: string): Issue {
    const path = join(this.directory, file)
    const [, head = '', body = ''] = readFileSync(path, 'utf8').split(/^---$/m)
    const field = (name: string) =>
      new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(head)?.[1].trim() ?? ''
    const status = field('status') as Status
    if (!STATUSES.includes(status)) {
      throw new Error(`${path}: the status is "${status}", use ${STATUSES.join(', ')}`)
    }
    const [by, pr] = [field('by'), field('pr')]
    return {
      id: Number.parseInt(file, 10),
      path,
      title: /^# (.*)$/m.exec(body)?.[1] ?? file,
      status,
      severity: field('severity') || '?',
      theme: field('theme'),
      by,
      pr,
      check: field('check'),
      traits: field('traits').split(', ').filter(Boolean),
      again: field('again'),
      seen: Number(field('seen')),
      first: field('first'),
      last: field('last'),
      stage: stageOf(status, body, by, pr),
    }
  }

  all(): Issue[] {
    if (!existsSync(this.directory)) return []
    const files = readdirSync(this.directory).filter((file) => /^\d+-.*\.md$/.test(file))
    return files.sort().map((file) => this.read(file))
  }

  get(id: number): Issue {
    const issue = this.all().find((one) => one.id === id)
    if (!issue) throw new Error(`no issue ${id}: see pnpm lab issues`)
    return issue
  }

  /** What was saved with the issue. */
  dataOf(id: number): unknown {
    const json = SAVED.exec(readFileSync(this.get(id).path, 'utf8'))?.[1]
    if (!json) throw new Error(`nothing was saved with issue ${id}`)
    return JSON.parse(json)
  }

  /** The issue that explains a failure of `check` on a project with these traits. */
  known(check: string, traits: string[]): Issue | undefined {
    return this.all().find(
      (issue) => issue.status !== 'fixed' && issue.check === check && partOf(issue.traits, traits)
    )
  }

  private set(issue: Issue, fields: Partial<Record<keyof Issue, string | number>>): void {
    let text = readFileSync(issue.path, 'utf8')
    for (const [name, value] of Object.entries(fields)) {
      text = text.replace(new RegExp(`^${name}:.*$`, 'm'), () => `${name}: ${value}`)
    }
    writeFileSync(issue.path, text)
  }

  /** Counts one more time it was seen. A bug that was fixed and is back needs a new look. */
  seenAgain(issue: Issue): Issue {
    const status = issue.status === 'fixed' ? 'open' : issue.status
    this.set(issue, { seen: issue.seen + 1, last: this.now, status })
    return this.get(issue.id)
  }

  private simplify(issue: Issue, { traits, data }: NewIssue): void {
    this.set(issue, { traits: traits.join(', ') })
    const text = readFileSync(issue.path, 'utf8')
    writeFileSync(
      issue.path,
      text.replace(SAVED, () => `\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``)
    )
  }

  record(found: NewIssue): { issue: Issue; isNew: boolean } {
    const same = this.all().find(
      ({ check, traits }) =>
        check === found.check &&
        (`${traits}` === `${found.traits}` ||
          partOf(traits, found.traits) ||
          partOf(found.traits, traits))
    )
    if (same) {
      // The simpler project says more about the cause.
      if (found.traits.length < same.traits.length) this.simplify(same, found)
      return { issue: this.seenAgain(same), isNew: false }
    }

    mkdirSync(this.directory, { recursive: true })
    writeFileSync(join(this.directory, '.gitignore'), '*\n')
    const id = Math.max(0, ...this.all().map((issue) => issue.id)) + 1
    const slug = found.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    const name = `${String(id).padStart(3, '0')}-${slug.slice(0, 60).replace(/^-|-$/g, '')}.md`
    const saved = found.data
      ? `\nThe project it was found on:\n\n\`\`\`json\n${JSON.stringify(found.data, null, 2)}\n\`\`\`\n`
      : ''
    writeFileSync(
      join(this.directory, name),
      `---
status: open
severity: ?
theme:
by:
pr:
check: ${found.check}
traits: ${found.traits.join(', ')}
again: ${found.again.replace('{id}', String(id))}
seen: 1
first: ${this.now}
last: ${this.now}
---

# ${found.title}

## What happens

${found.evidence}
${saved}
## Cause

${NOT_WRITTEN}

## Proposed solution

${NOT_WRITTEN}
`
    )
    return { issue: this.get(id), isNew: true }
  }

  private move(id: number, status: Status, fields: { by?: string; pr?: string } = {}): Issue {
    const issue = this.get(id)
    this.set(issue, { status, ...fields })
    return this.get(id)
  }

  private note(id: number, text: string): void {
    const { path } = this.get(id)
    writeFileSync(path, `${readFileSync(path, 'utf8')}\n${text}\n`)
  }

  /** An agent starts on it. Two agents can't have the same one. */
  take(id: number, by: string): Issue {
    const { stage, path } = this.get(id)
    if (stage !== 'ready to fix') {
      const why = stage === 'to look into' ? `, write the cause and a solution in ${path}` : ''
      throw new Error(`issue ${id} can't be taken, it is "${stage}"${why}`)
    }
    return this.move(id, 'taken', { by })
  }

  review(id: number, pr: string): Issue {
    return this.move(id, 'review', { pr })
  }

  /** Something only a person can decide. It waits for `answer`. */
  ask(id: number, question: string): Issue {
    this.note(id, `## Question\n\n${question}`)
    return this.move(id, 'question')
  }

  answer(id: number, answer: string): Issue {
    if (this.get(id).status !== 'question') throw new Error(`issue ${id} has no open question`)
    this.note(id, `## Answer\n\n${answer}`)
    return this.move(id, 'open')
  }

  reject(id: number, reason: string): Issue {
    this.note(id, `## Rejected\n\n${reason}`)
    return this.move(id, 'rejected')
  }

  fixed(id: number): Issue {
    return this.move(id, 'fixed')
  }

  /** The first of `count` seeds that no hunt has used. */
  takeSeeds(count: number): number {
    mkdirSync(this.directory, { recursive: true })
    const file = join(this.directory, 'next-seed')
    const first = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 1
    writeFileSync(file, `${first + count}\n`)
    return first
  }

  /** By theme, the worst first. */
  list(everything = false): string {
    const rank = ({ severity }: Issue) => SEVERITIES.indexOf(severity)
    const issues = this.all()
      .filter(({ status }) => everything || (status !== 'fixed' && status !== 'rejected'))
      .sort((a, b) => rank(a) - rank(b) || a.id - b.id)
    if (issues.length === 0) return 'No open issues.'
    const wide = Math.max(...issues.map(({ stage }) => stage.length))
    return [...Map.groupBy(issues, ({ theme }) => theme || 'no theme yet')]
      .map(([theme, group]) =>
        [
          theme,
          ...group.map(({ id, severity, stage, title }) =>
            [String(id).padStart(5), severity.padEnd(6), stage.padEnd(wide), title].join('  ')
          ),
        ].join('\n')
      )
      .join('\n\n')
  }

  /** The one thing an agent that works alone should do now. */
  next(): string {
    const issues = this.all()
    const at = (stage: string) => issues.filter((issue) => issue.stage === stage)
    const questions = at('needs an answer').length
    const waiting =
      questions > 0 ? `\n\n${questions} waiting for an answer from a person: pnpm lab issues` : ''
    const [bare] = at('to look into')
    if (bare) {
      return `Look into issue ${bare.id}: ${bare.title}
${bare.path}

1. See it: pnpm lab ${bare.again || '(no command yet: find one, and put it behind "again:")'}
2. Work out from README.md and docs/guide who is wrong. If it is the lab, fix the lab and
   close the issue: pnpm lab issues reject ${bare.id} <why>
3. Write in the file: a title a user would understand, the severity (high, medium, low), a theme
   it shares with related issues, the cause with file and line, and the solution: what changes,
   what else it affects, how to test it. Do not change src/ yet.
4. If a person has to choose: pnpm lab issues ask ${bare.id} <question>${waiting}`
    }
    const rank = ({ severity }: Issue) => SEVERITIES.indexOf(severity)
    const [ready] = at('ready to fix').sort((a, b) => rank(a) - rank(b))
    if (ready) {
      const ids = at('ready to fix')
        .filter(({ theme }) => theme === ready.theme)
        .map(({ id }) => id)
      return `Fix "${ready.theme || ready.title}": ${ids.map((id) => `issue ${id}`).join(', ')}

1. pnpm lab issues take ${ids.join(' ')} --by <who you are>
2. See it fail. Write a failing unit or integration test for the cause, then the fix.
3. pnpm build && pnpm lab issues check ${ids.join(' ')}
4. pnpm lab && pnpm lab upgrades && pnpm test:coverage. Nothing else may have changed.${waiting}`
    }
    return `Look for more: pnpm build && pnpm lab hunt${waiting}`
  }
}
