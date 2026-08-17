/**
 * orchestrate_explore —— 多样性探索工具（M2）。
 *
 * 对给定主题 spawn 多个只读调研者子 Agent（role=researcher），各沿独立方向探索，
 * 返回带置信度的发现；本工具只做机械汇总，父 Agent 负责交叉对比、筛选与综合。
 *
 * 复用了 delegate 的编排引擎（并发/超时/中止/成本估算），语义差异只在角色与报告结构。
 */
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-tools'
import type { SubagentRun, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { DEFAULT_TIMEOUT_MS, ORCHESTRATE_TOOL_NAMES, runDelegation } from './delegate.ts'
import { newRunId, OrchestrateRegistry } from './registry.ts'
import type { DelegationChildStatus, ExploreArgs, ExploreResult } from './types.ts'

/** 每轮方向数上限。 */
export const MAX_DIRECTIONS = 6

/** explore 工具定义。 */
export function createExploreTool(deps: {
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
    name: 'orchestrate_explore',
    description:
      '多样性探索：对给定主题并行 spawn 多个只读调研者子 Agent，各沿独立方向探索，' +
      '返回带置信度的发现报告（机械汇总，不去重）。' +
      '父 Agent 负责交叉对比、筛选与综合成最终结论。' +
      '适合"有哪些可能的方向 / 多角度调研 / 开放性问题探索"类任务。' +
      '前台阻塞：本工具返回时即已收敛完毕。',
    parameters: {
      topic: {
        type: 'string',
        description: '探索主题（需自包含）。',
      },
      directions: {
        type: 'array',
        items: { type: 'string' },
        description: '明确探索方向（推荐）：每个方向一个调研者；与 directionsCount 互斥，优先于它。',
      },
      directionsCount: {
        type: 'number',
        description: `方向数量（1-${MAX_DIRECTIONS}，默认 3；仅 directions 缺省时生效）。`,
      },
      model: {
        type: 'string',
        description: 'per-run 模型 id（缺省沿用父模型）。',
      },
      maxTokens: {
        type: 'number',
        description: '软预算（估算 token）：调研者输出累计达到后中止余下调研者。',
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
          directions: {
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
        const directions = (value.directions ?? []) as ExploreResult['directions']
        const lines = [`🧭 多样性探索完成（run ${value.runId}，${directions.length} 个方向）`]
        if (value.timedOut) lines.push('⚠️ 收敛超时：在途调研者已中止')
        for (const d of directions) {
          const s = d.structured as { summary?: string; confidence?: number } | undefined
          const conf = s?.confidence !== undefined ? ` (confidence ${s.confidence})` : ''
          lines.push(`  [${d.idx}] ${s?.summary ?? '(无 summary)'}${conf}`)
        }
        if (value.note) lines.push(`note: ${value.note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args: ExploreArgs, exec: ToolRunContext) {
      if (!args.topic?.trim()) {
        throw new Error('orchestrate_explore: 需要 topic（探索主题）')
      }
      if (!exec.agent) {
        throw new Error('orchestrate_explore: 需要在 Agent 会话内调用')
      }
      const directions = args.directions ?? []
      // 显式方向也受 MAX_DIRECTIONS 上限约束（成本边界）；超限截断并提示
      const count = directions.length > 0
        ? Math.min(directions.length, MAX_DIRECTIONS)
        : Math.min(
          Math.max(
            Number.isInteger(args.directionsCount ?? 3)
              ? (args.directionsCount ?? 3)
              : Math.round(args.directionsCount ?? 3),
            1,
          ),
          MAX_DIRECTIONS,
        )
      const truncated = directions.length > count
      const tasks: string[] = []
      for (let i = 0; i < count; i++) {
        const direction = directions[i]
        tasks.push(
          direction
            ? `探索主题：${args.topic}\n\n探索方向（本次只沿这一个方向）：${direction}`
            : `探索主题：${args.topic}\n\n探索方向 ${i + 1}：从一个有潜力的独立角度展开（不要重复显而易见的答案，给出有信息量的发现）。`,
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
          role: 'researcher',
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.maxTokens !== undefined ? { budgetTokens: args.maxTokens } : {}),
          orchestrateMode: 'diverse',
          parentSignal: exec.signal,
        },
        deps.logger,
      )
      type OkWithStructured = Extract<DelegationChildStatus, { state: 'ok' }> & { structured: JsonValue }
      const okChildren = result.children.filter(
        (c): c is OkWithStructured => c.state === 'ok' && c.structured !== undefined,
      )
      const dropped = result.children.filter(c => c.state === 'ok' && c.structured === undefined).length
      const directionReports: ExploreResult['directions'] = okChildren.map((c) => {
        // confidence 越界钳制到 0-1（官方 schema 子集不支持 minimum/maximum）
        const s = c.structured as { summary?: string; findings?: string[]; confidence?: number; evidence?: string[] }
        if (typeof s.confidence === 'number' && (s.confidence < 0 || s.confidence > 1)) {
          return {
            idx: c.idx,
            label: c.label,
            structured: { ...s, confidence: Math.max(0, Math.min(1, s.confidence)) },
            outputText: c.outputText,
          }
        }
        return { idx: c.idx, label: c.label, structured: c.structured, outputText: c.outputText }
      })
      const value: ExploreResult = {
        runId: result.runId,
        mode: 'diverse',
        status: result.status,
        children: result.children,
        timedOut: result.timedOut,
        directions: directionReports,
        ...(result.costTokens !== undefined ? { costTokens: result.costTokens } : {}),
        ...(result.note ? { note: result.note } : {}),
        ...(truncated ? { note: [result.note, `directions 超过上限 ${MAX_DIRECTIONS}，已截断为前 ${count} 个`].filter(Boolean).join('; ') } : {}),
        ...(dropped > 0 ? { note: [result.note, `${dropped} 个调研者未返回结构化结果，已从报告汇总中省略`].filter(Boolean).join('; ') } : {}),
      }
      return value
    },
  })
}
