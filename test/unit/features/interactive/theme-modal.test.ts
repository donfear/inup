import { describe, expect, it } from 'vitest'
import { renderThemeSelectorModal } from '../../../../src/features/interactive/modal/theme-selector'
import { themeNames, themes } from '../../../../src/features/interactive/themes'
import { getVisualLength, stripAnsi } from '../../../../src/shared/terminal'

describe('theme selector modal renderer', () => {
  it('uses the shared modal frame and shows theme instructions', () => {
    const lines = renderThemeSelectorModal('default', 'default', 100, 24)
    const rendered = lines.join('\n')

    expect(rendered).toContain('Select Theme')
    expect(rendered).toContain('Enter to confirm')
    expect(rendered).toContain('╭')
    expect(rendered).toContain('╰')
  })

  it('shows every theme when there is room', () => {
    const rendered = renderThemeSelectorModal('default', 'default', 100, 30).join('\n')
    for (const name of themeNames) expect(rendered).toContain(themes[name].name)
  })

  it.each(themeNames)('keeps %s in view on a small terminal while it is previewed', (name) => {
    const lines = renderThemeSelectorModal(themeNames[0], name, 40, 10).map(stripAnsi)
    expect(lines).toHaveLength(10)
    expect(lines.map(getVisualLength)).toEqual(lines.map(() => 40))
    expect(lines.join('\n')).toContain(`● ${themes[name].name}`)
  })
})
