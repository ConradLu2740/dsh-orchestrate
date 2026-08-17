/**
 * 模板加载器（M3 模式插件化第一步）：delegations/*.yml 任务书模板的引用与展开。
 *
 * 模式 = 任务书模板（taskTemplate + 占位符）+ 角色 + 输出 schema + 收敛策略的组合。
 * M3 先落地"模板引用"：模型可传 `template`（模板 id）+ `templateArgs`（占位符参数），
 * 插件从 delegations/<id>.yml 读取模板、填充占位符、展开为 tasks 数组。
 *
 * 模板文件格式（delegations/README 为准）：
 *   id / name / description / usage / taskTemplate（含 {placeholder} 占位符）
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

export interface TaskTemplate {
  id: string
  name: string
  description: string
  usage: string
  taskTemplate: string
}

/** 模板参数（占位符 → 值；数组值表示展开为多条任务）。 */
export type TemplateArgs = Record<string, string | string[]>

/** 模板引用参数（工具模型可见）。 */
export interface TemplateRef {
  /** delegations/<id>.yml 的模板 id。 */
  template: string
  /** 占位符参数（模板里 {name} 的替换值）。 */
  templateArgs?: TemplateArgs
}

/** 模板 id 的合法形态（slug；防路径穿越）。 */
const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** 读取并校验一个模板文件。 */
export async function loadTemplate(templatesDir: string, id: string): Promise<TaskTemplate> {
  if (!TEMPLATE_ID_PATTERN.test(id)) {
    throw new Error(`orchestrate: 非法模板 id "${id}"（仅允许小写字母/数字/连字符的 slug）`)
  }
  const path = join(templatesDir, `${id}.yml`)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new Error(`orchestrate: 模板 "${id}" 不存在（delegations/${id}.yml 未找到）`)
    }
    throw error
  }
  let raw: unknown
  try {
    raw = parseYaml(text)
  } catch {
    throw new Error(`orchestrate: 模板 "${id}" 格式无效（YAML 解析失败）`)
  }
  if (!raw || typeof raw !== 'object' || typeof (raw as { taskTemplate?: unknown }).taskTemplate !== 'string') {
    throw new Error(`orchestrate: 模板 "${id}" 格式无效（缺少 taskTemplate 字段）`)
  }
  const record = raw as Record<string, unknown>
  const template: TaskTemplate = {
    id: typeof record.id === 'string' ? record.id : id,
    name: typeof record.name === 'string' ? record.name : String(record.name ?? id),
    description: typeof record.description === 'string' ? record.description : String(record.description ?? ''),
    usage: typeof record.usage === 'string' ? record.usage : String(record.usage ?? ''),
    taskTemplate: record.taskTemplate as string,
  }
  if (template.id !== id) {
    throw new Error(`orchestrate: 模板 "${id}" 的 id 字段不匹配（实际为 "${template.id}"）`)
  }
  return template
}

/** 用参数填充模板占位符 {name}；缺失/非标量占位符报错（明确要求参数）。 */
export function fillTemplate(template: TaskTemplate, args: TemplateArgs = {}): string {
  const result = template.taskTemplate.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name: string) => {
    const value = args[name]
    if (typeof value !== 'string' || value === '') {
      throw new Error(`orchestrate: 模板 "${template.id}" 需要标量参数 {${name}}（templateArgs.${name}）`)
    }
    return value
  })
  // 残留 {…}（非法占位符，如含连字符）显式报错，防模板笔误静默进任务书
  const leftover = result.match(/\{[^}]*\}/)
  if (leftover) {
    throw new Error(`orchestrate: 模板 "${template.id}" 存在未填充占位符 ${leftover[0]}（检查模板或 templateArgs）`)
  }
  return result
}

/**
 * 从模板引用展开任务书数组：每个 value 数组参数展开为多条任务。
 *
 * 约定：templateArgs 中值为数组的参数（如 items: ['a','b']）按"每个元素一条任务"展开，
 * 其余标量参数（如 module: 'src/x'）作为公共上下文注入每条任务。
 * 至少需要一个数组参数（或 args 只有一个标量时生成单条任务）。
 */
export function expandTemplateTasks(template: TaskTemplate, args: TemplateArgs = {}): string[] {
  const entries = Object.entries(args)
  const arrayEntries = entries.filter(([, v]) => Array.isArray(v))
  const scalarEntries = entries.filter(([, v]) => !Array.isArray(v))
  // 运行时类型防御：标量必须是 string（防 null/undefined/number/object 静默 String() 化）
  for (const [k, v] of scalarEntries) {
    if (typeof v !== 'string') {
      throw new Error(`orchestrate: 模板 "${template.id}" 的标量参数 ${k} 必须是字符串（收到 ${v === null ? 'null' : typeof v}）`)
    }
  }
  if (arrayEntries.length === 0) {
    // 无数组参数：单条任务（全部标量作为上下文）
    return [fillTemplate(template, Object.fromEntries(scalarEntries.map(([k, v]) => [k, String(v)])))]
  }
  const firstArrayEntry = arrayEntries[0]
  if (!firstArrayEntry) {
    throw new Error(`orchestrate: 模板 "${template.id}" 的数组参数缺失，无法展开任务`)
  }
  const [arrayKey, arrayValue] = firstArrayEntry
  if (arrayEntries.length > 1) {
    throw new Error(
      `orchestrate: 模板 "${template.id}" 只支持一个数组参数展开（得到：${arrayEntries.map(([k]) => k).join(', ')}）`,
    )
  }
  const items = (arrayValue as unknown as string[]).map((item) => {
    if (typeof item !== 'string' || item === '') {
      throw new Error(`orchestrate: 模板 "${template.id}" 的数组参数 ${arrayKey} 元素必须是非空字符串`)
    }
    return item
  })
  if (items.length === 0) {
    throw new Error(`orchestrate: 模板 "${template.id}" 的数组参数 ${arrayKey} 为空，无法展开任务`)
  }
  return items.map(item =>
    fillTemplate(template, { ...Object.fromEntries(scalarEntries.map(([k, v]) => [k, String(v)])), [arrayKey]: item }),
  )
}
