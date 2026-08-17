/**
 * orchestrate_delegate —— 并行拆分编排工具（M1 核心）。
 *
 * 前台阻塞 + 内聚收敛：接受任务书数组，并发 spawn 子 Agent（官方 in-process spawn
 * provider），等待全部（或前 N 个成功）结果，映射 stopReason，支持重试/超时中止，返回
 * 结构化汇总。
 *
 * M1 审查修订（2026-08-16，对抗式审查 v1）：
 * - 独立 timedOut 标志：仅定时器触发置 true；any 早收（earlyStop）不再误报超时
 * - 接入父级 exec.signal：用户取消回合 → 中止在途子会话
 * - 子请求显式 maxDepth（默认 1）兜底防递归；toolFilter 降级 fail-loud（warn + note）
 * - retryFailed 只重试 error/refusal/max-tokens，跳过 aborted
 * - maxTokens 软预算：按输出长度估算 token，超预算中止余下子会话
 * - runId 使用 16 位十六进制（降低碰撞）
 * - minCompleted 语义 = 成功完成数（非 settled），并做正整数校验
 */
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-tools'
import type { SubagentResult, SubagentRun, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { fileURLToPath } from 'node:url'
import { buildTaskPrompt } from './taskbook.ts'
import { resolvePersona } from './persona.ts'
import { childLabel, newRunId, OrchestrateRegistry } from './registry.ts'
import type { BackgroundChild } from './registry.ts'
import { expandTemplateTasks, loadTemplate, type TemplateArgs } from './template-loader.ts'
import type { DelegateArgs, DelegateBackgroundResult, DelegateResult, DelegationChildStatus, DelegationRun, OrchestrateMode, OrchestrateRole } from './types.ts'

/** 子 Agent 必须被隐藏的编排工具（防子再编排，Spike B 方案 A 已验证）。 */
export const ORCHESTRATE_TOOL_NAMES = [
  'orchestrate_delegate',
  'orchestrate_status',
  'orchestrate_stop',
  'orchestrate_review',
  'orchestrate_explore',
  'orchestrate_converge',
] as const

/** 默认并发在途上限。 */
export const DEFAULT_CONCURRENCY = 4
/** 默认收敛超时（ms）。 */
export const DEFAULT_TIMEOUT_MS = 600_000
/** 每编排任务子 Agent 数上限。 */
export const MAX_TASKS = 20
/** 默认子 Agent 数建议区间（决策注入用）。 */
export const TASK_RANGE = [2, 8] as const
/** 默认递归深度上限（子 Agent 不能再派子 Agent）。 */
export const DEFAULT_MAX_DEPTH = 1
/** registry 保留的编排记录上限。 */
export const REGISTRY_CAPACITY = 100
/** token 估算：每字符近似 token 数（估算用）。 */
const CHARS_PER_TOKEN = 4

interface RunOptions {
  tasks: string[]
  runId: string
  concurrency: number
  timeoutMs: number
  retryFailed: boolean
  mode: 'all' | 'any'
  /** mode=any 时至少成功完成的子会话数（缺省 1；mode=all 时忽略）。 */
  minCompleted?: number
  provider: string
  /** 子 Agent toolFilter deny 列表。 */
  denyTools: readonly string[]
  /** 递归深度上限。 */
  maxDepth: number
  /** 编排模式（registry 记录用）。 */
  orchestrateMode?: OrchestrateMode
  /** 软预算（估算 token），超预算中止余下子会话。 */
  budgetTokens?: number
  /** 子 Agent 角色（决定 prompt 视角与结构化输出 schema）。 */
  role?: OrchestrateRole
  /** per-run 模型（透传 agentOptions.model）。 */
  model?: string
  /** 父级取消信号（用户/模型取消回合时中止子会话）。 */
  parentSignal?: AbortSignal
}

/** 并发信号量：同时最多 limit 个在途。注意：本类面向"一次性批量启动 + 串行重试"调用模式。 */
class Semaphore {
  private active = 0
  private queue: Array<() => void> = []
  constructor(private readonly limit: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++
      return
    }
    await new Promise<void>(resolve => this.queue.push(resolve))
    this.active++
  }

  release(): void {
    this.active--
    const next = this.queue.shift()
    if (next) next()
  }
}

