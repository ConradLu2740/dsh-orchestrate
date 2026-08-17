/**
 * orchestration:policy —— 决策注入文本。
 *
 * 把 Proma agent-collaboration 的判断树翻译成 dsh 模型可执行规则：
 * 先判断"该不该派"，再决定"用哪种能力"，避免为派而派或永远不派。
 *
 * 方案 C（2026-08-16 落地）：本 section 的 text 为函数，按 agent 的 delegationDepth
 * 过滤——根 Agent（depth 0）与无 agent 上下文（诊断/冷读组装）可见完整策略；
 * 子 Agent（depth ≥1）返回空串，被 renderPrompt 丢弃，prompt 里彻底无此段。
 * 依据官方机制（取证见 05-M0取证报告 §4.5）：AssembleContext 实际带 agent 字段
 * （@deepseek-ai/dsh-agent 的 module augmentation），delegationDepthOf() 官方导出。
 * 子 Agent 仍保留 toolFilter deny orchestrate_* + maxDepth=1 防递归。
 */
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import type { AssembleContext, PromptSection } from '@deepseek-ai/dsh-system-prompt'
// 激活 AssembleContext.agent 的 module augmentation（@deepseek-ai/dsh-agent）
import type {} from '@deepseek-ai/dsh-agent'

/** 完整策略文本（根 Agent 可见）。 */
export const ORCHESTRATION_POLICY_TEXT = `## 协作编排策略（orchestration:policy）

你有权在合适时候主动调用 orchestrate_* 工具组织子 Agent 队伍。先识别任务结构，再决定是否编排：

1. 先列出交付物、证据链和需要独立判断的视角：
   - 如果只有一个短答案、单文件小改、单一事实或单步操作 → 直接做，不要派 Agent。
   - 如果步骤强顺序依赖、必须逐阶段确认 → 用计划/串行推进，不要拆并行子 Agent。
2. 如果任务过程包含至少两个互不依赖的实质工作单元，就主动编排：
   - 多个独立交付物、证据来源或模块 → orchestrate_delegate；
   - 需要独立反驳正确性、安全性、迁移风险或边界 → orchestrate_review；
   - 存在两个以上非显然方案，需要分别比较证据、利弊和适用条件 → orchestrate_explore。
3. “最后只需要一个答案”不代表过程只能由一个 Agent 完成；判断过程是否有独立工作流或独立反驳需求。
4. 不要依赖用户是否说出“子 Agent”：从任务结构推断是否需要并行或独立视角；但只有存在两个实质单元时才触发，避免为派而派。
5. 约束：
   - 默认 2-8 个孩子；编排前估计成本，超过用户预算时先说明。
   - 对抗/探索模式默认只读：审查者与调研者只能读，不能改用户文件。
   - 子会话卡住/重复/方向错 → orchestrate_stop，不要让它空耗。`

/**
 * 决策段（方案 C）：仅根 Agent 可见。
 * text 函数在每次 assemble 时求值；子 Agent（depth≥1）返回空串被丢弃。
 */
export const ORCHESTRATION_POLICY_SECTION: PromptSection = {
  name: 'orchestration:policy',
  order: 60,
  text: (context: AssembleContext): string => {
    const agent = context.agent
    // 无 agent 上下文（诊断/测试/宿主冷读）：保持旧行为显示完整策略（仅诊断用途，真实组装必然带 agent）
    if (agent === undefined || delegationDepthOf(agent) === 0) return ORCHESTRATION_POLICY_TEXT
    // 子 Agent：空串 → renderPrompt 过滤丢弃。注意：delegationDepthOf 对非法
    // options.subagentDepth 会抛 TypeError（官方 resolveChildDepth 保证合法，实际不可达）
    return ''
  },
}
