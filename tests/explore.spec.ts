/**
 * orchestrate_explore 工具行为测试（M2）。
 * 验证：researcher persona（RESEARCHER_SCHEMA）、显式 directions、directionsCount 默认、
 * 报告机械汇总、model 透传。
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as dshOrchestrate from '../src/index.ts'
import { ScriptedProvider } from './helpers/scripted-provider.ts'
import type { ExploreResult } from '../src/types.ts'

let callCounter = 0

function fakeAgent(): Agent {
  return { id: SessionId('parent-1'), session: { header: { delegationDepth: 0 } } } as unknown as Agent
}

async function setup(provider: ScriptedProvider, pluginConfig: Record<string, unknown> = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(dshOrchestrate, { provider: 'scripted', ...pluginConfig })
  ctx.subagents.registerProvider(provider)
  return ctx
}

async function callExplore(ctx: Context, args: unknown) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`call-${++callCounter}`),
    name: 'orchestrate_explore',
    arguments: args,
    agent: fakeAgent(),
  })
}

describe('orchestrate_explore（M2）', () => {
  it('显式 directions：每个方向一个调研者，任务书含方向与主题', async () => {
    const provider = new ScriptedProvider('scripted', {}, {
      reply: 'e',
      stopReason: 'completed',
      structured: { summary: '发现', findings: ['a'], confidence: 0.8, evidence: [] },
    })
    const ctx = await setup(provider)
    const result = await callExplore(ctx, { topic: 'AI 插件生态', directions: ['商业化路径', '技术趋势'] })
    if (result.isError) throw new Error('explore should not error')
    expect(provider.started).toHaveLength(2)
    const texts = provider.started.map(s => s.request.prompt.map(b => (b.type === 'text' ? b.text : '')).join(''))
    expect(texts[0]).toContain('AI 插件生态')
    expect(texts[0]).toContain('商业化路径')
    expect(texts[1]).toContain('技术趋势')
    const value = result.value as unknown as ExploreResult
    expect(value.mode).toBe('diverse')
    expect(value.directions).toHaveLength(2)
  })

  it('researcher persona：角色提示 + RESEARCHER_SCHEMA（confidence）', async () => {
    const provider = new ScriptedProvider('scripted', {}, {
      reply: 'e',
      stopReason: 'completed',
      structured: { summary: 's', findings: [], confidence: 0.6 },
    })
    const ctx = await setup(provider)
    const result = await callExplore(ctx, { topic: 'x', directionsCount: 1 })
    if (result.isError) throw new Error('explore should not error')
    const s = provider.started[0]!
    const text = s.request.prompt.map(b => (b.type === 'text' ? b.text : '')).join('')
    expect(text).toContain('调研型子 Agent')
    const props = s.request.outputSchema?.properties as Record<string, unknown> | undefined
    expect(props?.confidence).toBeDefined()
    expect(props?.evidence).toBeDefined()
  })

  it('directionsCount 默认 3；model 参数透传 agentOptions.model', async () => {
    const provider = new ScriptedProvider('scripted', {}, {
      reply: 'e',
      stopReason: 'completed',
      structured: { summary: 's', findings: [] },
    })
    const ctx = await setup(provider)
    const result = await callExplore(ctx, { topic: 'x', model: 'deepseek-r2' })
    if (result.isError) throw new Error('explore should not error')
    expect(provider.started).toHaveLength(3)
    for (const s of provider.started) {
      expect(s.request.agentOptions?.model).toBe('deepseek-r2')
      expect(s.request.toolFilter?.deny).toContain('orchestrate_explore')
    }
  })

  it('directions 超长截断：超过 MAX_DIRECTIONS 只 spawn 前 6 个并在 note 提示', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'e', stopReason: 'completed', structured: { summary: 's', findings: [] } })
    const ctx = await setup(provider)
    const result = await callExplore(ctx, { topic: 'x', directions: Array.from({ length: 10 }, (_, i) => `方向${i}`) })
    if (result.isError) throw new Error('explore should not error')
    expect(provider.started.length).toBeLessThanOrEqual(6)
    const value = result.value as unknown as ExploreResult
    expect(value.note).toMatch(/截断/)
  })

  it('超时中止：超过 timeoutMs 中止在途调研者，timedOut 标记', async () => {
    const provider = new ScriptedProvider('scripted', {
      0: { delayMs: 500 },
    }, { reply: 'e', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callExplore(ctx, { topic: 'x', directionsCount: 2, timeoutMs: 50 })
    if (result.isError) throw new Error('explore should not error')
    const value = result.value as unknown as ExploreResult
    expect(value.timedOut).toBe(true)
    expect(value.children.some(c => c.stopReason === 'aborted')).toBe(true)
  })
})
