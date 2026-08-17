/**
 * orchestrate_review 工具行为测试（M2）。
 * 验证：reviewer persona 生效（prompt 角色提示 + REVIEWER_SCHEMA）、aspects 展开、
 * 报告机械汇总、超时中止、防递归 deny。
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
import type { ReviewResult } from '../src/types.ts'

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

async function callReview(ctx: Context, args: unknown) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`call-${++callCounter}`),
    name: 'orchestrate_review',
    arguments: args,
    agent: fakeAgent(),
  })
}

describe('orchestrate_review（M2）', () => {
  it('reviewer persona 生效：角色提示 + REVIEWER_SCHEMA + 防递归 deny', async () => {
    const provider = new ScriptedProvider('scripted', {}, {
      reply: 'r',
      stopReason: 'completed',
      structured: { verdict: '需修复', risks: ['r1'], assumptions_challenged: [], edge_cases: [], suggestions: [] },
    })
    const ctx = await setup(provider)
    const result = await callReview(ctx, { target: '某方案', reviewers: 2 })
    if (result.isError) throw new Error('review should not error')
    for (const s of provider.started) {
      const text = s.request.prompt.map(b => (b.type === 'text' ? b.text : '')).join('')
      // 角色提示
      expect(text).toContain('对抗式审查者')
      // 结构化 schema = REVIEWER_SCHEMA（含 risks/verdict）
      const props = s.request.outputSchema?.properties as Record<string, unknown> | undefined
      expect(props?.risks).toBeDefined()
      expect(props?.verdict).toBeDefined()
      // 防递归
      expect(s.request.toolFilter?.deny).toContain('orchestrate_review')
      expect(s.request.toolFilter?.deny).toContain('orchestrate_delegate')
    }
    const value = result.value as unknown as ReviewResult
    expect(value.mode).toBe('adversarial')
    expect(value.reviews).toHaveLength(2)
    const first = value.reviews[0]?.structured as { verdict?: string }
    expect(first?.verdict).toBe('需修复')
  })

  it('aspects 展开：每个方面一个审查者，任务书含对应方面', async () => {
    const provider = new ScriptedProvider('scripted', {}, {
      reply: 'r',
      stopReason: 'completed',
      structured: { verdict: 'ok', risks: [] },
    })
    const ctx = await setup(provider)
    const result = await callReview(ctx, { target: '某代码库', aspects: ['安全性', '性能'] })
    if (result.isError) throw new Error('review should not error')
    expect(provider.started).toHaveLength(2)
    const texts = provider.started.map(s => s.request.prompt.map(b => (b.type === 'text' ? b.text : '')).join(''))
    expect(texts[0]).toContain('安全性')
    expect(texts[1]).toContain('性能')
    expect(result.value).toBeDefined()
  })

  it('reviewers 上限：reviewers 超 MAX_REVIEWERS 被钳制；缺 target 报错', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'r', stopReason: 'completed' })
    const ctx = await setup(provider)
    const capped = await callReview(ctx, { target: 'x', reviewers: 99 })
    if (capped.isError) throw new Error('review should not error')
    expect(provider.started.length).toBeLessThanOrEqual(5)
    const noTarget = await callReview(ctx, {})
    expect(noTarget.isError).toBe(true)
  })

  it('超时中止：超过 timeoutMs 中止在途审查者，timedOut 标记', async () => {
    const provider = new ScriptedProvider('scripted', {
      0: { delayMs: 500 },
    }, { reply: 'r', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callReview(ctx, { target: 'x', reviewers: 2, timeoutMs: 50 })
    if (result.isError) throw new Error('review should not error')
    const value = result.value as unknown as ReviewResult
    expect(value.timedOut).toBe(true)
    expect(value.children.some(c => c.stopReason === 'aborted')).toBe(true)
  })

  it('aspects 超限钳制：aspects.length > MAX_REVIEWERS 时只 spawn 前 5 个审查者', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'r', stopReason: 'completed', structured: { verdict: 'v', risks: [], assumptions_challenged: [], edge_cases: [], suggestions: [] } })
    const ctx = await setup(provider)
    const aspects = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']
    const result = await callReview(ctx, { target: 'x', aspects })
    if (result.isError) throw new Error('review should not error')
    expect(provider.started.length).toBeLessThanOrEqual(5)
    expect(result.value).toBeDefined()
  })

  it('model 参数透传 agentOptions.model（review per-run 模型）', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'r', stopReason: 'completed', structured: { verdict: 'v', risks: [], assumptions_challenged: [], edge_cases: [], suggestions: [] } })
    const ctx = await setup(provider)
    const result = await callReview(ctx, { target: 'x', reviewers: 1, model: 'deepseek-r2' })
    if (result.isError) throw new Error('review should not error')
    expect(provider.started[0]?.request.agentOptions?.model).toBe('deepseek-r2')
  })
})
