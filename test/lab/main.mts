import { appendFileSync, existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Whether the module at `url` is the program that was started. By the real paths: through a linked
 * folder, Node names the module by where it lies and `argv` by how it was reached.
 */
export function isMain(url: string): boolean {
  const started = process.argv[1]
  return existsSync(started) && realpathSync(started) === realpathSync(fileURLToPath(url))
}

/** Ends with 2 and says why, in the log and in the summary of the job. */
export function notMeasured(error: unknown): void {
  const why = error instanceof Error ? error.message : String(error)
  console.error(why)
  const summary = process.env.GITHUB_STEP_SUMMARY
  if (summary) {
    appendFileSync(summary, `## Speed\n\nThe speed was NOT measured:\n\n\`\`\`\n${why}\n\`\`\`\n`)
  }
  process.exitCode = 2
}
