import { needTable, needText, UnreadableFileError } from '../fs/io'
import { type NpmrcSource, sourceFrom } from './npmrc'

/**
 * The registries in a pnpm-workspace.yaml. pnpm fills in no variables there, and stops at a setting of
 * the wrong kind.
 */
export const pnpmSource = (name: string, data: Record<string, unknown>): NpmrcSource =>
  sourceFrom(name, () => {
    const settings: NpmrcSource['settings'] = new Map()
    const add = (scope: string, value: unknown, setting: string) => {
      const key = scope === 'default' || scope === '@' ? 'registry' : `${scope}:registry`
      settings.set(key, { value: needText(value ?? '', name, setting) })
    }
    const entryName = 'an entry of registries'
    for (const [key, value] of Object.entries(needTable(data.registries, name, 'registries'))) {
      if (!key.includes('://')) {
        add(key, value, entryName)
        continue
      }
      // pnpm 11 also takes them the other way round: `{ 'https://…': { scopes: ['@', '@acme'] } }`.
      const { scopes = [] } = needTable(value, name, entryName)
      if (!Array.isArray(scopes)) {
        throw new UnreadableFileError(name, `scopes in ${entryName} is not a list`)
      }
      for (const scope of scopes) add(String(scope), key, entryName)
    }
    if (data.registry !== undefined) add('default', data.registry, 'registry')
    return { name, settings }
  })
