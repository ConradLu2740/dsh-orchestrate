/**
 * persona 库（M2）：编排子 Agent 的角色预设。
 *
 * 每个角色 = 提示前缀（注入子 Agent prompt，定义角色视角与纪律）+ 结构化输出 schema
 * （官方 structured_output 机制强制返回）。不依赖部署的 `deployment:persona` section：
 * 通过 prompt 注入实现（可测试、零部署依赖）；若部署配置了同名 persona 段，可另行
 * 透传官方 `persona` 字段（见 delegate 的 persona 透传参数）。
 */
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { OrchestrateRole } from './types.ts'

export interface Persona {
  /** 角色 id。 */
  id: OrchestrateRole
  /** 面向模型的角色描述（工具 description 用）。 */
  label: string
  /** 注入子 Agent prompt 的角色视角与纪律。 */
  systemHint: string
  /** 该角色的结构化输出 schema。 */
  outputSchema: ObjectJsonSchema
}

/** parallel/executor：完成子任务并结构化汇报（M1 默认）。 */
export const EXECUTOR_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: '该子任务的结论摘要' },
    findings: {
      type: 'array',
      items: { type: 'string' },
      description: '支撑结论的关键发现列表',
    },
    open_questions: {
      type: 'array',
      items: { type: 'string' },
      description: '未决问题（可为空）',
    },
  },
  required: ['summary'],
  additionalProperties: false,
}

/** adversarial/reviewer：对抗审查报告。 */
export const REVIEWER_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', description: '总体判断（如：可发布 / 需修复 / 高风险）' },
    risks: {
      type: 'array',
      items: { type: 'string' },
      description: '风险与缺陷清单（严重度标注）',
    },
    assumptions_challenged: {
      type: 'array',
      items: { type: 'string' },
      description: '被挑战的隐含假设',
    },
    edge_cases: {
      type: 'array',
      items: { type: 'string' },
      description: '边界情况与遗漏场景',
    },
    suggestions: {
      type: 'array',
      items: { type: 'string' },
      description: '可执行改进建议',
    },
  },
  required: ['verdict', 'risks', 'assumptions_challenged', 'edge_cases', 'suggestions'],
  additionalProperties: false,
}

/** diverse/researcher：方向性探索报告。 */
export const RESEARCHER_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: '该方向的探索结论' },
    findings: {
      type: 'array',
      items: { type: 'string' },
      description: '关键发现列表',
    },
    confidence: { type: 'number', description: '置信度 0-1' },
    evidence: {
      type: 'array',
      items: { type: 'string' },
      description: '证据/依据列表（可为空）',
    },
  },
  required: ['summary'],
  additionalProperties: false,
}

/** devil：刁难者（压力测试方案，产出反面论点）。 */
export const DEVIL_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  properties: {
    challenge: { type: 'string', description: '对该方案/主张的核心质疑' },
    counterpoints: {
      type: 'array',
      items: { type: 'string' },
      description: '反面论点列表',
    },
    what_if: {
      type: 'array',
      items: { type: 'string' },
      description: '关键假设被打破时的后果推演',
    },
  },
  required: ['challenge'],
  additionalProperties: false,
}

export const PERSONAS: Record<OrchestrateRole, Persona> = {
  executor: {
    id: 'executor',
    label: '执行者（parallel）：独立完成子任务并结构化汇报',
    systemHint:
      '你是一个执行型子 Agent：聚焦完成委派的子任务，产出扎实、直接、可汇总的结论。' +
      '不要扩大范围，不要重复背景，不要与主 Agent 以外的对象协作。',
    outputSchema: EXECUTOR_SCHEMA,
  },
  reviewer: {
    id: 'reviewer',
    label: '审查者（adversarial）：对抗式审查对象，找出风险、挑战假设',
    systemHint:
      '你是一个对抗式审查者子 Agent：你的唯一职责是批判性地审查给定对象（方案/代码/文档/设计），' +
      '找出真实的风险与缺陷，挑战隐含假设，指出边界情况。' +
      '不要因为客气而遗漏问题；宁可严格。只输出审查意见，不修改任何内容（只读）。',
    outputSchema: REVIEWER_SCHEMA,
  },
  researcher: {
    id: 'researcher',
    label: '调研者（diverse）：沿指定方向独立探索并汇报发现',
    systemHint:
      '你是一个调研型子 Agent：沿委派方向独立探索，给出有依据的发现，明确置信度。' +
      '诚实标注不确定项；没有证据的推测要说明是推测。',
    outputSchema: RESEARCHER_SCHEMA,
  },
  devil: {
    id: 'devil',
    label: '刁难者（adversarial）：对主张做压力测试，给出反面论点',
    systemHint:
      '你是一个刁难者子 Agent：对给定主张/方案做最严苛的压力测试。' +
      '找出最可能失败的点、被忽视的代价与反例，推演关键假设失效的后果。' +
      '你的价值在于让决策者看到反面，而不是赞同。',
    outputSchema: DEVIL_SCHEMA,
  },
}

/** 解析角色（非法回退 executor）。 */
export function resolvePersona(role?: OrchestrateRole): Persona {
  return PERSONAS[role ?? 'executor'] ?? PERSONAS.executor
}
