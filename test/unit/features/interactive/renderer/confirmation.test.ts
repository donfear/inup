import { describe, expect, it } from 'vitest'
import {
  type ConfirmationOptions,
  renderConfirmation,
} from '../../../../../src/features/interactive/renderer/confirmation'
import { stripAnsi } from '../../../../../src/shared/terminal/text'
import type { PackageUpgradeChoice } from '../../../../../src/shared/types'

function makeChoice(overrides?: Partial<PackageUpgradeChoice>): PackageUpgradeChoice {
  return {
    name: 'demo-pkg',
    dependencyType: 'dependencies',
    targetVersion: '2.0.0',
    upgradeType: 'latest',
    currentVersionSpecifier: '^1.0.0',
    packageJsonPath: '/repo/package.json',
    ...overrides,
  }
}

describe('renderConfirmation', () => {
  it('renders a warning when nothing is selected', () => {
    expect(stripAnsi(renderConfirmation([]))).toBe('No packages selected for upgrade.')
  })

  it('lists each package with its target version and upgrade type', () => {
    const output = stripAnsi(
      renderConfirmation([
        makeChoice(),
        makeChoice({ name: 'other-pkg', targetVersion: '1.1.0', upgradeType: 'range' }),
      ])
    )

    expect(output).toContain('Ready to upgrade 2 package(s)')
    expect(output).toContain('demo-pkg → 2.0.0 (latest, major)')
    expect(output).toContain('other-pkg → 1.1.0 (range)')
  })

  it('groups duplicate package names and shows the instance count', () => {
    const output = stripAnsi(
      renderConfirmation([
        makeChoice({ packageJsonPath: '/repo/a/package.json' }),
        makeChoice({ packageJsonPath: '/repo/b/package.json' }),
      ])
    )

    expect(output).toContain('Ready to upgrade 1 package(s)')
    expect(output).toContain('(2 instances)')
  })

  it('does not show an instance count for a single occurrence', () => {
    expect(stripAnsi(renderConfirmation([makeChoice()]))).not.toContain('instances')
  })

  it('always shows the key hint footer', () => {
    const output = stripAnsi(renderConfirmation([makeChoice()]))

    expect(output).toContain('Press Enter/Y to proceed, N to go back to selection, ESC to cancel')
  })

  describe('says what each row of the list gets', () => {
    /** The lines with a package, without their bullet. */
    const listed = (...choices: Partial<PackageUpgradeChoice>[]) =>
      stripAnsi(renderConfirmation(choices.map((choice) => makeChoice(choice))))
        .split('\n')
        .flatMap((line) => /^ {2}• (.+)/.exec(line)?.[1] ?? [])
    const range = (from: string, to: string, more: Partial<PackageUpgradeChoice> = {}) =>
      ({ currentVersionSpecifier: from, targetVersion: to, upgradeType: 'range', ...more }) as const
    const latest = (from: string, to: string, more: Partial<PackageUpgradeChoice> = {}) =>
      ({ ...range(from, to, more), upgradeType: 'latest' }) as const

    it('names every version of a package that goes to different ones, and where from', () => {
      expect(
        listed(range('~4.0.9', '~4.0.22'), range('4.0.9', '4.6.0'), {
          name: 'other-pkg',
          ...range('^1.0.0', '^1.1.0'),
        })
      ).toEqual([
        'demo-pkg ~4.0.9 → ~4.0.22 (range)',
        'demo-pkg 4.0.9 → 4.6.0 (range)',
        'other-pkg → ^1.1.0 (range)',
      ])
    })

    it('says which of them is the major one, and in how many files each is', () => {
      const file = (name: string) => ({ packageJsonPath: `/repo/${name}/package.json` })
      expect(
        listed(
          range('^5.0.0', '^5.5.0', file('a')),
          range('^5.0.0', '^5.5.0', file('b')),
          latest('5.0.0', '8.0.0', file('c'))
        )
      ).toEqual([
        'demo-pkg ^5.0.0 → ^5.5.0 (range) (2 instances)',
        'demo-pkg 5.0.0 → 8.0.0 (latest, major)',
      ])
    })

    it('stays one line while every row gets the same', () => {
      expect(
        listed(
          range('^1.0.0', '^1.9.0'),
          range('^1.2.0', '^1.9.0', { packageJsonPath: '/repo/b/package.json' }),
          range('^1.0.0', '^1.9.0', { dependencyType: 'devDependencies' })
        )
      ).toEqual(['demo-pkg → ^1.9.0 (range) (3 instances)'])
    })

    it('has the same version twice when it is a major update for one of them only', () => {
      expect(listed(latest('~1.0.0', '~1.9.0'), latest('~0.9.0', '~1.9.0'))).toEqual([
        'demo-pkg ~1.0.0 → ~1.9.0 (latest)',
        'demo-pkg ~0.9.0 → ~1.9.0 (latest, major)',
      ])
      expect(listed(range('1.0.0', '1.9.0'), latest('~1.0.0', '1.9.0'))).toEqual([
        'demo-pkg 1.0.0 → 1.9.0 (range)',
        'demo-pkg ~1.0.0 → 1.9.0 (latest)',
      ])
    })

    it('tells rows with the same declared version apart by where they are', () => {
      expect(
        listed(
          range('^17.0.2', '^17.0.9'),
          latest('^17.0.2', '^19.0.0', { dependencyType: 'devDependencies' }),
          latest('^17.0.2', '^19.0.0', { dependencyType: 'peerDependencies' }),
          latest('^17.0.2', '^19.0.0', { dependencyType: 'optionalDependencies' }),
          latest('^17.0.2', '^19.0.0', { catalog: 'default' }),
          range('^17.0.2', '^17.0.9', { catalog: 'legacy' })
        )
      ).toEqual([
        'demo-pkg ^17.0.2 → ^17.0.9 (range)',
        'demo-pkg ^17.0.2 → ^19.0.0 (latest, major, dev)',
        'demo-pkg ^17.0.2 → ^19.0.0 (latest, major, peer)',
        'demo-pkg ^17.0.2 → ^19.0.0 (latest, major, optional)',
        'demo-pkg ^17.0.2 → ^19.0.0 (latest, major, catalog)',
        'demo-pkg ^17.0.2 → ^17.0.9 (range, catalog:legacy)',
      ])
    })

    it('calls major what breaks, as the summary above it does', () => {
      expect(listed(latest('~1.0.0', '~1.9.0'))).toEqual(['demo-pkg → ~1.9.0 (latest)'])
      expect(listed(latest('^0.2.3', '^0.9.1'))).toEqual(['demo-pkg → ^0.9.1 (latest, major)'])
      expect(listed(range('~0.0.3', '~0.0.9'))).toEqual(['demo-pkg → ~0.0.9 (range, major)'])
    })
  })

  describe('fits the window', () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      makeChoice({ name: `pkg-${index}`, targetVersion: index === 3 ? '2.0.0' : '1.1.0' })
    )
    const shown = (choices: PackageUpgradeChoice[], options: ConfirmationOptions) =>
      stripAnsi(renderConfirmation(choices, options)).split('\n')

    it('breaks a long line where its text goes on below, and loses none of it', () => {
      const name = `@acme/${'a-very-long-name-'.repeat(4)}end`
      const lines = shown([makeChoice({ name })], { columns: 60 })
      expect(lines.every((line) => line.length <= 60)).toBe(true)
      expect(lines.slice(2, 4)).toEqual([
        `  • ${name.slice(0, 56)}`,
        `    ${name.slice(56)} → 2.0.0 (latest, major)`,
      ])
      expect(lines.slice(4, 6)).toEqual([
        'Press Enter/Y to proceed, N to go back to selection, ESC to',
        'cancel',
      ])
    })

    it('repeats what has scrolled away below a list that is taller than the window', () => {
      expect(shown(many, { rows: 30 }).slice(-5)).toEqual([
        '  • pkg-39 → 1.1.0 (latest)',
        '',
        '40 package(s) in all, 1 of them with a major upgrade. Scroll up to see the whole list.',
        'Press Enter/Y to proceed, N to go back to selection, ESC to cancel',
        '',
      ])
      const minor = many.filter((_, index) => index !== 3)
      expect(shown(minor, { rows: 30 }).at(-3)).toBe(
        '39 package(s) in all. Scroll up to see the whole list.'
      )
    })

    it('does not when all of it is on the screen', () => {
      // An empty line, the title, 40 packages, the question, and the line the cursor is left on.
      for (const rows of [undefined, 44]) {
        expect(shown(many, { rows }).join('\n')).not.toContain('in all')
      }
      expect(shown(many, { rows: 43 }).join('\n')).toContain('in all')
    })
  })

  it('says how many packages it leaves out, because they were still being looked up', () => {
    const lines = stripAnsi(
      renderConfirmation([makeChoice()], { notIncluded: { count: 40, total: 180 } })
    ).split('\n')
    expect(lines.slice(-5)).toEqual([
      '  • demo-pkg → 2.0.0 (latest, major)',
      '',
      'Not included: 40 of 180 packages, still loading when you pressed Enter. N goes back to the list.',
      'Press Enter/Y to proceed, N to go back to selection, ESC to cancel',
      '',
    ])
    expect(
      stripAnsi(renderConfirmation([makeChoice()], { notIncluded: { count: 0, total: 180 } }))
    ).toBe(stripAnsi(renderConfirmation([makeChoice()])))
  })
})
