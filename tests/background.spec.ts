/**
 * 后台化（run_in_background + orchestrate_converge）行为测试。
 * 验证：后台启动立即返回 running（非阻塞）、converge 阻塞收敛到完整结果、
 * status 显示后台 run 的 background 标志与完成比例、stop 可中止后台 run、
 * converge 参数校验；以及默认 run_in_background=false 行为不变。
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

async function callTool(ctx: Context, name: string, args: unknown) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`call-${++callCounter}`),
    name,
    arguments: args,
    agent: fakeAgent(),
  })
}

interface BackgroundResult {
  runId: string
  status: string
  background: boolean
  taskCount: number
  note?: string
}

interface StatusRun {
  runId: string
  status: string
  background?: boolean
  taskCount: number
  doneCount: number
  okCount: number
  failedCount: number
}

describe('后台化（run_in_background + orchestrate_converge）', () => {
  it('后台启动立即返回 running（非阻塞）→ 稍后 converge 拿到完整结果', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed', delayMs: 30 })
    const ctx = await setup(provider)
    const result = await callTool(ctx, 'orchestrate_delegate', { tasks: ['t1', 't2', 't3'], run_in_background: true })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('background delegate should succeed')
    const bg = result.value as unknown as BackgroundResult
    expect(bg.status).toBe('running')
    expect(bg.background).toBe(true)
    expect(bg.taskCount).toBe(3)
    expect(bg.runId).toMatch(/^run-/)
    // 非阻塞：delegate 返回时子会话仍在跑（未收敛）
    expect(provider.inFlight).toBeGreaterThan(0)

    // 稍后 converge：阻塞等到全部结束，返回完整汇总
    const converge = await callTool(ctx, 'orchestrate_converge', { runId: bg.runId })
    expect(converge.isError).toBe(false)
    if (converge.isError) throw new Error('converge should succeed')
    const cval = converge.value as unknown as DelegateResult
    expect(cval.status).toBe('settled')
    expect(cval.okCount).toBe(3)
    expect(cval.failedCount).toBe(0)
    expect(cval.summary).toHaveLength(3)
    expect(cval.children.every(c => c.state === 'ok')).toBe(true)
  })

  it('converge 阻塞语义：调用时仍在跑 → 等待全部结束再收敛（部分失败保留）', async () => {
    const provider = new ScriptedProvider('scripted', {
      1: { stopReason: 'error', reply: 'boom', delayMs: 40 },
    }, { reply: 'ok', stopReason: 'completed', delayMs: 40 })
    const ctx = await setup(provider)
    const bg = await callTool(ctx, 'orchestrate_delegate', { tasks: ['a', 'b'], run_in_background: true })
    const runId = (bg.value as unknown as BackgroundResult).runId
    // 立即 converge：子会话仍在跑，应阻塞等到结束（而非返回 pending）
    const converge = await callTool(ctx, 'orchestrate_converge', { runId })
    expect(converge.isError).toBe(false)
    const cval = converge.value as unknown as DelegateResult
    expect(cval.okCount).toBe(1)
    expect(cval.failedCount).toBe(1)
    const failed = cval.children.find(c => c.idx === 1)
    expect(failed?.stopReason).toBe('error')
    expect(failed?.outputText).toBe('boom')
  })

  it('status 显示后台 run：background 标志 + running + 完成比例（doneCount/taskCount）', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed', delayMs: 400 })
    const ctx = await setup(provider)
    const bg = await callTool(ctx, 'orchestrate_delegate', { tasks: ['t1', 't2'], run_in_background: true })
    const runId = (bg.value as unknown as BackgroundResult).runId

    // 刚启动：仍在跑，完成比例未满
    const status1 = await callTool(ctx, 'orchestrate_status', {})
    const runs1 = (status1.value as unknown as { runs: StatusRun[] }).runs
    expect(runs1).toHaveLength(1)
    expect(runs1[0]?.background).toBe(true)
    expect(runs1[0]?.status).toBe('running')
    expect(runs1[0]?.taskCount).toBe(2)
    expect(runs1[0]?.doneCount).toBeLessThan(2)

    // converge 阻塞等到结束后，status 显示已收敛
    await callTool(ctx, 'orchestrate_converge', { runId })
    const status2 = await callTool(ctx, 'orchestrate_status', {})
    const runs2 = (status2.value as unknown as { runs: StatusRun[] }).runs
    expect(runs2[0]?.status).toBe('settled')
    expect(runs2[0]?.doneCount).toBe(2)
    expect(runs2[0]?.okCount).toBe(2)
  })

  it('stop 中止后台 run：在途子会话以 aborted 收尾，status=stopped', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed', delayMs: 200 })
    const ctx = await setup(provider)
    const bg = await callTool(ctx, 'orchestrate_delegate', { tasks: ['t1', 't2'], run_in_background: true })
    const runId = (bg.value as unknown as BackgroundResult).runId

    const stop = await callTool(ctx, 'orchestrate_stop', { runId })
    expect(stop.isError).toBe(false)
    const stopVal = stop.value as unknown as { stopped: string[] }
    expect(stopVal.stopped).toContain(runId)

    // 收敛后台 run：子会话被中止（aborted），status 保留 stopped
    const converge = await callTool(ctx, 'orchestrate_converge', { runId })
    expect(converge.isError).toBe(false)
    const cval = converge.value as unknown as DelegateResult
    expect(cval.status).toBe('stopped')
    expect(cval.children.filter(c => c.stopReason === 'aborted').length).toBeGreaterThan(0)
    // 子会话句柄已释放（dispose 被调用）
    expect(provider.disposedCount).toBeGreaterThan(0)
  })

  it('converge 参数校验：缺 runId 或 runId 不存在报错', async () => {
    const provider = new ScriptedProvider('scripted')
    const ctx = await setup(provider)
    const missing = await callTool(ctx, 'orchestrate_converge', {})
    expect(missing.isError).toBe(true)
    const unknown = await callTool(ctx, 'orchestrate_converge', { runId: 'run-no-such' })
    expect(unknown.isError).toBe(true)
  })

  it('默认 run_in_background=false 行为不变：返回 settled（无 background 标志）', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const result = await callTool(ctx, 'orchestrate_delegate', { tasks: ['t1', 't2'] })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('foreground delegate should succeed')
    const value = result.value as unknown as DelegateResult & { background?: boolean }
    expect(value.status).toBe('settled')
    expect(value.background).toBeUndefined()
    expect(value.okCount).toBe(2)
  })

  it('后台 run 超时：timeoutMs 到期 → timedOut 标记 + 子会话 aborted + converge 读到 timedOut', async () => {
    const provider = new ScriptedProvider('scripted', {
      0: { delayMs: 500 },
    }, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const start = await callTool(ctx, 'orchestrate_delegate', {
      tasks: ['slow-0', 'fast-1'],
      run_in_background: true,
      converge: { timeoutMs: 50 },
    })
    if (start.isError) throw new Error('bg delegate should not error')
    const sv = start.value as unknown as { runId: string; background: boolean }
    expect(sv.background).toBe(true)
    // 超时已过，converge 等待结算后读到 timedOut
    const converge = await callTool(ctx, 'orchestrate_converge', { runId: sv.runId })
    if (converge.isError) throw new Error('converge should not error')
    const cv = converge.value as unknown as DelegateResult
    expect(cv.timedOut).toBe(true)
    expect(cv.children.filter(c => c.stopReason === 'aborted').length).toBeGreaterThan(0)
  })

  it('后台模式忽略 mode=any/retryFailed：无早收、无重试，note 有提示', async () => {
    const provider = new ScriptedProvider('scripted', {
      1: { stopReason: 'error' },
    }, { reply: 'ok', stopReason: 'completed' })
    const ctx = await setup(provider)
    const start = await callTool(ctx, 'orchestrate_delegate', {
      tasks: ['ok-0', 'err-1', 'ok-2'],
      run_in_background: true,
      converge: { mode: 'any', minCompleted: 1, retryFailed: true },
    })
    if (start.isError) throw new Error('bg delegate should not error')
    const sv = start.value as unknown as { runId: string; note?: string }
    expect(sv.note).toMatch(/后台模式忽略/)
    // converge 等全部（无早收）：3 个任务全部结算（1 失败）
    const converge = await callTool(ctx, 'orchestrate_converge', { runId: sv.runId })
    if (converge.isError) throw new Error('converge should not error')
    const cv = converge.value as unknown as DelegateResult
    expect(cv.okCount).toBe(2)
    expect(cv.failedCount).toBe(1)
    // 无 retry：失败子会话不重试（children 无 retry label）
    expect(cv.children.some(c => c.label.includes(':retry'))).toBe(false)
  })

  it('容量淘汰兜底：全 running 超容量时 abort 最旧 running 并清理', async () => {
    const provider = new ScriptedProvider('scripted', {}, { reply: 'ok', stopReason: 'completed', delayMs: 300 })
    const ctx = await setup(provider, { registryCapacity: 3 })
    // 连续启动 5 个后台 run（running 中，不 converge）
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const r = await callTool(ctx, 'orchestrate_delegate', { tasks: ['t'], run_in_background: true })
      if (r.isError) throw new Error('bg delegate should not error')
      ids.push((r.value as unknown as { runId: string }).runId)
    }
    // 等全部结算后：registry 应只保留 capacity 个（最旧的被 abort+淘汰）
    await new Promise(resolve => setTimeout(resolve, 400))
    const status = await callTool(ctx, 'orchestrate_status', {})
    if (status.isError) throw new Error('status should not error')
    const runs = (status.value as unknown as { runs: unknown[] }).runs
    expect(runs.length).toBeLessThanOrEqual(3)
  })
})
