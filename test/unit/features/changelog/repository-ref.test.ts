import { describe, expect, it } from 'vitest'
import {
  extractRepositoryUrl,
  parseGitHubRepo,
} from '../../../../src/features/changelog/parsers/repository-ref'

describe('extractRepositoryUrl', () => {
  it('returns an empty string for missing input', () => {
    expect(extractRepositoryUrl('')).toBe('')
  })

  it('strips git+ prefixes and .git suffixes', () => {
    expect(extractRepositoryUrl('git+https://github.com/octo/demo.git')).toBe(
      'https://github.com/octo/demo'
    )
  })

  it('expands the github: shorthand', () => {
    expect(extractRepositoryUrl('github:octo/demo')).toBe('https://github.com/octo/demo')
  })

  it('treats bare owner/repo as a GitHub reference', () => {
    expect(extractRepositoryUrl('octo/demo')).toBe('https://github.com/octo/demo')
  })

  // What npm stores for a package published with an SSH remote, and what older ones have.
  it.each([
    'git+ssh://git@github.com/octo/demo.git',
    'ssh://git@github.com/octo/demo.git',
    'git://github.com/octo/demo.git',
    'git@github.com:octo/demo.git',
    'git+https://git@github.com/octo/demo.git',
    'http://github.com/octo/demo',
  ])('turns %s into an address a browser opens', (address) => {
    expect(extractRepositoryUrl(address)).toBe('https://github.com/octo/demo')
  })

  it('does the same for other hosts', () => {
    expect(extractRepositoryUrl('git+ssh://git@gitlab.com/octo/group/demo.git')).toBe(
      'https://gitlab.com/octo/group/demo'
    )
    expect(extractRepositoryUrl('gitlab:octo/demo')).toBe('https://gitlab.com/octo/demo')
    expect(extractRepositoryUrl('bitbucket:octo/demo')).toBe('https://bitbucket.org/octo/demo')
  })

  it('leaves full URLs alone', () => {
    expect(extractRepositoryUrl('https://gitlab.com/octo/demo')).toBe(
      'https://gitlab.com/octo/demo'
    )
  })
})

describe('parseGitHubRepo', () => {
  it('extracts the owner and repository name', () => {
    expect(parseGitHubRepo('https://github.com/octo/demo')).toEqual({
      owner: 'octo',
      repo: 'demo',
    })
  })

  it('works with deeper paths', () => {
    expect(parseGitHubRepo('https://github.com/octo/demo/releases')).toEqual({
      owner: 'octo',
      repo: 'demo',
    })
  })

  it('returns null for non-GitHub URLs', () => {
    expect(parseGitHubRepo('https://gitlab.com/octo/demo')).toBeNull()
    expect(parseGitHubRepo('')).toBeNull()
  })
})