function textOf(result: SubagentResult): string {
  return result.output.filter(b => b.type === 'text').map(b => b.text ?? '').join('')
}

/** 按输出文本估算 token 消耗（chars/4；真实 token 计数官方 SubagentResult 未暴露）。 */
function estimateTokens(result: SubagentResult): number {
  return Math.ceil(textOf(result).length / CHARS_PER_TOKEN)
}

/** 把一个已结算的 SubagentResult 映射为子会话终态（后台 run 用）。 */
function childFromResult(
  result: SubagentResult,
  idx: number,
  label: string,
  childId: string,
): DelegationChildStatus {
  if (result.stopReason === 'completed') {
    return {
      state: 'ok',
      idx,
      label,
      childId,
      stopReason: 'completed',
      ...(result.structured !== undefined ? { structured: result.structured as JsonValue } : {}),
      outputText: textOf(result),
    }
  }
  return {
    state: 'failed',
    idx,
    label,
    childId,
    stopReason: result.stopReason,
    outputText: textOf(result),
  }
}

/**
 * 编排引擎（可独立测试）。
 */
export async function runDelegation(
  ctx: { subagents: { start(name: string, request: SubagentStartRequest): Promise<SubagentRun> } },
  registry: OrchestrateRegistry,
  parent: Agent,
  options: RunOptions,
  log?: { warn(message: string): void },
): Promise<DelegateResult> {
  const controller = new AbortController()
  const children: DelegationChildStatus[] = []
  const semaphore = new Semaphore(options.concurrency)
  const createdAt = Date.now()
  /** 仅定时器触发时为 true（区别于 any 早收 / stop 中止）。 */
  let timedOut = false
  let earlyStopped = false
  /** 软预算已超：中止余下子会话。 */
  let budgetExceeded = false
  let costTokens = 0
  let downgraded = false

  const run = {
    runId: options.runId,
    mode: (options.orchestrateMode ?? 'parallel') as OrchestrateMode,
    status: 'running' as const,
    createdAt,
    timedOut: false,
    children,
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    tasks: options.tasks,
  }
  registry.create(run, controller)

  // 超时中止：超时后 abort → 在途子会话 stopReason=aborted
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.timeoutMs)

  // 父级取消：用户/模型取消回合 → 中止在途子会话（父级信号不反向影响本地控制器标志）
  const parentAbort = (): void => { controller.abort() }
  if (options.parentSignal) {
    if (options.parentSignal.aborted) controller.abort()
    else options.parentSignal.addEventListener('abort', parentAbort, { once: true })
  }

  const spawnOne = async (idx: number, taskText: string, label: string): Promise<void> => {
    await semaphore.acquire()
    let runHandle: SubagentRun | undefined
    try {
      const persona = resolvePersona(options.role)
      const request: SubagentStartRequest = {
        label,
        prompt: buildTaskPrompt(taskText, options.role),
        parent,
        signal: controller.signal,
        outputSchema: persona.outputSchema,
        toolFilter: { deny: [...options.denyTools] },
        maxDepth: options.maxDepth,
        ...(options.model ? { agentOptions: { model: options.model } } : {}),
      }
      try {
        runHandle = await ctx.subagents.start(options.provider, request)
      } catch (error) {
        // toolFilter 的 deny 命名可能不在 restrictableNames（工具注册层级差异）。
        // fail-loud：不静默降级丢防护——warn + 记录 note，由上层决定是否继续。
        if (error instanceof Error && error.message.includes('tools.restrict() names unknown global tool')) {
          downgraded = true
          log?.warn(`[dsh-orchestrate] toolFilter deny downgraded for child ${label}: ${error.message}`)
          // 仍带 maxDepth 兜底（depth 上限仍在），仅放弃工具隐藏
          const { toolFilter: _dropped, ...withoutFilter } = request
          runHandle = await ctx.subagents.start(options.provider, withoutFilter)
        } else {
          throw error
        }
      }
      const result = await runHandle.result
      costTokens += estimateTokens(result)
      children.push(childFromResult(result, idx, label, String(runHandle.id)))
      // 软预算检查：超预算则中止余下子会话
      if (options.budgetTokens !== undefined && costTokens >= options.budgetTokens) {
        budgetExceeded = true
        controller.abort()
      }
    } catch (error) {
      // 控制器已中止时（超时/any 早收/父级取消/预算超限），未启动的子会话记为 aborted
      const reason = controller.signal.aborted ? 'aborted' : 'error'
      children.push({
        state: 'failed',
        idx,
        label,
        stopReason: reason,
        outputText: error instanceof Error ? error.message : String(error),
      })
    } finally {
      if (runHandle) await runHandle.dispose()
      semaphore.release()
    }
  }

  // 并发启动（信号量限流）
  const started: Promise<void>[] = []
  for (let idx = 0; idx < options.tasks.length; idx++) {
    started.push(spawnOne(idx, options.tasks[idx] ?? '', childLabel(options.runId, idx)))
  }
  if (options.mode === 'any') {
    // 等前 minCompleted 个【成功】完成即提前收敛，中止其余
    const minCompleted = Math.max(options.minCompleted ?? 1, 1)
    let okCount = 0
    await new Promise<void>((resolve) => {
      let settled = 0
      const check = (): void => {
        if (okCount >= minCompleted) {
          earlyStopped = true
          controller.abort()
          resolve()
          return
        }
        // Failure, timeout, parent cancellation, and budget aborts must all
        // release the convergence wait; the final allSettled below still
        // waits for child cleanup before producing the digest.
        if (controller.signal.aborted || settled >= started.length) resolve()
      }
      const observe = (): void => {
        settled++
        // 需要精确统计当前 ok 数：直接从 children 读
        okCount = children.filter(c => c.state === 'ok').length
        check()
      }
      for (const p of started) p.then(observe, observe)
      check()
    })
  } else {
    await Promise.allSettled(started)
  }

  // 等待所有已启动调用收尾（被 abort 的子会话以 aborted 呈现）
  await Promise.allSettled(started)
  clearTimeout(timeout)
  if (options.parentSignal) options.parentSignal.removeEventListener('abort', parentAbort)

  // retryFailed：只重试非中止类失败（error/refusal/max-tokens），跳过 aborted
  if (options.retryFailed && !controller.signal.aborted) {
    const retryable = children.filter(
      (c): c is Extract<DelegationChildStatus, { state: 'failed' }> =>
        c.state === 'failed' && c.stopReason !== 'aborted',
    )
    for (const c of retryable) {
      await spawnOne(c.idx, options.tasks[c.idx] ?? '', `${childLabel(options.runId, c.idx)}:retry`)
    }
  }

  // 任务级最终结果：每个 idx 只要存在 ok 记录即算成功（重试成功计入最终 ok）
  const okIdx = new Set(children.filter(c => c.state === 'ok').map(c => c.idx))
  const okTotal = okIdx.size
  const failedTotal = options.tasks.length - okTotal
  const summaryByIdx = new Map<number, { idx: number; label: string; result: JsonValue }>()
  for (const c of children) {
    if (c.state === 'ok') summaryByIdx.set(c.idx, { idx: c.idx, label: c.label, result: c.structured ?? null })
  }
  const summary = [...summaryByIdx.values()]

  const notes: string[] = []
  if (timedOut) notes.push(`converge timed out after ${options.timeoutMs}ms; in-flight subagents aborted`)
  if (earlyStopped) notes.push(`early stop after ${okTotal} succeeded (minCompleted=${options.minCompleted}); remaining subagents aborted`)
  if (budgetExceeded) notes.push(`soft budget exceeded (~${costTokens} tokens); remaining subagents aborted`)
  if (downgraded) notes.push('warning: toolFilter deny downgraded for some children (maxDepth still enforced)')

  const result: DelegateResult = {
    runId: options.runId,
    mode: options.orchestrateMode ?? 'parallel',
    status: 'settled',
    children,
    okCount: okTotal,
    failedCount: failedTotal,
    timedOut,
    earlyStopped,
    budgetExceeded,
    costTokens,
    summary,
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
  }
  // 收敛结果写回：stop 工具已 abort 且非超时且非预算超限 → 保留 stopped（避免覆盖）；否则 settled
  // （预算超限是自然终止，归 settled；超时归 settled 但 timedOut=true 标记）
  const finalStatus = controller.signal.aborted && !timedOut && !budgetExceeded ? 'stopped' : 'settled'
  registry.update(options.runId, { status: finalStatus, timedOut, children })
  return result
}

