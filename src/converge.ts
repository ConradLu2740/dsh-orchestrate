/**
 * orchestrate_converge —— 后台编排收敛工具（后台化配套）。
 *
 * 后台 run（orchestrate_delegate run_in_background=true）在 registry 里持有子会话句柄
 * （SubagentRun.result 是查询结果通道）。converge 语义 = 等待全部 result（阻塞，用
 * Promise.allSettled），释放句柄，读已渐进写回的 run.children 构建结构化汇总
 * （复用 DelegateResult 结构：children/okCount/failedCount/summary/costTokens）。
 *
 * 兼容：对前台 run（无句柄）也幂等可用——直接读 registry 已收敛的 children。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { OrchestrateRegistry } from './registry.ts'
import type { ConvergeArgs, DelegateResult, RunId } from './types.ts'

/** 从 registry 收敛一个后台 run：等待全部子会话 result 后构建结构化汇总。 */
export async function convergeDelegation(
  registry: OrchestrateRegistry,
  runId: RunId,
): Promise<DelegateResult> {
  const run = registry.get(runId)
  if (!run) throw new Error(`orchestrate_converge: run ${runId} 不存在`)

  const bgChildren = registry.getBackgroundChildren(runId) ?? []
  if (bgChildren.length > 0) {
    // 阻塞收敛：等全部子会话 result（run.result 不 reject，失败走 stopReason）
    await Promise.allSettled(bgChildren.map(c => c.handle.result))
    // 释放句柄（幂等）
    await Promise.all(bgChildren.map(c => c.handle.dispose().catch(() => undefined)))
    registry.clearBackgroundChildren(runId)
  }

  // run.children 已由后台结算处理器渐进写回（此处读到的是完整终态）
  const children = run.children
  const okIdx = new Set(children.filter(c => c.state === 'ok').map(c => c.idx))
  const okTotal = okIdx.size
  const failedTotal = run.tasks.length - okTotal
  const summary: DelegateResult['summary'] = []
  for (const c of children) {
    if (c.state === 'ok') summary.push({ idx: c.idx, label: c.label, result: c.structured ?? null })
  }

  const notes: string[] = []
  if (run.timedOut) notes.push('converge timed out; in-flight subagents aborted')
  if (run.budgetExceeded) notes.push(`soft budget exceeded (~${run.costTokens ?? 0} tokens); remaining subagents aborted`)

  const finalStatus = run.status === 'stopped' ? 'stopped' : 'settled'
  if (run.status === 'running') {
    registry.update(runId, { status: 'settled', timedOut: run.timedOut, children })
  }

  const result: DelegateResult = {
    runId,
    mode: run.mode,
    status: finalStatus,
    children,
    okCount: okTotal,
    failedCount: failedTotal,
    timedOut: run.timedOut,
    ...(run.budgetExceeded ? { budgetExceeded: true } : {}),
    summary,
    ...(run.costTokens !== undefined ? { costTokens: run.costTokens } : {}),
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
  }
  return result
}

/** converge 工具定义。 */
export function createConvergeTool(deps: { registry: OrchestrateRegistry }) {
  return defineTool({
    name: 'orchestrate_converge',
    description:
      '收敛后台编排任务：读取 orchestrate_delegate（run_in_background=true）启动的 run 的全部子会话结果，' +
      '返回结构化汇总（children/okCount/failedCount/summary/costTokens）。' +
      '阻塞语义：若子会话仍在跑，等待全部结束后再收敛；已完成的子会话结果保留。',
    parameters: {
      runId: {
        type: 'string',
        description: '要收敛的后台编排 runId（orchestrate_delegate 传 run_in_background=true 时返回的 runId）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string' },
          mode: { type: 'string' },
          status: { type: 'string' },
          children: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                state: { type: 'string' },
                idx: { type: 'number' },
                label: { type: 'string' },
                childId: { type: 'string' },
                stopReason: { type: 'string' },
                structured: { type: 'json' },
                outputText: { type: 'string' },
              },
            },
          },
          okCount: { type: 'number' },
          failedCount: { type: 'number' },
          timedOut: { type: 'boolean' },
          earlyStopped: { type: 'boolean' },
          budgetExceeded: { type: 'boolean' },
          costTokens: { type: 'number' },
          summary: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                idx: { type: 'number' },
                label: { type: 'string' },
                result: { type: 'json' },
              },
            },
          },
          note: { type: 'string' },
        },
      },
      render(_args, value) {
        const children = (value.children ?? []) as DelegateResult['children']
        const okCount = value.okCount ?? 0
        const failedCount = value.failedCount ?? 0
        const lines = [`🧩 编排收敛完成（run ${value.runId}，${okCount}/${okCount + failedCount} 成功）`]
        if (value.timedOut) lines.push('⚠️ 收敛超时：在途子会话已中止')
        if (value.budgetExceeded) lines.push(`💰 软预算超限（约 ${value.costTokens} tokens）：余下子会话已中止`)
        for (const child of children) {
          if (child.state === 'ok') {
            lines.push(`  [${child.idx}] ✅ ${child.outputText || '(无文本输出)'}`)
          } else {
            lines.push(`  [${child.idx}] ❌ ${child.stopReason}${child.outputText ? `：${child.outputText.slice(0, 200)}` : ''}`)
          }
        }
        if (value.note) lines.push(`note: ${value.note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args: ConvergeArgs) {
      if (!args.runId?.trim()) {
        throw new Error('orchestrate_converge: 需要 runId（后台编排 run 的 id）')
      }
      return convergeDelegation(deps.registry, args.runId)
    },
  })
}
