import { expect, it } from 'vitest'

it('fails on purpose, to show that a failing check stops a merge', () => {
  expect(1).toBe(2)
})
