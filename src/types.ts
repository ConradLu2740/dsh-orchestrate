/**
 * dsh-orchestrate 共享类型。
 *
 * 编排任务（Delegation）是插件的核心抽象：一次多 Agent 协作的完整单元，
 * 由 runId + 模式 + 子 Agent 集合 + 状态 + 汇总组成，是用户/UI 可跟踪的可见实体。
 */
import type { SubagentStopReason } from '@deepseek-ai/dsh-subagent'
import type { JsonValue } from '@deepseek-ai/dsh-tools'

/** 编排任务运行 id（插件本地 mint，跨重启重建依赖 label 约定）。 */
export type RunId = string

/** 编排模式（M1 parallel；M2 增加 adversarial / diverse）。 */
export type OrchestrateMode = 'parallel' | 'adversarial' | 'diverse'

/** 子 Agent 角色（persona 库见 persona.ts）。 */
export type OrchestrateRole = 'executor' | 'reviewer' | 'researcher' | 'devil'

/** 一个子会话的终态。 */
export type DelegationChildStatus =
  | {
    state: 'ok'
    idx: number
    label: string
    childId: string
    stopReason: 'completed'
    /** 子 Agent 经 official structured_output 返回的结构化结果。 */
    structured?: JsonValue
    outputText: string
  }
  | {
    state: 'failed'
    idx: number
    label: string
    childId?: string
    stopReason: SubagentStopReason
    outputText: string
  }

/** 一个编排任务的完整状态（registry 跟踪）。 */
export interface DelegationRun {
  runId: RunId
  mode: OrchestrateMode
  status: 'running' | 'settled' | 'stopped'
  /** 发起时间（ms epoch）。 */
  createdAt: number
  /** 收敛是否超时。 */
  timedOut: boolean
  children: DelegationChildStatus[]
  /** 每编排任务的 token 预算上限。 */
  maxTokens?: number
  /** 子 Agent 角色。 */
  role?: OrchestrateRole
  /** per-run 模型（透传 agentOptions.model）。 */
  model?: string
  /** 用户提供的任务书数组（原始）。 */
  tasks: string[]
  /** 后台 run 标志（run_in_background=true）。 */
  background?: boolean
  /** 后台 run 渐进累加的 token 估算（子会话结算时更新）。 */
  costTokens?: number
  /** 后台 run 软预算超限标志。 */
  budgetExceeded?: boolean
}

/** delegate 的收敛选项。 */
export interface ConvergeOptions {
  /** 等全部（默认）还是等前 N 个完成即返回。 */
  mode?: 'all' | 'any'
  /** mode=any 时最少完成的子会话数。 */
  minCompleted?: number
  /** 收敛超时 ms（默认 600000 = 10 分钟）。 */
  timeoutMs?: number
  /** 失败子会话是否重试一次。 */
  retryFailed?: boolean
}

/** delegate 的调用参数（模型可见）。 */
export interface DelegateArgs {
  /** 任务书数组（确定性路径）与 task（父任务自拆路径）互斥可选，至少其一；template 优先互斥。 */
  tasks?: string[]
  task?: string
  /** 任务书模板 id（delegations/<id>.yml），与 tasks/task 互斥。 */
  template?: string
  /** 模板占位符参数（值：string | string[]；数组值每个元素展开为一条任务）。 */
  templateArgs?: Record<string, string | string[]>
  /** 并发信号量上限（默认 4）。 */
  concurrency?: number
  /** 每编排任务 token 预算上限。 */
  maxTokens?: number
  /** 子 Agent 角色（默认 executor）。 */
  role?: OrchestrateRole
  /** per-run 模型（透传 agentOptions.model；缺省沿用父模型）。 */
  model?: string
  /** 收敛选项。 */
  converge?: ConvergeOptions
  /** 后台化：true 时启动子会话后立即返回（不等待收敛），稍后用 orchestrate_converge 收敛。 */
  run_in_background?: boolean
}

/** delegate 的返回值。 */
/** review 的调用参数（模型可见）。 */
export interface ReviewArgs {
  /** 被审查对象描述（方案/代码/文档/设计，父 Agent 自包含提供）。 */
  target: string
  /** 审查方面（可选）：每个方面一个审查者；缺省则每个审查者自由审查。 */
  aspects?: string[]
  /** 审查者数量（1-5，默认 2；与 aspects 同时给出时以审查者数取较大值）。 */
  reviewers?: number
  /** per-run 模型。 */
  model?: string
  /** 软预算（估算 token）：审查者输出累计达到后中止余下审查者。 */
  maxTokens?: number
  /** 收敛超时 ms（默认 600000）。 */
  timeoutMs?: number
}

/** review 的返回值。 */
export interface ReviewResult {
  runId: RunId
  mode: 'adversarial'
  status: 'settled' | 'stopped'
  children: DelegationChildStatus[]
  /** 是否超时（在途审查者已中止）。 */
  timedOut: boolean
  /** 每审查者结构化意见（机械汇总，不去重；父 Agent 逐条评估）。 */
  reviews: Array<{
    idx: number
    label: string
    structured: JsonValue
    outputText: string
  }>
  /** 成本估算。 */
  costTokens?: number
  note?: string
}

/** explore 的调用参数（模型可见）。 */
export interface ExploreArgs {
  /** 探索主题。 */
  topic: string
  /** 明确探索方向（与 directionsCount 互斥；缺省由数量生成占位方向）。 */
  directions?: string[]
  /** 方向数量（1-6，默认 3；仅 directions 缺省时生效）。 */
  directionsCount?: number
  /** per-run 模型。 */
  model?: string
  /** 软预算（估算 token）：调研者输出累计达到后中止余下调研者。 */
  maxTokens?: number
  /** 收敛超时 ms（默认 600000）。 */
  timeoutMs?: number
}

/** explore 的返回值。 */
export interface ExploreResult {
  runId: RunId
  mode: 'diverse'
  status: 'settled' | 'stopped'
  children: DelegationChildStatus[]
  /** 是否超时。 */
  timedOut: boolean
  /** 每方向探索报告（机械汇总）。 */
  directions: Array<{
    idx: number
    label: string
    structured: JsonValue
    outputText: string
  }>
  /** 成本估算。 */
  costTokens?: number
  note?: string
}

/** delegate 的返回值。 */
export interface DelegateResult {
  runId: RunId
  mode: OrchestrateMode
  status: 'settled' | 'stopped'
  children: DelegationChildStatus[]
  okCount: number
  failedCount: number
  timedOut: boolean
  /** any 早收（minCompleted 达成即提前收敛）时为 true。 */
  earlyStopped?: boolean
  /** 软预算超限（中止余下子会话）时为 true。 */
  budgetExceeded?: boolean
  /** 结构化汇总（只含 ok 子会话的 structured，标注来源 idx）。 */
  summary: Array<{ idx: number; label: string; result: JsonValue }>
  /** 成本估算（按子 Agent 输出长度近似；官方未直接暴露 token 计数）。 */
  costTokens?: number
  note?: string
}

/** delegate 后台启动（run_in_background=true）的立即返回：只登记，不收敛。 */
export interface DelegateBackgroundResult {
  runId: RunId
  mode: OrchestrateMode
  status: 'running'
  background: true
  /** 已启动的子会话数（= tasks.length）。 */
  taskCount: number
  note?: string
}

/** converge 的调用参数（模型可见）。 */
export interface ConvergeArgs {
  /** 要收敛的后台编排 runId（orchestrate_delegate run_in_background 返回的 runId）。 */
  runId: string
}
