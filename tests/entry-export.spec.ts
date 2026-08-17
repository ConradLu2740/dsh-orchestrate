import { describe, expect, it } from 'vitest'
import * as plugin from '../src/index.ts'

describe('dsh-orchestrate entry module', () => {
  it('uses named loader metadata exports and no default export', () => {
    expect(plugin.name).toBe('dsh-orchestrate')
    expect(plugin.inject).toEqual(['tools', 'subagents'])
    expect(plugin.apply).toEqual(expect.any(Function))
    expect(plugin).not.toHaveProperty('default')
  })
})
