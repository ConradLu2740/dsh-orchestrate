/**
 * orchestrate_review —— 对抗式审查工具（M2）。
 *
 * 对给定对象（方案/代码/文档/设计）并行 spawn 多个只读审查者子 Agent（role=reviewer），
 * 每个审查者独立找出风险/挑战假设/边界情况/建议；本工具只做机械汇总，不替父 Agent 决断
 * ——父 Agent 收到报告后逐条评估并决定采纳哪些。
 *
 * 复用了 delegate 的编排引擎（并发/超时/中止/成本估算），语义差异只在角色与报告结构。
 */
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-tools'
import type { SubagentRun, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { DEFAULT_TIMEOUT_MS, ORCHESTRATE_TOOL_NAMES, runDelegation } from './delegate.ts'
import { newRunId, OrchestrateRegistry } from './registry.ts'
import type { DelegationChildStatus, ReviewArgs, ReviewResult } from './types.ts'

/** 每轮审查者上限。 */
export const MAX_REVIEWERS = 5

/** review 工具定义。 */
export function createReviewTool(deps: {
  ctx: { subagents: { start(name: string, request: SubagentStartRequest): Promise<SubagentRun> } }
  registry: OrchestrateRegistry
  provider?: string
  denyTools?: readonly string[]
  maxDepth?: number
  logger?: { warn(message: string): void }
}) {
  const provider = deps.provider ?? 'spawn'
  const denyTools = deps.denyTools ?? ORCHESTRATE_TOOL_NAMES
  const maxDepth = deps.maxDepth ?? 1
  return defineTool({
    name: 'orchestrate_review',
    description:
      '对抗式审查：对给定对象（方案/代码/文档/设计）并行 spawn 多个只读审查者子 Agent，' +
      '独立找出风险、挑战隐含假设、指出边界情况、给改进建议，返回机械汇总报告。' +
      '父 Agent 收到报告后逐条评估、采纳或反驳，不要原样转述。' +
      '适合"这个方案有没有坑 / 帮我挑毛病 / 发布前审查"类任务。' +
      '前台阻塞：本工具返回时即已收敛完毕。',
    parameters: {
      target: {
        type: 'string',
        description: '被审查对象描述（方案/代码路径/文档/设计），需自包含，审查者不依赖额外上下文。',
      },
      aspects: {
        type: 'array',
        items: { type: 'string' },
        description: '审查方面（可选）：每个方面一个审查者；缺省则每个审查者自由审查。',
      },
      reviewers: {
        type: 'number',
        description: `审查者数量（1-${MAX_REVIEWERS}，默认 2；与 aspects 同时给出时取较大值，上限 ${MAX_REVIEWERS}）。`,
      },
      model: {
        type: 'string',
        description: 'per-run 模型 id（缺省沿用父模型）。',
      },
      maxTokens: {
        type: 'number',
        description: '软预算（估算 token）：审查者输出累计达到后中止余下审查者。',
      },
      timeoutMs: {
        type: 'number',
        description: `收敛超时 ms（默认 ${DEFAULT_TIMEOUT_MS}）。`,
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
          timedOut: { type: 'boolean' },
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
          reviews: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                idx: { type: 'number' },
                label: { type: 'string' },
                structured: { type: 'json' },
                outputText: { type: 'string' },
              },
            },
          },
          costTokens: { type: 'number' },
          note: { type: 'string' },
        },
      },
      render(_args, value) {
        const reviews = (value.reviews ?? []) as ReviewResult['reviews']
        const lines = [`🔍 对抗审查完成（run ${value.runId}，${reviews.length} 份意见）`]
        if (value.timedOut) lines.push('⚠️ 收敛超时：在途审查者已中止')
        for (const r of reviews) {
          const s = r.structured as { verdict?: string; risks?: string[] } | undefined
          lines.push(`  [${r.idx}] ${s?.verdict ?? '(无 verdict)'}：${(s?.risks ?? []).length} 个风险`)
        }
        if (value.note) lines.push(`note: ${value.note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args: ReviewArgs, exec: ToolRunContext) {
      if (!args.target?.trim()) {
        throw new Error('orchestrate_review: 需要 target（被审查对象描述）')
      }
      if (!exec.agent) {
        throw new Error('orchestrate_review: 需要在 Agent 会话内调用')
      }
      const aspects = args.aspects ?? []
      const reviewerCount = Number.isInteger(args.reviewers ?? 2) ? (args.reviewers ?? 2) : Math.round(args.reviewers ?? 2)
      const reviewerCountClamped = Math.min(Math.max(reviewerCount, 1), MAX_REVIEWERS)
      const count = Math.min(Math.max(aspects.length, reviewerCountClamped), MAX_REVIEWERS)
      // 每个审查者一个独立任务书：有方面则按方面审查，否则自由审查
      const tasks: string[] = []
      for (let i = 0; i < count; i++) {
        const aspect = aspects[i]
        tasks.push(
          aspect
            ? `审查对象：\n${args.target}\n\n审查方面（本次只审这一个方面）：${aspect}`
            : `审查对象：\n${args.target}\n\n自由审查：从你认为最重要的角度审查，但必须给出可执行意见。`,
        )
      }
      const result = await runDelegation(
        { subagents: deps.ctx.subagents },
        deps.registry,
        exec.agent,
        {
          tasks,
          runId: newRunId(),
          concurrency: Math.min(count, 4),
          timeoutMs: args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          retryFailed: false,
          mode: 'all',
          provider,
          denyTools,
          maxDepth,
          role: 'reviewer',
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.maxTokens !== undefined ? { budgetTokens: args.maxTokens } : {}),
          orchestrateMode: 'adversarial',
          parentSignal: exec.signal,
        },
        deps.logger,
      )
      type OkWithStructured = Extract<DelegationChildStatus, { state: 'ok' }> & { structured: JsonValue }
      const okChildren = result.children.filter(
        (c): c is OkWithStructured => c.state === 'ok' && c.structured !== undefined,
      )
      const dropped = result.children.filter(c => c.state === 'ok' && c.structured === undefined).length
      const reviews: ReviewResult['reviews'] = okChildren.map(c => ({
        idx: c.idx,
        label: c.label,
        structured: c.structured,
        outputText: c.outputText,
      }))
      const value: ReviewResult = {
        runId: result.runId,
        mode: 'adversarial',
        status: result.status,
        children: result.children,
        timedOut: result.timedOut,
        reviews,
        ...(result.costTokens !== undefined ? { costTokens: result.costTokens } : {}),
        ...(result.note ? { note: result.note } : {}),
        ...(dropped > 0 ? { note: [result.note, `${dropped} 个审查者未返回结构化结果，已从报告汇总中省略`].filter(Boolean).join('; ') } : {}),
      }
      return value
    },
  })
}
