/**
 * orchestrate_stop —— 中止编排任务（M1 前台模式下用于中止超时/卡住的运行中 run；
 * M2 后台化后成为主要控制工具）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { OrchestrateRegistry } from './registry.ts'

export function createStopTool(deps: { registry: OrchestrateRegistry }) {
  return defineTool({
    name: 'orchestrate_stop',
    description:
      '中止编排任务：停止指定 runId 的全部在途子会话（或全部 running 的编排）。' +
      '子会话以 aborted 状态收尾；已完成的子会话结果保留在 registry。',
    parameters: {
      runId: {
        type: 'string',
        description: '要中止的编排任务 runId；不传则中止全部 running 的编排任务。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          stopped: { type: 'array', items: { type: 'string' } },
          note: { type: 'string' },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.note ?? `已中止：${(value.stopped ?? []).join(', ') || '(无)'}` }]
      },
    },
    async execute(args: { runId?: string }) {
      if (args.runId) {
        const run = deps.registry.get(args.runId)
        if (!run) return { stopped: [], note: `run ${args.runId} 不存在` }
        // P3-2：后台 run 已全部结算但 watcher 尚未标记时，不应误标 stopped
        // （getBackgroundChildren 为空说明没有在途子会话句柄 → 已完成/已收敛，跳过标 stopped）
        const hasInFlight = (deps.registry.getBackgroundChildren(args.runId) ?? []).length > 0
        const ok = deps.registry.abort(args.runId)
        if (run.status === 'running' && hasInFlight) deps.registry.update(args.runId, { status: 'stopped' })
        return { stopped: ok ? [args.runId] : [], note: ok ? `已请求中止 ${args.runId}` : `run ${args.runId} 已结束（无需中止）` }
      }
      const stopped = deps.registry.abortAll()
      for (const run of deps.registry.list().filter(r => r.status === 'running')) {
        deps.registry.update(run.runId, { status: 'stopped' })
      }
      return { stopped: [], note: `已请求中止 ${stopped} 个进行中的编排任务` }
    },
  })
}
