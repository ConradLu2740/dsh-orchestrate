/**
 * orchestrate_status —— 查询编排任务状态（M1 提供 registry 快照；M2 后台化后扩展）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { OrchestrateRegistry } from './registry.ts'

export function createStatusTool(deps: { registry: OrchestrateRegistry }) {
  return defineTool({
    name: 'orchestrate_status',
    description:
      '列出编排任务（orchestrate_delegate 产生的 run）及其子会话状态。' +
      'M1 前台模式下主要用于查看已完成的编排历史；M2 后台化后用于查询进行中的编排。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runs: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                runId: { type: 'string' },
                mode: { type: 'string' },
                status: { type: 'string' },
                background: { type: 'boolean' },
                createdAt: { type: 'number' },
                timedOut: { type: 'boolean' },
                taskCount: { type: 'number' },
                doneCount: { type: 'number' },
                okCount: { type: 'number' },
                failedCount: { type: 'number' },
              },
            },
          },
        },
      },
      render(_args, value) {
        const runs = (value.runs ?? []) as Array<{
          runId: string
          status: string
          mode: string
          background?: boolean
          okCount?: number
          failedCount?: number
          timedOut?: boolean
          taskCount?: number
          doneCount?: number
        }>
        if (runs.length === 0) return [{ type: 'text', text: '（无编排任务记录）' }]
        const lines = runs.map((run) => {
          const ok = run.okCount ?? 0
          const fail = run.failedCount ?? 0
          const bg = run.background === true ? ' [background]' : ''
          const ratio = run.doneCount !== undefined && run.taskCount !== undefined
            ? ` ${run.doneCount}/${run.taskCount} done`
            : ''
          return `- ${run.runId} [${run.status}]${bg} mode=${run.mode} ${ok}✓/${fail}✗${ratio}${run.timedOut ? ' (timedOut)' : ''}`
        })
        return [{ type: 'text', text: `编排任务：\n${lines.join('\n')}` }]
      },
    },
    async execute() {
      const runs = deps.registry.list().map((run) => {
        // 按 idx 去重统计任务级结果（与 delegate 口径一致）
        const okIdx = new Set(run.children.filter(c => c.state === 'ok').map(c => c.idx))
        // 已结算（有终态记录）的子任务数：后台 run 的完成比例数据源
        const doneIdx = new Set(run.children.map(c => c.idx))
        return {
          runId: run.runId,
          mode: run.mode,
          status: run.status,
          ...(run.background === true ? { background: true } : {}),
          createdAt: run.createdAt,
          timedOut: run.timedOut,
          taskCount: run.tasks.length,
          doneCount: doneIdx.size,
          okCount: okIdx.size,
          failedCount: run.tasks.length - okIdx.size,
        }
      })
      return { runs }
    },
  })
}
