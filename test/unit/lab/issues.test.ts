import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IssueStore } from '../../lab/issues.mts'

describe('IssueStore', () => {
  let directory: string
  let store: IssueStore
  beforeEach(() => {
    directory = join(mkdtempSync(join(tmpdir(), 'inup-issues-')), 'issues')
    store = new IssueStore(directory, '2026-12-28 abc1234')
  })
  afterEach(() => rmSync(join(directory, '..'), { recursive: true, force: true }))

  const symlink = {
    check: 'should-have-stayed',
    traits: ['symlink'],
    title: 'Writes behind a symlink',
    evidence: 'linked/package.json, line 5: "2.0.0", expected "1.0.0"',
    again: 'upgrade {id}',
    data: { manager: 'npm' },
  }

  const edit = (id: number, from: string, to: string) => {
    const { path } = store.get(id)
    const text = readFileSync(path, 'utf8')
    expect(text).toContain(from)
    writeFileSync(path, text.replaceAll(from, to))
  }
  const propose = (id: number) => edit(id, '_Not written yet._', 'Do not follow it.')

  it('writes one readable file per issue, and reads it back', () => {
    const { issue, isNew } = store.record(symlink)
    expect(isNew).toBe(true)
    expect(issue).toMatchObject({ id: 1, status: 'open', again: 'upgrade 1', seen: 1 })
    expect(readdirSync(directory).sort()).toEqual(['.gitignore', '001-writes-behind-a-symlink.md'])
    const text = readFileSync(issue.path, 'utf8')
    expect(text).toContain('# Writes behind a symlink')
    expect(text).toContain(symlink.evidence)
    expect(store.all()).toEqual([issue])
    expect(store.dataOf(1)).toEqual({ manager: 'npm' })
  })

  it('keeps the folder out of git by itself', () => {
    store.record(symlink)
    expect(readFileSync(join(directory, '.gitignore'), 'utf8')).toBe('*\n')
  })

  it('counts a bug that is seen again instead of adding it twice', () => {
    store.record(symlink)
    propose(1)
    store = new IssueStore(directory, '2026-12-29 def5678')
    const { issue, isNew } = store.record({ ...symlink, evidence: 'other words' })
    expect(isNew).toBe(false)
    expect(issue).toMatchObject({ id: 1, seen: 2, first: '2026-12-28 abc1234' })
    expect(issue.last).toBe('2026-12-29 def5678')
    expect(readFileSync(issue.path, 'utf8')).toContain('Do not follow it.')
  })

  it('knows a failure by the traits of an issue, unless that issue has none', () => {
    store.record(symlink)
    expect(store.known('should-have-stayed', ['bom', 'symlink'])?.id).toBe(1)
    expect(store.known('should-have-stayed', ['bom'])).toBeUndefined()
    expect(store.known('install', ['symlink'])).toBeUndefined()
    store.record({ ...symlink, check: 'exit', traits: [] })
    expect(store.known('exit', ['bom'])).toBeUndefined()
  })

  it('goes from a look to a fix to a review, and back when it returns', () => {
    store.record(symlink)
    expect(store.get(1).stage).toBe('to look into')
    expect(() => store.take(1, 'ada')).toThrow('write the cause and a solution')
    propose(1)
    expect(store.get(1).stage).toBe('ready to fix')
    expect(store.take(1, 'ada').stage).toBe('taken by ada')
    expect(() => store.take(1, 'bob')).toThrow('taken by ada')
    expect(store.review(1, 'https://github.test/pull/7').stage).toBe(
      'in review: https://github.test/pull/7'
    )
    expect(store.fixed(1).stage).toBe('fixed')
    // A fixed bug no longer explains a failure: it has to be looked at again.
    expect(store.known('should-have-stayed', ['symlink'])).toBeUndefined()
    expect(store.record(symlink).issue).toMatchObject({ id: 1, status: 'open', seen: 2 })
  })

  it('waits for a person when only a person can decide', () => {
    store.record(symlink)
    propose(1)
    expect(() => store.answer(1, 'Yes')).toThrow('no open question')
    expect(store.ask(1, 'Skip it, or warn?').stage).toBe('needs an answer')
    expect(() => store.take(1, 'ada')).toThrow('needs an answer')
    expect(store.next()).toContain('1 waiting for an answer')
    expect(store.answer(1, 'Skip and warn').stage).toBe('ready to fix')
    const text = readFileSync(store.get(1).path, 'utf8')
    expect(text).toMatch(/Skip it, or warn\?[\s\S]*Skip and warn/)
  })

  it('leaves a rejected issue rejected when it is seen again, and keeps the reason', () => {
    store.record(symlink)
    store.reject(1, 'Works as designed')
    expect(store.record(symlink).issue.status).toBe('rejected')
    expect(readFileSync(store.get(1).path, 'utf8')).toContain('Works as designed')
  })

  it('knows a simpler or a more special case of the same bug, and keeps the simpler one', () => {
    store.record({ ...symlink, traits: ['bom', 'symlink'], data: { size: 'big' } })
    expect(store.record({ ...symlink, data: { size: 'small' } })).toMatchObject({
      isNew: false,
      issue: { id: 1, traits: ['symlink'] },
    })
    expect(store.dataOf(1)).toEqual({ size: 'small' })
    expect(store.record({ ...symlink, traits: ['crlf', 'symlink'] }).issue.id).toBe(1)
    // Without anything special it would swallow every other bug that breaks the same rule.
    expect(store.record({ ...symlink, traits: [] })).toMatchObject({
      isNew: true,
      issue: { id: 2 },
    })
    expect(store.record({ ...symlink, traits: ['bom'] }).issue.id).toBe(3)
  })

  it('says what to do next: understand everything, then fix a theme at a time, then hunt', () => {
    expect(store.next()).toContain('pnpm lab hunt')
    for (const trait of ['a', 'b', 'c']) store.record({ ...symlink, traits: [trait] })
    expect(store.next()).toContain('Look into issue 1')
    for (const id of [1, 2, 3]) propose(id)
    edit(1, 'theme:', 'theme: Small things')
    for (const id of [2, 3]) edit(id, 'theme:', 'theme: Files outside the project')
    edit(3, 'severity: ?', 'severity: high')
    expect(store.next()).toContain('Fix "Files outside the project": issue 2, issue 3')
    for (const id of [2, 3]) store.take(id, 'ada')
    expect(store.next()).toContain('Fix "Small things": issue 1')
    store.fixed(1)
    expect(store.next()).toContain('pnpm lab hunt')
  })

  it('lists by theme, the worst first, and what is done only on request', () => {
    for (const [index, severity] of ['low', 'high', 'medium'].entries()) {
      store.record({ ...symlink, title: `A ${severity} one`, traits: [severity] })
      edit(index + 1, 'severity: ?', `severity: ${severity}`)
      edit(index + 1, 'theme:', `theme: Theme ${index % 2}`)
    }
    const listed = store.list()
    expect(listed.split('\n').map((line) => line.trim().replace(/\s+/g, ' '))).toEqual([
      ...['Theme 1', '2 high to look into A high one', ''],
      ...['Theme 0', '3 medium to look into A medium one', '1 low to look into A low one'],
    ])
    store.reject(3, 'no')
    expect(store.list()).not.toContain('A medium one')
    expect(store.list(true)).toContain('A medium one')
  })

  it('names the file that was edited into something it can not read', () => {
    store.record(symlink)
    edit(1, 'status: open', 'status: whatever')
    expect(() => store.all()).toThrow(/001-writes-behind-a-symlink\.md.*whatever/)
  })

  it('hands out seeds nobody has tried', () => {
    expect(store.takeSeeds(100)).toBe(1)
    expect(new IssueStore(directory, '').takeSeeds(5)).toBe(101)
    expect(store.takeSeeds(1)).toBe(106)
  })
})
