// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal ${...} strings are what the config files hold
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { expandVariables } from '../../../src/shared/expand-variables'

describe('expandVariables', () => {
  beforeEach(() => {
    vi.stubEnv('INUP_TEST_SET', 'set')
    vi.stubEnv('INUP_TEST_EMPTY', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    ['no variable', 'no variable'],
    ['${INUP_TEST_SET}/${INUP_TEST_SET}', 'set/set'],
    ['${INUP_TEST_SET?}', 'set'],
    ['a${INUP_TEST_UNSET?}b', 'ab'],
    ['${INUP_TEST_SET-default}', 'set'],
    ['${INUP_TEST_UNSET-default}', 'default'],
    ['${INUP_TEST_UNSET:-default}', 'default'],
    ['${INUP_TEST_UNSET-}', ''],
    ['a\\${INUP_TEST_SET}', 'a${INUP_TEST_SET}'],
    ['a\\\\${INUP_TEST_SET}', 'a\\set'],
    ['$INUP_TEST_SET {INUP_TEST_SET} ${}', '$INUP_TEST_SET {INUP_TEST_SET} ${}'],
  ])('%s is %s', (text, value) => {
    expect(expandVariables(text)).toEqual({ value })
  })

  // Windows has no empty variables.
  it.skipIf(process.platform === 'win32')('takes an empty variable for unset only after :-', () => {
    expect(expandVariables('${INUP_TEST_EMPTY}').value).toBe('')
    expect(expandVariables('${INUP_TEST_EMPTY-default}').value).toBe('')
    expect(expandVariables('${INUP_TEST_EMPTY:-default}').value).toBe('default')
  })

  it('names the first variable that is not set, and leaves it as it is written', () => {
    expect(expandVariables('${INUP_TEST_UNSET}/${INUP_TEST_SET}/${INUP_TEST_OTHER}')).toEqual({
      value: '${INUP_TEST_UNSET}/set/${INUP_TEST_OTHER}',
      missing: 'INUP_TEST_UNSET',
    })
  })

  it('without fallbacks, leaves them as they are written, as npm does', () => {
    const text = '${INUP_TEST_SET-a} ${INUP_TEST_UNSET:-b}'
    expect(expandVariables(text, false)).toEqual({ value: text })
    expect(expandVariables('${INUP_TEST_SET}${INUP_TEST_UNSET?}', false)).toEqual({ value: 'set' })
  })
})
