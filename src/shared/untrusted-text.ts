import { stripControlCharacters } from './terminal'

// Zero-width characters, bidi overrides and Unicode tag characters (which spell ASCII without
// showing it). The zero-width joiner stays: emoji are built with it.
const INVISIBLE_CHARACTERS =
  /[\u{E0000}-\u{E007F}\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/gu

/**
 * Text written by a package's author, reduced to what a person would see of it on GitHub or npm.
 * Reports pass such text to AI agents, and an HTML comment or invisible characters are where
 * instructions meant only for the agent would hide.
 */
export function visibleText(text: string): string {
  return stripControlCharacters(text)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(INVISIBLE_CHARACTERS, '')
}
