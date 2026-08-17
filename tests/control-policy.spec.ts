/**
 * orchestrate_status / orchestrate_stop / 决策注入测试（M1 + 方案 C）。
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as dshOrchestrate from '../src/index.ts'
import { ScriptedProvider } from './helpers/scripted-provider.ts'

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

async function callTool(ctx: Context, name: string, args: unknown) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`call-${++callCounter}`),
    name,
    arguments: args,
    agent: fakeAgent(),
  })
}

describe('orchestrate_status / orchestrate_stop（M1）', () => {
  it('status：delegate 后能查到已完成的编排记录', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    await callTool(ctx, 'orchestrate_delegate', { tasks: ['t1', 't2'] })
    const result = await callTool(ctx, 'orchestrate_status', {})
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('status should succeed')
    const value = result.value as unknown as { runs: Array<{ runId: string; status: string; okCount: number }> }
    expect(value.runs).toHaveLength(1)
    expect(value.runs[0]?.status).toBe('settled')
    expect(value.runs[0]?.okCount).toBe(2)
  })

  it('stop：中止指定 run 的在途子会话', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed', delayMs: 500 })
    const ctx = await setup(provider)
    // 用收敛超时让 delegate 结束后 registry 仍记录（前台阻塞下无法跨调用 stop running，
    // 因此验证 stop 对 registry 中 run 的状态更新 + abort 幂等）
    await callTool(ctx, 'orchestrate_delegate', { tasks: ['t1'], converge: { timeoutMs: 50 } })
    const status = await callTool(ctx, 'orchestrate_status', {})
    const value = status.isError ? null : (status.value as unknown as { runs: Array<{ runId: string }> })
    const runId = value?.runs[0]?.runId
    expect(runId).toBeDefined()
    const stop = await callTool(ctx, 'orchestrate_stop', { runId })
    expect(stop.isError).toBe(false)
    // 已完成 run 的 abort 是 no-op（幂等）
    const after = await callTool(ctx, 'orchestrate_status', {})
    const afterValue = after.isError ? null : (after.value as unknown as { runs: Array<{ runId: string; status: string }> })
    expect(afterValue?.runs[0]?.status).toBe('settled')
  })

  it('stop：无 runId 时中止全部 running（无 running 时 no-op）', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const stop = await callTool(ctx, 'orchestrate_stop', {})
    expect(stop.isError).toBe(false)
  })
})

describe('orchestration:policy 决策注入（M1）', () => {
  it('默认注入决策段', async () => {
    const provider = new ScriptedProvider('scripted')
    const ctx = await setup(provider)
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.sections.some(s => s.name === dshOrchestrate.ORCHESTRATION_POLICY_SECTION.name)).toBe(true)
    const rendered = assembly.sections.find(s => s.name === dshOrchestrate.ORCHESTRATION_POLICY_SECTION.name)
    expect(rendered?.text).toContain('协作编排策略')
    expect(rendered?.text).toContain('不要依赖用户是否说出“子 Agent”')
    expect(rendered?.text).toContain('两个以上非显然方案')
  })

  it('auto: false 时不注入决策段（只被动响应）', async () => {
    const provider = new ScriptedProvider('scripted')
    const ctx = await setup(provider, { auto: false })
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.sections.some(s => s.name === dshOrchestrate.ORCHESTRATION_POLICY_SECTION.name)).toBe(false)
  })
})

describe('方案 C：决策段仅根 Agent 可见（2026-08-16）', () => {
  it('根 Agent（depth 0）可见完整策略', async () => {
    const provider = new ScriptedProvider('scripted')
    const ctx = await setup(provider)
    const root = { id: SessionId('root'), options: {}, session: { header: {} } } as unknown as Agent
    const assembly = await ctx.systemPrompt.assemble({ agent: root, scope: root as never })
    const rendered = assembly.sections.find(s => s.name === dshOrchestrate.ORCHESTRATION_POLICY_SECTION.name)
    expect(rendered?.text).toContain('协作编排策略')
  })

  it('子 Agent（depth 1）决策段为空串 → 官方 renderPrompt 渲染输出不含策略', async () => {
    const provider = new ScriptedProvider('scripted')
    const ctx = await setup(provider)
    const child = { id: SessionId('child'), options: { subagentDepth: 1 }, session: { header: {} } } as unknown as Agent
    const assembly = await ctx.systemPrompt.assemble({ agent: child, scope: child as never })
    const rendered = assembly.sections.find(s => s.name === dshOrchestrate.ORCHESTRATION_POLICY_SECTION.name)
    expect(rendered?.text).toBe('')
    // 走官方 renderPrompt：空串被过滤，最终渲染文本不含策略
    expect(renderPrompt(assembly)).not.toContain('协作编排策略')
  })

  it('无 agent 上下文（诊断/冷读）仍显示完整策略（不回归）', async () => {
    const provider = new ScriptedProvider('scripted')
    const ctx = await setup(provider)
    const assembly = await ctx.systemPrompt.assemble()
    const rendered = assembly.sections.find(s => s.name === dshOrchestrate.ORCHESTRATION_POLICY_SECTION.name)
    expect(rendered?.text).toContain('协作编排策略')
    expect(rendered?.text).toContain('至少两个互不依赖的实质工作单元')
    expect(rendered?.text).toContain('不要依赖用户是否说出“子 Agent”')
  })
})
