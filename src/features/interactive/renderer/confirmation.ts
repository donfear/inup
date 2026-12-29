import chalk from 'chalk'
import { singleLine, wrapPlainText } from '../../../shared/terminal'
import type { DependencyType, PackageUpgradeChoice } from '../../../shared/types'
import { isBreakingUpgrade } from '../../../shared/versions'

export interface ConfirmationOptions {
  /** Packages that were still being looked up when Enter was pressed, so that nobody could pick them. */
  notIncluded?: { count: number; total: number }
  /** The size of the window. Without it nothing is wrapped, and everything counts as visible. */
  columns?: number
  rows?: number
}

const PLACES: Record<DependencyType, string> = {
  dependencies: '',
  devDependencies: 'dev',
  peerDependencies: 'peer',
  optionalDependencies: 'optional',
}

function placeOf({ catalog, dependencyType }: PackageUpgradeChoice): string {
  if (catalog === undefined) return PLACES[dependencyType]
  return catalog === 'default' ? 'catalog' : `catalog:${singleLine(catalog)}`
}

/** Counted the same way in the summary above the list. */
const isMajor = (choice: PackageUpgradeChoice): boolean =>
  isBreakingUpgrade(choice.currentVersionSpecifier, choice.targetVersion)

function groupBy<T>(items: T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return [...groups.values()]
}

/** One line, for choices that differ in nothing but their file. */
function describeUpgrade(choices: PackageUpgradeChoice[], oneOfSeveral: boolean): string {
  const [choice] = choices
  const color = isMajor(choice) ? chalk.red : chalk.yellow
  const from = oneOfSeveral ? `${choice.currentVersionSpecifier} ` : ''
  const notes = [
    choice.upgradeType,
    isMajor(choice) ? 'major' : '',
    oneOfSeveral ? placeOf(choice) : '',
  ].filter(Boolean)
  const instances = choices.length > 1 ? chalk.gray(` (${choices.length} instances)`) : ''
  return `${chalk.cyan(choice.name)} ${from}→ ${color(choice.targetVersion)} ${chalk.gray(`(${notes.join(', ')})`)}${instances}`
}

/**
 * A package is one line while the same happens to all of it. Otherwise it is one line for each of its
 * rows in the list, with what tells those apart: the declared version, and where it is declared.
 */
function describePackage(choices: PackageUpgradeChoice[]): string[] {
  const outcomes = groupBy(choices, (choice) =>
    [choice.targetVersion, choice.upgradeType, isMajor(choice)].join(' ')
  )
  if (outcomes.length === 1) return [describeUpgrade(choices, false)]
  const rows = groupBy(choices, (choice) =>
    [choice.currentVersionSpecifier, choice.dependencyType, choice.catalog].join(' ')
  )
  return rows.map((row) => describeUpgrade(row, true))
}

/**
 * Render confirmation screen
 */
export function renderConfirmation(
  choices: PackageUpgradeChoice[],
  { notIncluded, columns = 0, rows = Number.POSITIVE_INFINITY }: ConfirmationOptions = {}
): string {
  if (choices.length === 0) {
    return chalk.yellow('No packages selected for upgrade.')
  }

  const packages = groupBy(choices, (choice) => choice.name)
  const wrap = (text: string) => wrapPlainText(text, columns)
  const title = wrap(chalk.bold(`🚀 Ready to upgrade ${packages.length} package(s):`))
  const list = packages
    .flatMap(describePackage)
    .flatMap((line) =>
      wrapPlainText(line, columns - 4).map((part, index) => (index === 0 ? '  • ' : '    ') + part)
    )
  const question = wrap(
    chalk.gray('Press Enter/Y to proceed, N to go back to selection, ESC to cancel')
  )

  // Next to the question, the only place that is on the screen however long the list is.
  const remarks: string[] = []
  if (notIncluded && notIncluded.count > 0) {
    remarks.push(
      chalk.yellow(
        `Not included: ${notIncluded.count} of ${notIncluded.total} packages, still loading when you pressed Enter. N goes back to the list.`
      )
    )
  }
  const below = () => [
    ...(remarks.length > 0 ? [''] : []),
    ...remarks.flatMap(wrap),
    ...question,
    '',
  ]
  // What has to fit, and the line the cursor is left on. The empty line above the title may go.
  if (title.length + list.length + below().length + 1 > rows) {
    const majors = packages.filter((group) => group.some(isMajor)).length
    const withMajors = majors > 0 ? `, ${majors} of them with a major upgrade` : ''
    // Last, so that in a low window it is this that stays on the screen.
    remarks.push(
      `${packages.length} package(s) in all${withMajors}. Scroll up to see the whole list.`
    )
  }

  return ['', ...title, ...list, ...below()].join('\n')
}
