import { describe, expect, it } from 'vitest'
import { lookupToken } from './index'

describe('lookupToken', () => {
  it('finds a known token', () => {
    expect(lookupToken('javascript', ' const ')?.name).toBe('const')
  })

  it('knows no token or language that is only a member of every object', () => {
    expect(lookupToken('javascript', 'constructor')).toBeNull()
    expect(lookupToken('css', 'toString')).toBeNull()
    expect(lookupToken('constructor', 'name')).toBeNull()
  })
})
