import { type HttpRequestOptions, type HttpResponse, httpRequest } from './http-request'

/**
 * A redirect is followed, as npm, pnpm, Yarn and Bun follow it, also to another host: registries
 * behind a proxy or a CDN answer with one, and it repeats the package names in the request.
 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
/** As many as `fetch` and npm follow. */
export const MAX_REDIRECTS = 20

export function isRedirect(statusCode: number): boolean {
  return REDIRECT_STATUSES.has(statusCode)
}

/**
 * Where a redirect from `from` to `location` leads, and the headers that may go there. A token stays
 * at its own origin, with one exception: the step from http to https of the same host.
 */
export function followRedirect(
  from: URL,
  location: string,
  headers: Record<string, string>
): { url: URL; headers: Record<string, string> } {
  // Neither the address nor the reason is quoted: an address may hold a token.
  if (!URL.canParse(location, from)) throw new Error('redirected to an unusable address')
  const url = new URL(location, from)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('redirected to an unusable address')
  }
  url.username = ''
  url.password = ''
  const isUpgrade =
    from.protocol === 'http:' &&
    url.protocol === 'https:' &&
    from.hostname === url.hostname &&
    !from.port &&
    !url.port
  if (url.origin === from.origin || isUpgrade) return { url, headers }
  const { authorization: _, ...others } = headers
  return { url, headers: others }
}

/** `httpRequest` that follows redirects. */
export async function httpRequestFollowing(
  origin: string,
  options: HttpRequestOptions
): Promise<HttpResponse> {
  let response = await httpRequest(origin, options)
  let next = { url: new URL(`${origin}${options.path}`), headers: options.headers }
  for (let hops = 0; isRedirect(response.statusCode) && response.headers.location; hops++) {
    await response.body.dump()
    if (hops === MAX_REDIRECTS) throw new Error('too many redirects')
    next = followRedirect(next.url, response.headers.location, next.headers)
    const path = `${next.url.pathname}${next.url.search}`
    response = await httpRequest(next.url.origin, { ...options, path, headers: next.headers })
  }
  return response
}
