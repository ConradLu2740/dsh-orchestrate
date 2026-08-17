/**
 * dsh-orchestrate —— 多 Agent 协作编排插件（M1）。
 *
 * 让 dsh 主 Agent 在合适时候主动、积极地调用子 Agent：orchestrate_delegate（并行拆分）、
 * orchestrate_status（状态查询）、orchestrate_stop（中止）。附 orchestration:policy
 * 决策注入（判断"何时该派、何时不该派"）。
 *
 * M1 决策：前台阻塞 + 内聚收敛；子 Agent 默认 deny orchestrate_*（方案 A 防递归，
 * Spike B 已验证）；决策注入方案 C（2026-08-16 落地）：orchestration:policy 段按
 * delegationDepth 过滤，仅根 Agent 可见（见 policy.ts）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { createDelegateTool, ORCHESTRATE_TOOL_NAMES } from './delegate.ts'
import { createReviewTool } from './review.ts'
import { createExploreTool } from './explore.ts'
import { createStatusTool } from './status.ts'
import { createStopTool } from './stop.ts'
import { createConvergeTool } from './converge.ts'
import { OrchestrateRegistry } from './registry.ts'
import { ORCHESTRATION_POLICY_SECTION } from './policy.ts'

export { ORCHESTRATION_POLICY_SECTION, ORCHESTRATE_TOOL_NAMES }

export const name = 'dsh-orchestrate'

/** 依赖注入声明：需要 tools（注册工具）、subagents（编排子会话）。 */
export const inject = ['tools', 'subagents']

export interface OrchestrateConfig {
  /** in-process spawn provider 名（默认 'spawn'）。 */
  provider?: string
  /** 是否注入 orchestration:policy 决策段（默认 true；false = 只被动响应）。 */
  auto?: boolean
  /** 子 Agent 需隐藏的编排工具名（默认 ORCHESTRATE_TOOL_NAMES）。 */
  denyTools?: readonly string[]
  /** 任务书模板目录（默认包内 delegations/；可用于挂载外部模板库）。 */
  templatesDir?: string
  /** 子 Agent 递归深度上限（默认 1）。 */
  maxDepth?: number
  /** registry 保留编排记录上限（默认 100；测试可调低）。 */
  registryCapacity?: number
}

export function apply(ctx: Context, config: OrchestrateConfig = {}): void {
  const registry = new OrchestrateRegistry(config.registryCapacity ?? 100)
  const auto = config.auto ?? true

  ctx.tools.register(createDelegateTool({
    ctx,
    registry,
    ...(config.provider !== undefined ? { provider: config.provider } : {}),
    ...(config.denyTools !== undefined ? { denyTools: config.denyTools } : {}),
    ...(config.templatesDir !== undefined ? { templatesDir: config.templatesDir } : {}),
    ...(config.maxDepth !== undefined ? { maxDepth: config.maxDepth } : {}),
    logger: ctx.logger,
  }))
  ctx.tools.register(createReviewTool({
    ctx,
    registry,
    ...(config.provider !== undefined ? { provider: config.provider } : {}),
    ...(config.denyTools !== undefined ? { denyTools: config.denyTools } : {}),
    ...(config.maxDepth !== undefined ? { maxDepth: config.maxDepth } : {}),
    logger: ctx.logger,
  }))
  ctx.tools.register(createExploreTool({
    ctx,
    registry,
    ...(config.provider !== undefined ? { provider: config.provider } : {}),
    ...(config.denyTools !== undefined ? { denyTools: config.denyTools } : {}),
    ...(config.maxDepth !== undefined ? { maxDepth: config.maxDepth } : {}),
    logger: ctx.logger,
  }))
  ctx.tools.register(createStatusTool({ registry }))
  ctx.tools.register(createStopTool({ registry }))
  ctx.tools.register(createConvergeTool({ registry }))

  if (auto) {
    // 可选依赖：无 systemPrompt 服务时跳过注入（Cordis ctx.get 模式，见官方 tool-subagent）
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt) systemPrompt.section(ORCHESTRATION_POLICY_SECTION)
  }

  ctx.logger.info(
    `[dsh-orchestrate] loaded: delegate/review/explore/status/stop/converge${auto ? ' + orchestration:policy' : ' (auto off)'}`,
  )
}