/**
 * 后台化编排引擎（run_in_background=true）：启动全部子会话后立即返回，不等待收敛。
 *
 * 复用官方 one-shot `ctx.subagents.start()`（非 continuable）：`start()` 返回的
 * `SubagentRun` 句柄持有 `result` promise 与 `dispose()`，子会话在后台继续跑；句柄
 * 存入 registry，`orchestrate_converge` 稍后 `Promise.allSettled` 等待全部 result 再收敛。
 *
 * 生命周期：
 * - delegate 阶段：并发启动（信号量限流），每个子会话结算时渐进写回 run.children
 *   （status 的“完成比例”数据源），并累加 costTokens；全部启动后句柄登记进 registry。
 * - 完成 watcher：全部 result 结算后 dispose 句柄、标记 settled（不被 stop 覆盖）。
 * - converge：等待 result（阻塞）→ dispose → 读 run.children 构建汇总 → 标记 settled。
 * - stop：abort controller（子会话 stopReason=aborted）→ 标记 stopped，watcher 负责 dispose。
 * - 超时：到期 abort controller 并置 timedOut（安全兜底）。
 *
 * 限制：后台 run 不应用 mode=any 早收与 retryFailed（二者语义依赖同步等待）；
 * converge.mode/minCompleted/retryFailed 在后台模式下忽略。
 */
