import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Where pictures for pull requests live: a branch of their own, that is never merged. */
const BRANCH = 'lab-media'

/**
 * Puts files on the media branch of the `origin` of `repository`, without touching the checkout,
 * and returns an address for each. A pull request can only show pictures that have one.
 */
export function publish(
  repository: string,
  folder: string,
  files: Record<string, string>
): Record<string, string> {
  const scratch = mkdtempSync(join(tmpdir(), 'inup-media-'))
  const git = (args: string[], env = {}) =>
    execFileSync('git', args, {
      cwd: repository,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  try {
    for (let tries = 1; ; tries++) {
      const [parent] = git(['ls-remote', 'origin', `refs/heads/${BRANCH}`]).split('\t')
      if (parent) git(['fetch', '--quiet', 'origin', parent])
      const env = { GIT_INDEX_FILE: join(scratch, `index-${tries}`) }
      if (parent) git(['read-tree', parent], env)
      for (const [name, path] of Object.entries(files)) {
        const blob = git(['hash-object', '-w', '--no-filters', path])
        git(['update-index', '--add', '--cacheinfo', `100644,${blob},${folder}/${name}`], env)
      }
      const tree = git(['write-tree'], env)
      const onTop = parent ? ['-p', parent] : []
      const commit = git(['commit-tree', tree, ...onTop, '-m', `Pictures for ${folder}`])
      try {
        git(['push', '--quiet', 'origin', `${commit}:refs/heads/${BRANCH}`])
      } catch (error) {
        // Another agent was faster: put these on top of theirs.
        if (tries < 5) continue
        throw error
      }
      const origin = git(['remote', 'get-url', 'origin'])
      const project = /([^/:]+\/[^/]+?)(\.git)?$/.exec(origin)?.[1]
      const at = `https://raw.githubusercontent.com/${project}/${commit}/${folder}`
      return Object.fromEntries(Object.keys(files).map((name) => [name, `${at}/${name}`]))
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
