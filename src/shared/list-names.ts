/** How many entries a message names. There can be hundreds. */
export const MAX_LISTED = 5

/** `a, b and c` */
export function inWords(parts: string[]): string {
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
}

/** The first few names in one line, and how many more there are. */
export function listNames(names: string[]): string {
  const more = names.length > MAX_LISTED ? ` and ${names.length - MAX_LISTED} more` : ''
  return names.slice(0, MAX_LISTED).join(', ') + more
}
