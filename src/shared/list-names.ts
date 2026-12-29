/** How many entries a message names. There can be hundreds. */
export const MAX_LISTED = 5

/** The first few names in one line, and how many more there are. */
export function listNames(names: string[]): string {
  const more = names.length > MAX_LISTED ? ` and ${names.length - MAX_LISTED} more` : ''
  return names.slice(0, MAX_LISTED).join(', ') + more
}
