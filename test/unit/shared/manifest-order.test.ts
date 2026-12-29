import { afterEach, describe, expect, it, vi } from 'vitest'
import { compareManifestPaths } from '../../../src/shared/manifest-order'

describe('compareManifestPaths', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('goes by folder, those inside a folder right after its own, on any system', () => {
    const inOrder = [
      '/repo/package.json',
      '/repo/packages/a/package.json',
      '/repo/packages/a/inner/package.json',
      '/repo/packages/a-b/package.json',
      'C:\\repo\\a\\package.json',
      'C:\\repo\\a\\inner\\package.json',
      'C:\\repo\\a-b\\package.json',
    ]

    expect([...inOrder].reverse().sort(compareManifestPaths)).toEqual(inOrder)
    expect(compareManifestPaths(inOrder[1], inOrder[1])).toBe(0)
  })

  // In a monorepo most declarations of a package agree on the version, so the path decides, and
  // thousands of manifests share hundreds of packages.
  it('works on each path once, however often it is compared', () => {
    const paths = Array.from(
      { length: 300 },
      (_, i) => `/once/packages/p${(i * 7919) % 300}/package.json`
    )
    const replaced = vi.spyOn(String.prototype, 'replace')

    for (let sharedPackage = 0; sharedPackage < 30; sharedPackage++) {
      ;[...paths].sort(compareManifestPaths)
    }
    const calls = replaced.mock.calls.length
    replaced.mockRestore()

    // Two replacements make the key of a path.
    expect(calls).toBeLessThanOrEqual(2 * paths.length)
  })
})
