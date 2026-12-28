const HOSTS: Record<string, string> = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
}

/**
 * The address a browser opens for a package's `repository`, which may be a Git remote
 * (`git+ssh://git@github.com/o/r.git`, `git@github.com:o/r.git`) or a shorthand (`gitlab:o/r`, `o/r`).
 */
export function extractRepositoryUrl(repoUrl: string): string {
  if (!repoUrl) return ''

  const address = repoUrl.replace(/^git\+/, '').replace(/\.git$/, '')
  if (/^https?:/.test(address)) {
    return address
      .replace(/^(https?:\/\/)[^@/]+@/, '$1')
      .replace(/^http:\/\/(?=github\.com\/)/, 'https://')
  }
  const remote =
    /^(?:ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?[/:](.+)$/.exec(address) ??
    /^[^@/:]+@([^/:]+):(.+)$/.exec(address)
  if (remote) return `https://${remote[1]}/${remote[2]}`

  const shorthand = /^(github|gitlab|bitbucket):/.exec(address)
  return shorthand
    ? `https://${HOSTS[shorthand[1]]}/${address.slice(shorthand[0].length)}`
    : `https://github.com/${address}`
}

export function parseGitHubRepo(repoUrl: string): { owner: string; repo: string } | null {
  const match = repoUrl.match(/github\.com\/([^/]+)\/([^/]+)/)
  if (!match) return null

  return {
    owner: match[1],
    repo: match[2],
  }
}
