import { homedir, userInfo } from 'node:os'
import { describe, expect, it } from 'vitest'

describe('the home folder in the tests', () => {
  it('is not the one of the user who runs them', () => {
    // From the user database, whatever the variables say.
    expect(homedir()).not.toBe(userInfo().homedir)
    expect(process.env.HOME).toBe(homedir())
    expect(process.env.XDG_CONFIG_HOME).toBeUndefined()
  })

  it('is all that sets a package manager up', () => {
    // `npx vitest` sets npm_config_userconfig, for one.
    const settings = /^(?:(?:npm|pnpm|bun)_config|yarn)_/i
    expect(Object.keys(process.env).filter((name) => settings.test(name))).toEqual([])
  })
})
