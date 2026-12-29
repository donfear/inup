import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findAllPackageJsonFilesAsync } from '../../../../src/shared/fs'
import { shuffleDisk } from '../../../helpers/shuffled-disk.cjs'

/** The scan lists a folder once, and which of its paths that is must not be the disk's choice. */
describe('a folder that several ways lead to', () => {
  let repo: string

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'inup-linked-order-'))
  })
  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  it.skipIf(process.platform === 'win32')(
    'is listed by the same one, whatever the disk answers first',
    async () => {
      // `dist` is not scanned by itself, so only the links lead into it.
      for (const folder of ['apps/web', 'dist/shared/inner', 'packages']) {
        mkdirSync(join(repo, folder), { recursive: true })
      }
      for (const folder of ['apps/web', 'dist/shared', 'dist/shared/inner']) {
        writeFileSync(join(repo, folder, 'package.json'), '{}')
      }
      // A link next to the folder itself, two links to one folder, and one into it.
      symlinkSync(join(repo, 'apps', 'web'), join(repo, 'a-link'), 'dir')
      symlinkSync(join(repo, 'dist', 'shared'), join(repo, 'packages', 'two'), 'dir')
      symlinkSync(join(repo, 'dist', 'shared'), join(repo, 'packages', 'one'), 'dir')
      symlinkSync(join(repo, 'dist', 'shared', 'inner'), join(repo, 'packages', 'zz'), 'dir')

      for (let diskOrder = 1; diskOrder <= 12; diskOrder++) {
        const restoreDisk = shuffleDisk(diskOrder)
        const result = await findAllPackageJsonFilesAsync(repo).finally(restoreDisk)

        expect(result).toEqual(
          ['apps/web', 'packages/one', 'packages/one/inner'].map((folder) =>
            join(repo, folder, 'package.json')
          )
        )
      }
    }
  )
})
