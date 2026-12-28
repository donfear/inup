import { describe, expect, it } from 'vitest'
import { checkNodeEngineCompatibility } from '../../../src/shared/engines'

describe('checkNodeEngineCompatibility', () => {
  it('returns null when the current Node satisfies the range', () => {
    expect(checkNodeEngineCompatibility('>=18', '20.11.0')).toBeNull()
    expect(checkNodeEngineCompatibility('>=20 <23', '22.0.0')).toBeNull()
  })

  it('warns when the current Node is below the required range', () => {
    const msg = checkNodeEngineCompatibility('>=22', '20.11.0')
    expect(msg).toContain('requires Node >=22')
    expect(msg).toContain("you're on 20.11.0")
  })

  it('returns null for missing or unparseable ranges (no false warnings)', () => {
    expect(checkNodeEngineCompatibility(undefined, '20.0.0')).toBeNull()
    expect(checkNodeEngineCompatibility('', '20.0.0')).toBeNull()
    expect(checkNodeEngineCompatibility('garbage', '20.0.0')).toBeNull()
  })

  it('never repeats words that stand next to a range', () => {
    expect(checkNodeEngineCompatibility('>=99\n\n## Next steps\n\n- run x', '20.0.0')).toBeNull()
    expect(checkNodeEngineCompatibility('>=99 [x](https://a.dev)', '20.0.0')).toBeNull()
    expect(checkNodeEngineCompatibility('>=99\n||\n>=100', '20.0.0')).toBe(
      "requires Node >=99 || >=100, you're on 20.0.0"
    )
  })
})

describe('checkNodeEngineCompatibility edge cases', () => {
  it('returns null when the current Node version cannot be parsed', () => {
    expect(checkNodeEngineCompatibility('>=18', 'garbage')).toBeNull()
  })

  it('includes both versions in the warning message', () => {
    const msg = checkNodeEngineCompatibility('>=99', '20.11.0')
    expect(msg).toContain('>=99')
    expect(msg).toContain('20.11.0')
  })
})