export async function runDelegationBackground(
  ctx: { subagents: { start(name: string, request: SubagentStartRequest): Promise<SubagentRun> } },
  registry: OrchestrateRegistry,
  parent: Agent,
  options: RunOptions,
  log?: { warn(message: string): void },
): Promise<DelegateBackgroundResult> {
  const controller = new AbortController()
  const children: DelegationChildStatus[] = []
  const handles: BackgroundChild[] = []
  const semaphore = new Semaphore(options.concurrency)
  const createdAt = Date.now()
  let downgraded = false

  const run: DelegationRun = {
    runId: options.runId,
    mode: (options.orchestrateMode ?? 'parallel') as OrchestrateMode,
    status: 'running' as const,
    createdAt,
    timedOut: false,
    children,
    background: true,
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    tasks: options.tasks,
  }
  registry.create(run, controller)

  // 超时兜底：到期 abort 在途子会话，并置 timedOut（converge 会读到）
  const timeout = setTimeout(() => {
    run.timedOut = true
    controller.abort()
  }, options.timeoutMs)
  registry.attachTimeout(options.runId, timeout)

  // 父级取消：用户/模型取消回合 → 中止在途子会话（后台 run 生命周期仍受父会话约束）
  const parentAbort = (): void => { controller.abort() }
  if (options.parentSignal) {
    if (options.parentSignal.aborted) controller.abort()
    else options.parentSignal.addEventListener('abort', parentAbort, { once: true })
  }

  const spawnOne = async (idx: number, taskText: string, label: string): Promise<void> => {
    await semaphore.acquire()
    let runHandle: SubagentRun | undefined
    try {
      const persona = resolvePersona(options.role)
      const request: SubagentStartRequest = {
        label,
        prompt: buildTaskPrompt(taskText, options.role),
        parent,
        signal: controller.signal,
        outputSchema: persona.outputSchema,
        toolFilter: { deny: [...options.denyTools] },
        maxDepth: options.maxDepth,
        ...(options.model ? { agentOptions: { model: options.model } } : {}),
      }
      try {
        runHandle = await ctx.subagents.start(options.provider, request)
      } catch (error) {
        if (error instanceof Error && error.message.includes('tools.restrict() names unknown global tool')) {
          downgraded = true
          log?.warn(`[dsh-orchestrate] toolFilter deny downgraded for child ${label}: ${error.message}`)
          const { toolFilter: _dropped, ...withoutFilter } = request
          runHandle = await ctx.subagents.start(options.provider, withoutFilter)
        } else {
          throw error
        }
      }
      // 句柄登记（不 await result）：子会话继续后台跑；捕获为非 undefined 局部供闭包使用
      const handle: SubagentRun = runHandle
      handles.push({ idx, label, handle })
      // 结算时渐进写回：status 完成比例 + 成本累加 + 软预算检查
      void handle.result.then(
        (result) => {
          children.push(childFromResult(result, idx, label, String(handle.id)))
          run.costTokens = (run.costTokens ?? 0) + estimateTokens(result)
          if (options.budgetTokens !== undefined && (run.costTokens ?? 0) >= options.budgetTokens) {
            run.budgetExceeded = true
            controller.abort()
          }
        },
        (error: unknown) => {
          const reason = controller.signal.aborted ? 'aborted' : 'error'
          children.push({
            state: 'failed',
            idx,
            label,
            stopReason: reason,
            outputText: error instanceof Error ? error.message : String(error),
          })
        },
      )
    } catch (error) {
      // start() 在发布前拒绝：无句柄，记为 failed（aborted 或 error）
      const reason = controller.signal.aborted ? 'aborted' : 'error'
      children.push({
        state: 'failed',
        idx,
        label,
        stopReason: reason,
        outputText: error instanceof Error ? error.message : String(error),
      })
    } finally {
      semaphore.release()
    }
  }

  // 并发启动（信号量限流）：只等发布，不等结算
  const started = options.tasks.map((task, idx) => spawnOne(idx, task ?? '', childLabel(options.runId, idx)))
  await Promise.allSettled(started)
  // 全部句柄登记进 registry（供 converge 等待/释放）
  registry.attachBackgroundChildren(options.runId, handles)

  // 完成 watcher：全部 result 结算后释放句柄 + 标记终态
  // （父取消 abort 且非超时/非预算超限 → stopped；否则 settled，不被 stop 覆盖）
  void (async () => {
    await Promise.allSettled(handles.map(c => c.handle.result))
    if (options.parentSignal) options.parentSignal.removeEventListener('abort', parentAbort)
    await Promise.all(handles.map(c => c.handle.dispose().catch(() => undefined)))
    registry.clearBackgroundChildren(options.runId)
    const current = registry.get(options.runId)
    if (current && current.status === 'running') {
      const finalStatus = controller.signal.aborted && !run.timedOut && !run.budgetExceeded ? 'stopped' : 'settled'
      registry.update(options.runId, { status: finalStatus, timedOut: run.timedOut, children })
    }
  })().catch(() => undefined)

  return {
    runId: options.runId,
    mode: options.orchestrateMode ?? 'parallel',
    status: 'running',
    background: true,
    taskCount: options.tasks.length,
    note: downgraded
      ? '已后台启动编排；warning: toolFilter deny downgraded for some children (maxDepth still enforced)'
      : `已后台启动 ${options.tasks.length} 个子会话；稍后用 orchestrate_converge(runId) 收敛结果`,
  }
}

