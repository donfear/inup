import chalk from 'chalk'
import { clamp } from '../../../shared/math'
import { themeNames, themes } from '../themes'
import { renderModalFrame } from './layout'
import type { ModalSection } from './types'

export function renderThemeSelectorModal(
  currentTheme: string,
  previewTheme: string,
  terminalWidth: number = 80,
  terminalHeight: number = 24
): string[] {
  // Beside the themes: two borders, the title, the instructions, and a separator around each.
  const visibleCount = clamp(terminalHeight - 6, 1, themeNames.length)
  const firstVisible = clamp(
    themeNames.indexOf(previewTheme) - Math.floor(visibleCount / 2),
    0,
    themeNames.length - visibleCount
  )
  const visibleThemes = themeNames.slice(firstVisible, firstVisible + visibleCount)

  const themeRows = visibleThemes.map((themeName) => {
    const isSelected = themeName === previewTheme
    const isCurrent = themeName === currentTheme
    const themeObj = themes[themeName]

    let themeLine = isSelected ? chalk.green('● ') : chalk.gray('○ ')
    themeLine += themeObj.name

    if (isCurrent) {
      themeLine += chalk.gray(' (current)')
    }

    return themeLine
  })

  const sections: ModalSection[] = [
    {
      key: 'header',
      rows: [chalk.cyan('🎨 Select Theme')],
      required: true,
    },
    {
      key: 'themes',
      rows: themeRows,
      required: true,
    },
    {
      key: 'instructions',
      rows: [chalk.gray('↑/↓ to navigate • Enter to confirm • Esc to cancel')],
      required: true,
    },
  ]

  return renderModalFrame(sections, {
    terminalWidth,
    terminalHeight,
    minWidth: 76,
    maxWidth: 76,
  })
}
