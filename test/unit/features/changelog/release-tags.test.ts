import { describe, expect, it } from 'vitest'
import {
  notesByVersion,
  releaseTagsFor,
} from '../../../../src/features/changelog/parsers/release-tags'

const release = (tag_name: string, body = `notes of ${tag_name}`) => ({ tag_name, body })

describe('notesByVersion', () => {
  it('reads v-prefixed, bare and release- tags as the package’s own', () => {
    const notes = notesByVersion(
      [release('v2.0.0'), release('1.9.0'), release('release-1.8.0'), release('releases/v1.7.0')],
      'demo'
    )
    expect([...notes.keys()]).toEqual(['2.0.0', '1.9.0', '1.8.0', '1.7.0'])
  })

  it.each([
    ['@acme/ui', '@acme/ui@2.0.0'],
    ['@acme/ui', 'ui@2.0.0'],
    ['@acme/ui', 'ui-v2.0.0'],
    ['@acme/ui', 'ui/v2.0.0'],
    ['ui', 'ui_2.0.0'],
  ])('reads the tag of a package in a monorepo: %s, %s', (name, tag) => {
    // The repo's main package released a 2.0.0 of its own, which is not this package's.
    const releases = [release('v2.0.0'), release('other@2.0.0'), release(tag), release('v3.0.0')]
    expect([...notesByVersion(releases, name)]).toEqual([['2.0.0', `notes of ${tag}`]])
  })

  it('never takes the notes of another package', () => {
    const releases = [release('vscode-typescript/v1.1.0'), release('plugin-legacy@8.2.7')]
    expect(notesByVersion(releases, 'typescript').size).toBe(0)
  })

  it('skips drafts, empty notes and tags without a version, and keeps the newest of two', () => {
    const notes = notesByVersion(
      [
        { ...release('v1.0.0'), draft: true },
        release('v1.1.0', '  '),
        { tag_name: 'v1.2.0' },
        release('nightly'),
        {},
        release('v1.3.0', 'first'),
        release('1.3.0', 'second'),
      ],
      'demo'
    )
    expect([...notes]).toEqual([['1.3.0', 'first']])
  })
})

describe('releaseTagsFor', () => {
  it('asks for the plain tags in a repo with one package', () => {
    expect(releaseTagsFor('demo', '1.0.0')).toEqual(['v1.0.0', '1.0.0'])
  })

  it('asks for the package’s own tag first in a monorepo', () => {
    expect(releaseTagsFor('@acme/ui', '1.0.0', 'packages/ui')).toEqual([
      '@acme/ui@1.0.0',
      'v1.0.0',
      '1.0.0',
    ])
  })
})
