/**
 * A package name or pattern as one argument, written so that sh, zsh, PowerShell and cmd all read it
 * the same way: for commands in a report, which somebody pastes into a shell nobody asked about.
 *
 * Undefined when there is no such way. Names come from a package.json, and the four agree on
 * nothing for `$`, backticks, `%`, `!`, quotes and backslashes: `"$(rm -rf .)"` runs in two of them.
 * No name that npm accepts today needs any of these. A leading dash is out too: inup would take the
 * name for an option.
 */
export function shellArgument(text: string): string | undefined {
  if (/^[a-z][\w.-]*$/i.test(text)) return text
  // Double quotes keep * and ? from matching files, and @ and ~ from meaning something.
  return /^[\w@.*?~][\w@./*?~-]*$/.test(text) ? `"${text}"` : undefined
}
