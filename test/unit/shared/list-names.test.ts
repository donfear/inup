import { describe, expect, it } from 'vitest'
import { listNames } from '../../../src/shared/list-names'

describe('listNames', () => {
  it.each([
    [['a'], 'a'],
    [['a', 'b', 'c', 'd', 'e'], 'a, b, c, d, e'],
    [['a', 'b', 'c', 'd', 'e', 'f', 'g'], 'a, b, c, d, e and 2 more'],
  ])('names %j as "%s"', (names, line) => {
    expect(listNames(names)).toBe(line)
  })
})
