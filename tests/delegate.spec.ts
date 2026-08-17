/**
 * orchestrate_delegate 工具行为测试（M1）。
 * 通过 ctx.tools.execute 走完整工具流水线；子会话用 scripted provider 模拟。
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
import type { DelegateResult } from '../src/types.ts'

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

async function callDelegate(ctx: Context, args: unknown) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`call-${++callCounter}`),
    name: 'orchestrate_delegate',
    arguments: args,
    agent: fakeAgent(),
  })
}

describe('orchestrate_delegate（M1）', () => {
  it('全成功：3 任务并发收敛，label 约定 + 并发信号量生效', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { tasks: ['t1', 't2', 't3'], concurrency: 2 })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('delegate should succeed')
    const value = result.value as unknown as DelegateResult
    expect(value.okCount).toBe(3)
    expect(value.failedCount).toBe(0)
    expect(value.timedOut).toBe(false)
    expect(value.summary).toHaveLength(3)
    // label 约定
    for (const s of provider.started) {
      expect(s.request.label).toMatch(/^dlg:run-[0-9a-f]{8}:\d+$/)
    }
    // 并发信号量
    expect(provider.maxInFlight).toBeLessThanOrEqual(2)
    // 子请求 deny 编排工具（方案 A）
    for (const s of provider.started) {
      expect(s.request.toolFilter?.deny).toContain('orchestrate_delegate')
    }
  })

  it('部分失败：error/refusal/max-tokens 映射为 failed，partial output 保留', async () => {
    const provider = new ScriptedProvider('scripted', {
      1: { stopReason: 'error' },
      2: { stopReason: 'refusal' },
      3: { stopReason: 'max-tokens', reply: 'partial answer' },
    }, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { tasks: ['ok-0', 'err-1', 'refuse-2', 'partial-3'] })
    if (result.isError) throw new Error('delegate should not error')
    const value = result.value as unknown as DelegateResult
    expect(value.okCount).toBe(1)
    expect(value.failedCount).toBe(3)
    const byIdx = new Map(value.children.map(c => [c.idx, c]))
    expect(byIdx.get(1)?.stopReason).toBe('error')
    expect(byIdx.get(2)?.stopReason).toBe('refusal')
    expect(byIdx.get(3)?.stopReason).toBe('max-tokens')
    expect(byIdx.get(3)?.outputText).toBe('partial answer')
  })

  it('retryFailed：失败子会话重试一次，retry label 并入', async () => {
    const provider = new ScriptedProvider('scripted', {
      1: { stopReason: 'error' },
    }, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { tasks: ['ok-0', 'flaky-1'], converge: { retryFailed: true } })
    if (result.isError) throw new Error('delegate should not error')
    const value = result.value as unknown as DelegateResult
    // 任务级最终结果：重试成功计入最终 ok（2 个任务最终都有结果）
    expect(value.children.some(c => c.label.includes(':retry'))).toBe(true)
    expect(value.okCount).toBe(2)
    expect(value.failedCount).toBe(0)
  })

  it('超时：超过 timeoutMs 中止在途子会话，timedOut 标记 + aborted 呈现', async () => {
    const provider = new ScriptedProvider('scripted', {
      0: { delayMs: 500 },
      1: { delayMs: 500 },
    }, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { tasks: ['slow-0', 'slow-1'], converge: { timeoutMs: 50 } })
    if (result.isError) throw new Error('delegate should not error')
    const value = result.value as unknown as DelegateResult
    expect(value.timedOut).toBe(true)
    expect(provider.disposedCount).toBeGreaterThan(0)
    expect(value.children.filter(c => c.state === 'failed' && c.stopReason === 'aborted').length).toBeGreaterThan(0)
  })

  it('task 单任务路径：等价单任务数组', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { task: 'single task' })
    if (result.isError) throw new Error('delegate should not error')
    const value = result.value as unknown as DelegateResult
    expect(value.okCount).toBe(1)
    expect(provider.started).toHaveLength(1)
  })

  it('参数校验：无 tasks/task 报错；任务数超上限报错', async () => {
    const provider = new ScriptedProvider('scripted')
    const ctx = await setup(provider)
    const empty = await callDelegate(ctx, {})
    expect(empty.isError).toBe(true)
    const tooMany = await callDelegate(ctx, { tasks: Array.from({ length: 21 }, (_, i) => `t${i}`) })
    expect(tooMany.isError).toBe(true)
  })

  it('结构化输出：ok 子会话携带 structured 结果（父侧直接汇总）', async () => {
    const provider = new ScriptedProvider('scripted', {}, {
      reply: 'ok',
      stopReason: 'completed',
      structured: { summary: 's', findings: ['a'], open_questions: [] },
    })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { tasks: ['t1'] })
    if (result.isError) throw new Error('delegate should not error')
    const value = result.value as unknown as DelegateResult
    expect(value.summary[0]?.result).toMatchObject({ summary: 's', findings: ['a'] })
  })

  it('any 模式：minCompleted 个成功即提前收敛，不误报超时，余下子会话以 aborted 收尾', async () => {
    const provider = new ScriptedProvider('scripted', {
      0: { delayMs: 5 },
      1: { delayMs: 5 },
      2: { delayMs: 500 },
    }, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { tasks: ['a', 'b', 'c'], converge: { mode: 'any', minCompleted: 2, timeoutMs: 5000 } })
    if (result.isError) throw new Error('delegate should not error')
    const value = result.value as unknown as DelegateResult
    // 早收：不误报超时
    expect(value.timedOut).toBe(false)
    expect(value.earlyStopped).toBe(true)
    // 2 个成功 + 1 个被中止（aborted，计入 failed 但不污染成功数）
    expect(value.okCount).toBe(2)
    const aborted = value.children.filter(c => c.stopReason === 'aborted')
    expect(aborted.length).toBeGreaterThanOrEqual(1)
  })

  it('any 模式：全部失败时返回失败汇总，不永久等待', async () => {
    const provider = new ScriptedProvider('scripted', {
      0: { stopReason: 'error' },
      1: { stopReason: 'refusal' },
    })
    const ctx = await setup(provider)
    const pending = callDelegate(ctx, {
      tasks: ['error', 'refusal'],
      converge: { mode: 'any', minCompleted: 1, timeoutMs: 1000 },
    })
    const result = await Promise.race([
      pending,
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 200)),
    ])
    expect(result).not.toBe('timeout')
    if (result === 'timeout' || result.isError) throw new Error('any failure should settle')
    const value = result.value as unknown as DelegateResult
    expect(value.okCount).toBe(0)
    expect(value.failedCount).toBe(2)
    expect(value.timedOut).toBe(false)
    expect(value.earlyStopped).toBe(false)
  })

  it('any 模式：超时且零成功时返回超时汇总，不永久等待', async () => {
    const provider = new ScriptedProvider('scripted', {}, { delayMs: 40, stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, {
      tasks: ['slow-0', 'slow-1'],
      converge: { mode: 'any', minCompleted: 1, timeoutMs: 10 },
    })
    if (result.isError) throw new Error('delegate should not error')
    const value = result.value as unknown as DelegateResult
    expect(value.okCount).toBe(0)
    expect(value.failedCount).toBe(2)
    expect(value.timedOut).toBe(true)
    expect(value.earlyStopped).toBe(false)
  })

  it('父级取消：exec.signal abort 时取消传播到在途子会话（不泄漏成本）', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed', delayMs: 500 })
    const ctx = await setup(provider)
    const controller = new AbortController()
    // 启动 delegate 后立即 abort 父信号
    const pending = ctx.tools.execute({
      signal: controller.signal,
      callId: CallId(`call-${++callCounter}`),
      name: 'orchestrate_delegate',
      arguments: { tasks: ['slow-0', 'slow-1'] },
      agent: fakeAgent(),
    })
    setTimeout(() => controller.abort(), 50)
    const result = await pending
    // 官方取消语义：父信号取消 → 工具执行被取消（ABORTED，isError）
    expect(result.isError).toBe(true)
    // 关键：取消已传播到子会话（run.dispose 被调用，不泄漏成本）
    expect(provider.disposedCount).toBeGreaterThan(0)
  })

  it('超时后 retryFailed 不重试 aborted 子会话（避免必败假重试）', async () => {
    const provider = new ScriptedProvider('scripted', {
      0: { delayMs: 500 },
    }, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, {
      tasks: ['slow-0', 'fast-1'],
      converge: { timeoutMs: 50, retryFailed: true },
    })
    if (result.isError) throw new Error('delegate should not error')
    const value = result.value as unknown as DelegateResult
    // 超时中止的子会话不应被重试（无 retry label）
    expect(value.children.some(c => c.label.includes(':retry'))).toBe(false)
  })

  it('maxTokens 软预算：输出累计达预算后中止余下子会话', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'x'.repeat(400), stopReason: 'completed' })
    const ctx = await setup(provider)
    // 400 字符 ≈ 100 token/子会话；预算 120 → 第 2 个完成后超限
    const result = await callDelegate(ctx, { tasks: ['a', 'b', 'c'], maxTokens: 120 })
    if (result.isError) throw new Error('delegate should not error')
    const value = result.value as unknown as DelegateResult
    expect(value.budgetExceeded).toBe(true)
    expect(value.costTokens).toBeGreaterThanOrEqual(120)
    expect(value.children.filter(c => c.stopReason === 'aborted').length).toBeGreaterThan(0)
  })

  it('role 参数：透传角色 prompt + 对应结构化 schema（reviewer）', async () => {
    const provider = new ScriptedProvider('scripted', {}, {
      reply: 'ok',
      stopReason: 'completed',
      structured: { verdict: 'ok', risks: [] },
    })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { tasks: ['t1'], role: 'reviewer' })
    if (result.isError) throw new Error('delegate should not error')
    const s = provider.started[0]!
    const text = s.request.prompt.map(b => (b.type === 'text' ? b.text : '')).join('')
    expect(text).toContain('对抗式审查者')
    const props = s.request.outputSchema?.properties as Record<string, unknown> | undefined
    expect(props?.risks).toBeDefined()
    expect(props?.summary).toBeUndefined()
  })

  it('model 参数：透传 agentOptions.model（per-run 模型）', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { tasks: ['t1', 't2'], model: 'deepseek-r2' })
    if (result.isError) throw new Error('delegate should not error')
    for (const s of provider.started) {
      expect(s.request.agentOptions?.model).toBe('deepseek-r2')
    }
  })

  it('devil 角色：刁难者 persona + DEVIL_SCHEMA（challenge/counterpoints/what_if）', async () => {
    const provider = new ScriptedProvider('scripted', {}, {
      reply: 'ok',
      stopReason: 'completed',
      structured: { challenge: 'c', counterpoints: ['x'], what_if: [] },
    })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, { tasks: ['t1'], role: 'devil' })
    if (result.isError) throw new Error('delegate should not error')
    const s = provider.started[0]!
    const text = s.request.prompt.map(b => (b.type === 'text' ? b.text : '')).join('')
    expect(text).toContain('刁难者')
    const props = s.request.outputSchema?.properties as Record<string, unknown> | undefined
    expect(props?.challenge).toBeDefined()
    expect(props?.counterpoints).toBeDefined()
  })

  it('template 参数：按模板展开任务书并执行（code-review-multi + module 数组）', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callDelegate(ctx, {
      template: 'code-review-multi',
      templateArgs: { module: ['src/a', 'src/b'] },
    })
    if (result.isError) throw new Error('delegate should not error')
    expect(provider.started).toHaveLength(2)
    const texts = provider.started.map(s => s.request.prompt.map(b => (b.type === 'text' ? b.text : '')).join(''))
    expect(texts[0]).toContain('src/a')
    expect(texts[1]).toContain('src/b')
  })

  it('template 参数：与 tasks 互斥报错；缺占位符参数报错', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const both = await callDelegate(ctx, { template: 'code-review-multi', tasks: ['t'] })
    expect(both.isError).toBe(true)
    const missing = await callDelegate(ctx, { template: 'code-review-multi' })
    expect(missing.isError).toBe(true)
  })
})
