import { asTable } from '../fs/io'
import type { NpmrcSource } from './npmrc'

/** The registries in a pnpm-workspace.yaml. pnpm fills in no variables there. */
export function pnpmSource(name: string, data: Record<string, unknown>): NpmrcSource {
  const settings: NpmrcSource['settings'] = new Map()
  const add = (scope: string, value: unknown) => {
    const key = scope === 'default' || scope === '@' ? 'registry' : `${scope}:registry`
    settings.set(key, { value: String(value ?? '') })
  }
  for (const [key, value] of Object.entries(asTable(data.registries))) {
    if (!key.includes('://')) {
      add(key, value)
      continue
    }
    // pnpm 11 also takes them the other way round: `{ 'https://…': { scopes: ['@', '@acme'] } }`.
    const { scopes } = asTable(value)
    for (const scope of Array.isArray(scopes) ? scopes : []) add(String(scope), key)
  }
  if (data.registry !== undefined) add('default', data.registry)
  return { name, settings }
}
