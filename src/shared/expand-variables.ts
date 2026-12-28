export interface ExpandedText {
  /** With every `${VARIABLE}` filled in. One that is not set stays as it is written, as in npm. */
  value: string
  /** The variable that is not set. */
  missing?: string
}

const VARIABLE = /(?<!\\)(\\*)\$\{([^${}:?-]+)(\?|(:?)-([^${}]*))?\}/g

/**
 * Fills in `${NAME}` and npm's `${NAME?}`, which is empty when not set. With `fallbacks` also
 * `${NAME-default}` and `${NAME:-default}`, which pnpm and Yarn know and npm does not.
 */
export function expandVariables(text: string, fallbacks = true): ExpandedText {
  let missing: string | undefined
  const value = text.replace(
    VARIABLE,
    (written, escapes: string, name: string, modifier?: string, colon?: string, fallback = '') => {
      if (escapes.length % 2 === 1) return written.slice((escapes.length + 1) / 2)
      if (modifier && modifier !== '?' && !fallbacks) return written
      const set = process.env[name]
      // `:-` stands in for an empty variable, too.
      const found = colon && set === '' ? undefined : set
      if (found === undefined && !modifier) missing ??= name
      return escapes.slice(escapes.length / 2) + (found ?? (modifier ? fallback : `\${${name}}`))
    }
  )
  return missing === undefined ? { value } : { value, missing }
}
