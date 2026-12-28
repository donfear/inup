import * as semver from 'semver'

export interface Hole {
  /** The same for each release line of one advisory. */
  ghsa: string
  severity: string
  /** npm has an id and a range for each release line. */
  ranges: Record<number, string>
}

export interface AdvisoryEndpointOptions {
  /** The versions of each package that the registry looks at. npm looks at all of them. */
  looksAt?: (versions: string[]) => string[]
  /** The status of the nth request, from 0. */
  status?: (request: number) => number
}

/**
 * The bulk advisory endpoint as npm runs it, for `fetch`: of the advisories and of their ranges it
 * returns only those that match a version it was asked about. `asked` has the body of each request.
 */
export function advisoryEndpoint(
  holes: Record<string, Hole[]>,
  { looksAt = (versions) => versions, status = () => 200 }: AdvisoryEndpointOptions = {}
) {
  const asked: Array<Record<string, string[]>> = []
  const fetch = async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, string[]>
    const code = status(asked.length)
    asked.push(body)
    if (code !== 200) return new Response('{}', { status: code })
    const answer: Record<string, unknown[]> = {}
    for (const [name, versions] of Object.entries(body)) {
      for (const { ghsa, severity, ranges } of holes[name] ?? []) {
        for (const [id, vulnerable_versions] of Object.entries(ranges)) {
          if (!looksAt(versions).some((v) => semver.satisfies(v, vulnerable_versions))) continue
          const url = `https://github.com/advisories/${ghsa}`
          answer[name] ??= []
          answer[name].push({ id: Number(id), title: ghsa, severity, url, vulnerable_versions })
        }
      }
    }
    return Response.json(answer)
  }
  return { asked, fetch }
}
