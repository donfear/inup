import { stripControlCharacters } from './terminal'

// Everything Unicode says to show as nothing (soft hyphens, zero-width spaces, direction marks, the
// tag characters that spell ASCII, 256 variation selectors that spell any byte), and annotations.
// The two selectors and the joiner that emoji, and the joiner that Indic scripts, are built with
// stay right behind what they belong to. Unicode calls digits emoji too, for the keycaps.
const INVISIBLE_CHARACTERS =
  /(?<!(?![\d#*])\p{Emoji})[\ufe0e\ufe0f](?!\u20e3)|(?<!(?:\p{Extended_Pictographic}|\p{Emoji_Modifier})\ufe0f?|(?!\p{DI})\p{M})\u200d|(?!\ufe0e|\ufe0f|\u200d)\p{DI}|[\ufff9-\ufffb]/gu

// `[label]: destination "title"`, a Markdown link definition: on lines of its own, also in a list or
// a quote, and never shown. `[//]: # (text)` is how comments are written with it. Each part stops at
// the next character it could start with, so no text makes this slow.
const LINK_DEFINITION =
  /^[ \t>*+-]*(?:\d{1,9}[.)][ \t]+)?\[((?:\\.|[^\\[\]])+)\]:[ \t]*(?:\n[ \t]*)?(<[^<>\n]*>|[^\s<]\S*)(?:(?:[ \t]+|[ \t]*\n[ \t]*)(?:"(?:\\.|[^"\\\n]|\\?\n(?![ \t]*\n))*"|'(?:\\.|[^'\\\n]|\\?\n(?![ \t]*\n))*'|\((?:\\.|[^()\\\n]|\\?\n(?![ \t]*\n))*\)))?[ \t]*$/gm

const LABEL = /\[((?:\\.|[^\\[\]])+)\]/g

const sameLabel = (label: string) => label.replace(/\s+/g, ' ').trim().toLowerCase()

/** Leaves the definitions that a link in the text needs, reduced to their address. */
function dropLinkDefinitions(text: string): string {
  const shown = text.replace(LINK_DEFINITION, '')
  if (shown === text) return text
  const used = new Set(Array.from(shown.matchAll(LABEL), ([, label]) => sameLabel(label)))
  return text.replace(LINK_DEFINITION, (_, label: string, destination: string) => {
    const address = destination.replace(/^<|>$/g, '')
    return /^https?:/i.test(address) && used.has(sameLabel(label)) ? `[${label}]: ${address}` : ''
  })
}

/**
 * Text written by a package's author, reduced to what a person would see of it on GitHub or npm.
 * Reports pass such text to AI agents, and an HTML comment, a link that nothing refers to or
 * invisible characters are where instructions meant only for the agent would hide.
 */
export function visibleText(text: string): string {
  const printable = stripControlCharacters(text)
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
  return dropLinkDefinitions(printable).replace(INVISIBLE_CHARACTERS, '')
}

export function longestBacktickRun(text: string): number {
  return (text.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0)
}

// GitHub knows no code quotes of more than 80 backticks, and no fence of more than 255: around text
// with a run that long they would not be any, and what follows it would be Markdown.
const LONG_BACKTICK_RUN = /`{10,}/g

/** Writes long runs of backticks out, so that quotes can always be longer than what they quote. */
export function writeOutLongRuns(text: string): string {
  return text.replace(LONG_BACKTICK_RUN, (run) => '\\u{60}'.repeat(run.length))
}

/** One line of text as Markdown code, where nothing in it is a link, a tag or any other markup. */
export function codeSpan(text: string): string {
  const line = writeOutLongRuns(text)
  const mark = '`'.repeat(longestBacktickRun(line) + 1)
  const space = /^`|`$/.test(line) ? ' ' : ''
  return mark + space + line + space + mark
}
