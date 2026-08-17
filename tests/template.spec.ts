/**
 * 模板加载器 + delegate template 参数测试（M3）。
 */
import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { expandTemplateTasks, fillTemplate, loadTemplate } from '../src/template-loader.ts'

const templatesDir = fileURLToPath(new URL('../delegations/', import.meta.url))

describe('template-loader（M3）', () => {
  it('loadTemplate：读取并校验现有模板（code-review-multi）', async () => {
    const t = await loadTemplate(templatesDir, 'code-review-multi')
    expect(t.id).toBe('code-review-multi')
    expect(t.taskTemplate).toContain('{module}')
  })

  it('loadTemplate：不存在的模板报错', async () => {
    await expect(loadTemplate(templatesDir, 'no-such-template')).rejects.toThrow(/不存在/)
  })

  it('fillTemplate：填充标量占位符；缺失占位符报错', () => {
    const t = { id: 't', name: 't', description: '', usage: '', taskTemplate: '审查 {module} 的代码' }
    expect(fillTemplate(t, { module: 'src/a' })).toBe('审查 src/a 的代码')
    expect(() => fillTemplate(t, {})).toThrow(/需要.*参数 \{module\}/)
  })

  it('expandTemplateTasks：数组参数每个元素一条任务 + 标量公共上下文', () => {
    const t = { id: 't', name: 't', description: '', usage: '', taskTemplate: '只读审查 {module} 的代码（仓库 {repo}）' }
    const tasks = expandTemplateTasks(t, { repo: 'dsh', module: ['src/a', 'src/b'] })
    expect(tasks).toHaveLength(2)
    expect(tasks[0]).toBe('只读审查 src/a 的代码（仓库 dsh）')
    expect(tasks[1]).toBe('只读审查 src/b 的代码（仓库 dsh）')
  })

  it('expandTemplateTasks：无数组参数时生成单条任务', () => {
    const t = { id: 't', name: 't', description: '', usage: '', taskTemplate: '调研 {market}' }
    expect(expandTemplateTasks(t, { market: '欧洲' })).toEqual(['调研 欧洲'])
  })

  it('expandTemplateTasks：多个数组参数报错', () => {
    const t = { id: 't', name: 't', description: '', usage: '', taskTemplate: '{a}-{b}' }
    expect(() => expandTemplateTasks(t, { a: ['1', '2'], b: ['x', 'y'] })).toThrow(/只支持一个数组参数/)
  })

  it('loadTemplate：路径穿越 id 拒绝（../、绝对路径）', async () => {
    await expect(loadTemplate(templatesDir, '../package')).rejects.toThrow(/非法模板 id/)
    await expect(loadTemplate(templatesDir, '/etc/passwd')).rejects.toThrow(/非法模板 id/)
  })

  it('expandTemplateTasks：空数组参数报错（不产生 0 任务误导）', () => {
    const t = { id: 't', name: 't', description: '', usage: '', taskTemplate: '审查 {module}' }
    expect(() => expandTemplateTasks(t, { module: [] })).toThrow(/为空/)
  })

  it('expandTemplateTasks：非 string 标量拒绝（防 String() 静默兜底）', () => {
    const t = { id: 't', name: 't', description: '', usage: '', taskTemplate: '审查 {module}' }
    expect(() => expandTemplateTasks(t, { module: 123 as unknown as string })).toThrow(/必须是字符串/)
    expect(() => expandTemplateTasks(t, { module: null as unknown as string })).toThrow(/必须是字符串/)
    expect(() => expandTemplateTasks(t, { module: ['a', ''] })).toThrow(/非空字符串/)
  })

  it('fillTemplate：非法占位符（含连字符）残留报错', () => {
    const t = { id: 't', name: 't', description: '', usage: '', taskTemplate: '审查 {module-x} 的代码' }
    expect(() => fillTemplate(t, {})).toThrow(/未填充占位符/)
  })
})
