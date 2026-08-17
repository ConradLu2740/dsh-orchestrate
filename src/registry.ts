/**
 * 编排 registry：进程内跟踪编排任务（DelegationRun）状态。
 *
 * M1 前台阻塞模式下，delegate 是唯一写入方（收敛后 settle）；status/stop 工具
 * 读取/中止。M2 后台化后引入 subagent/* 事件监听作为主状态源。
 * 跨重启重建：MVP 以进程内 Map 为主；M2 用 label 约定（dlg:<runId>:<idx>）+ listChildren
 * 恢复（见 05-M0取证报告.md 契约 8）。
 */
import { randomUUID } from 'node:crypto'
import type { SubagentRun } from '@deepseek-ai/dsh-subagent'
import type { DelegationRun, RunId } from './types.ts'

/** label 约定的分隔符前缀。 */
export const RUN_LABEL_PREFIX = 'dlg:'

export function newRunId(): RunId {
  return `run-${randomUUID().slice(0, 8)}`
}

/** 按编排任务构造子会话 label：dlg:<runId>:<idx>（跨重启重建分组用）。 */
export function childLabel(runId: RunId, idx: number): string {
  return `${RUN_LABEL_PREFIX}${runId}:${idx}`
}

/** 从 label 解析编排 runId（无前缀返回 undefined）。 */
export function runIdFromLabel(label: string | undefined): RunId | undefined {
  if (!label?.startsWith(RUN_LABEL_PREFIX)) return undefined
  return label.slice(RUN_LABEL_PREFIX.length).split(':')[0]
}

/** 从 label 解析子任务 idx。 */
export function idxFromLabel(label: string | undefined): number | undefined {
  if (!label?.startsWith(RUN_LABEL_PREFIX)) return undefined
  const idx = Number(label.split(':').pop())
  return Number.isFinite(idx) ? idx : undefined
}

/** 后台 run 的一个已启动子会话句柄（供 converge 等待/释放）。 */
export interface BackgroundChild {
  idx: number
  label: string
  handle: SubagentRun
}

export class OrchestrateRegistry {
  private readonly runs = new Map<RunId, DelegationRun>()
  /** runId → 该编排的 AbortController（stop/超时中止用）。 */
  private readonly controllers = new Map<RunId, AbortController>()
  /** runId → 后台 run 的子会话句柄（converge 等待/释放用）。 */
  private readonly backgroundChildren = new Map<RunId, BackgroundChild[]>()
  /** runId → 后台 run 的超时定时器（settle/stop 时清理）。 */
  private readonly timers = new Map<RunId, ReturnType<typeof setTimeout>>()
  /** 保留的编排记录上限（防长会话无限增长）。 */
  private capacity = 100

  constructor(capacity = 100) {
    this.capacity = capacity
  }

  /** 登记一个新的进行中编排任务。 */
  create(run: DelegationRun, controller: AbortController): void {
    this.runs.set(run.runId, run)
    this.controllers.set(run.runId, controller)
    // 容量淘汰：超出时移除最旧的 settled/stopped 记录（保留 running）
    if (this.runs.size > this.capacity) {
      const oldestSettled = [...this.runs.entries()]
        .filter(([, r]) => r.status !== 'running')
        .sort((a, b) => a[1].createdAt - b[1].createdAt)
      for (const [runId] of oldestSettled) {
        if (this.runs.size <= this.capacity) break
        this.runs.delete(runId)
        this.controllers.delete(runId)
        this.backgroundChildren.delete(runId)
        const timer = this.timers.get(runId)
        if (timer !== undefined) { clearTimeout(timer); this.timers.delete(runId) }
      }
      // 兜底（P2-2）：仍超容量且全是 running（如大量后台 run）→ abort 最旧 running 并清理
      if (this.runs.size > this.capacity) {
        const oldestRunning = [...this.runs.entries()]
          .filter(([, r]) => r.status === 'running')
          .sort((a, b) => a[1].createdAt - b[1].createdAt)
        for (const [runId] of oldestRunning) {
          if (this.runs.size <= this.capacity) break
          this.controllers.get(runId)?.abort()
          this.runs.delete(runId)
          this.controllers.delete(runId)
          this.backgroundChildren.delete(runId)
          const timer = this.timers.get(runId)
          if (timer !== undefined) { clearTimeout(timer); this.timers.delete(runId) }
        }
      }
    }
  }

  /** 更新一个编排任务（收敛结果写入）。settled 后释放 controller。 */
  update(runId: RunId, patch: Partial<DelegationRun>): void {
    const run = this.runs.get(runId)
    if (!run) return
    Object.assign(run, patch)
    if (patch.status === 'settled' || patch.status === 'stopped') {
      this.controllers.delete(runId)
      const timer = this.timers.get(runId)
      if (timer !== undefined) { clearTimeout(timer); this.timers.delete(runId) }
    }
  }

  get(runId: RunId): DelegationRun | undefined {
    return this.runs.get(runId)
  }

  list(): DelegationRun[] {
    return [...this.runs.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  /** 中止一个编排任务的全部在途子会话（stop 工具）。 */
  abort(runId: RunId): boolean {
    const controller = this.controllers.get(runId)
    if (!controller) return false
    controller.abort()
    return true
  }

  /** 中止所有 running 的编排任务。 */
  abortAll(): number {
    let count = 0
    for (const [runId, controller] of this.controllers) {
      if (this.runs.get(runId)?.status === 'running') {
        controller.abort()
        count++
      }
    }
    return count
  }

  /** 登记后台 run 的超时定时器（settle/stop 时清理）。 */
  attachTimeout(runId: RunId, timer: ReturnType<typeof setTimeout>): void {
    this.timers.set(runId, timer)
  }

  /** 登记后台 run 的子会话句柄（converge 等待/释放用）。 */
  attachBackgroundChildren(runId: RunId, children: BackgroundChild[]): void {
    this.backgroundChildren.set(runId, children)
  }

  getBackgroundChildren(runId: RunId): BackgroundChild[] | undefined {
    return this.backgroundChildren.get(runId)
  }

  clearBackgroundChildren(runId: RunId): void {
    this.backgroundChildren.delete(runId)
  }

  dispose(): void {
    this.runs.clear()
    this.controllers.clear()
    this.backgroundChildren.clear()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}