/** 插件包内 delegations/ 目录（src/ 或 lib/ 的同级）。 */
function defaultTemplatesDir(): string {
  return fileURLToPath(new URL('../delegations/', import.meta.url))
}

/** delegate 工具定义。 */
export function createDelegateTool(deps: {
  ctx: { subagents: { start(name: string, request: SubagentStartRequest): Promise<SubagentRun> } }
  registry: OrchestrateRegistry
  /** in-process spawn provider 名（部署默认 'spawn'）。 */
  provider?: string
  denyTools?: readonly string[]
  /** 递归深度上限（默认 1）。 */
  maxDepth?: number
  /** 模板目录（默认包内 delegations/）。 */
  templatesDir?: string
  /** 降级警告日志。 */
  logger?: { warn(message: string): void }
}) {
  const provider = deps.provider ?? 'spawn'
  const denyTools = deps.denyTools ?? ORCHESTRATE_TOOL_NAMES
  const maxDepth = deps.maxDepth ?? DEFAULT_MAX_DEPTH
  return defineTool({
    name: 'orchestrate_delegate',
    description:
      '并行拆分编排：把多个互相独立的子任务分给多个子 Agent 并行执行，等待结果并结构化汇总。' +
      '适合"可拆成 ≥2 个独立子任务"的任务（多文档调研、多方向对比、多模块分析）。' +
      '前台阻塞：本工具返回时即已收敛完毕。' +
      '传 tasks（任务书数组，推荐；请先自行将父任务拆成独立子任务）或 task（单任务，不自动拆分）。' +
      '并发默认 4；超时默认 10 分钟；可配 converge.mode=any（前 N 个成功即提前收敛）与 retryFailed。' +
      'run_in_background=true 时后台启动子会话后立即返回 runId，稍后用 orchestrate_converge 收敛结果。',
    parameters: {
      tasks: {
        type: 'array',
        items: { type: 'string' },
        description: '任务书数组，每个元素是一个独立子任务的自包含描述。与 task 至少给一个；二者同时给出时以 tasks 为准。',
      },
      task: {
        type: 'string',
        description: '单个任务描述（等价于 tasks: [task]，不自动拆分）。',
      },
      template: {
        type: 'string',
        description: '任务书模板 id（delegations/<id>.yml，如 code-review-multi / research-compare / competitor-analysis）。指定后由模板展开 tasks，与 tasks/task 互斥。',
      },
      templateArgs: {
        type: 'object',
        additionalProperties: true,
        description: '模板占位符参数：值为字符串的按公共上下文注入每条任务；值为字符串数组的（如 items/module）每个元素展开为一条独立任务。',
      },
      concurrency: {
        type: 'number',
        description: `并发在途子 Agent 上限（默认 ${DEFAULT_CONCURRENCY}）。`,
      },
      maxTokens: {
        type: 'number',
        description: '软预算（估算 token）：子 Agent 输出累计达到后中止余下子会话。',
      },
      role: {
        type: 'string',
        description: '子 Agent 角色：executor（默认，执行）+ 结构化汇报 | reviewer（对抗审查）| researcher（方向探索）| devil（刁难压力测试）。',
      },
      model: {
        type: 'string',
        description: 'per-run 模型 id（透传 agentOptions.model；缺省沿用父模型）。',
      },
      converge: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: {
            type: 'string',
            description: 'all（默认，等全部）| any（等前 minCompleted 个成功完成即提前收敛）',
          },
          minCompleted: {
            type: 'number',
            description: 'mode=any 时至少成功完成的子会话数（正整数，≤ tasks 数量）。',
          },
          timeoutMs: {
            type: 'number',
            description: `收敛超时 ms（默认 ${DEFAULT_TIMEOUT_MS}）。`,
          },
          retryFailed: {
            type: 'boolean',
            description: '失败子会话（非中止类）是否重试一次（默认 false）。',
          },
        },
        description: '收敛选项。',
      },
      run_in_background: {
        type: 'boolean',
        description: '后台化：true 时启动子会话后立即返回 { runId, status: running, background: true }，不等待收敛；稍后用 orchestrate_converge(runId) 收敛。默认 false（前台阻塞，行为不变）。',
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
          background: { type: 'boolean' },
          taskCount: { type: 'number' },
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
        if (value.background === true) {
          return [{
            type: 'text',
            text: `🧩 已后台启动编排（run ${value.runId}，${value.taskCount} 个子会话）\n` +
              `稍后用 orchestrate_converge(runId) 收敛结果${value.note ? `\nnote: ${value.note}` : ''}`,
          }]
        }
        const children = (value.children ?? []) as DelegateResult['children']
        const okCount = value.okCount ?? 0
        const failedCount = value.failedCount ?? 0
        const lines = [`🧩 编排完成（run ${value.runId}，${okCount}/${okCount + failedCount} 成功）`]
        if (value.timedOut) lines.push('⚠️ 收敛超时：在途子会话已中止')
        if (value.earlyStopped) lines.push('⏩ 提前收敛（已获得足够成功结果），其余子会话已中止')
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
    async execute(args: DelegateArgs, exec: ToolRunContext) {
      // 模板路径：template + templateArgs 展开为 tasks；与 tasks/task 互斥
      let tasks: string[] = []
      if (args.template !== undefined) {
        if (args.tasks || args.task) {
          throw new Error('orchestrate_delegate: template 与 tasks/task 互斥，只能给一种')
        }
        const template = await loadTemplate(deps.templatesDir ?? defaultTemplatesDir(), args.template)
        tasks = expandTemplateTasks(template, (args.templateArgs ?? {}) as TemplateArgs)
      } else {
        tasks = args.tasks && args.tasks.length > 0 ? args.tasks : (args.task ? [args.task] : [])
      }
      if (tasks.length === 0) {
        throw new Error('orchestrate_delegate: 需要 tasks（任务书数组）或 task（单任务）或 template（模板引用）')
      }
      if (tasks.length > MAX_TASKS) {
        throw new Error(`orchestrate_delegate: 任务数 ${tasks.length} 超过上限 ${MAX_TASKS}，请合并或分批`)
      }
      if (!exec.agent) {
        throw new Error('orchestrate_delegate: 需要在 Agent 会话内调用')
      }
      const converge = args.converge ?? {}
      const mode = converge.mode === 'any' ? 'any' : 'all'
      // P2-1/P3-6：后台模式忽略 mode=any/minCompleted/retryFailed 语义 → 跳过校验并在 note 提示
      if (args.run_in_background) {
        const runOptions: RunOptions = {
          tasks,
          runId: newRunId(),
          concurrency: Math.max(1, args.concurrency ?? DEFAULT_CONCURRENCY),
          timeoutMs: converge.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          retryFailed: false,
          mode: 'all',
          minCompleted: 1,
          provider,
          denyTools,
          maxDepth,
          ...(args.maxTokens !== undefined ? { budgetTokens: args.maxTokens } : {}),
          ...(args.role !== undefined ? { role: args.role } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
          parentSignal: exec.signal,
        }
        const bg = await runDelegationBackground(
          { subagents: deps.ctx.subagents },
          deps.registry,
          exec.agent,
          runOptions,
          deps.logger,
        )
        if (mode === 'any' || converge.retryFailed) {
          const ignored: string[] = []
          if (mode === 'any') ignored.push('converge.mode=any')
          if (converge.retryFailed) ignored.push('retryFailed')
          bg.note = [bg.note, `后台模式忽略：${ignored.join('、')}（语义不适用）`].filter(Boolean).join('; ')
        }
        return bg
      }
      const minCompleted = Math.min(converge.minCompleted ?? 1, tasks.length)
      if (!Number.isSafeInteger(minCompleted) || minCompleted < 1) {
        throw new Error('orchestrate_delegate: minCompleted 必须是正整数')
      }
      const runOptions: RunOptions = {
        tasks,
        runId: newRunId(),
        concurrency: Math.max(1, args.concurrency ?? DEFAULT_CONCURRENCY),
        timeoutMs: converge.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        retryFailed: converge.retryFailed ?? false,
        mode,
        minCompleted,
        provider,
        denyTools,
        maxDepth,
        ...(args.maxTokens !== undefined ? { budgetTokens: args.maxTokens } : {}),
        ...(args.role !== undefined ? { role: args.role } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        parentSignal: exec.signal,
      }
      const result = await runDelegation(
        { subagents: deps.ctx.subagents },
        deps.registry,
        exec.agent,
        runOptions,
        deps.logger,
      )
      return result
    },
  })
}
