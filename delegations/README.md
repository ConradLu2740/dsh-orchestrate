# 任务书模板库（delegations/）

dsh-orchestrate 的扩展点之一：每个 YAML 是一个任务书模板，帮助主 Agent 生成高质量任务书（tasks 数组）。

## 使用

M3 起，模板可被插件**自动加载**：`orchestrate_delegate` 传 `template`（模板 id）+ `templateArgs`（占位符参数）
即由插件读取 `delegations/<id>.yml` 并展开为任务书数组：

- `templateArgs` 中值为**字符串数组**的参数（如 `module`/`items`/`competitor`）：每个元素展开为一条独立任务；
- 其余**字符串**参数：作为公共上下文注入每条任务；
- 至少需要一个数组参数（或全部标量时生成单条任务）。

示例：`orchestrate_delegate(template='code-review-multi', templateArgs={ module: ['src/a', 'src/b'] })`。

旧用法仍可用：模型也可参考模板自行生成 tasks 数组（不传 `template`）。

## 模板格式

```yaml
id: 唯一标识（[a-z0-9-]）
name: 中文名
description: 适用场景一句话（模型据此匹配）
usage: 给模型的使用提示
taskTemplate: |
  任务书模板文本，{占位符} 由模型按实际任务填充
```

## 贡献

PR 一个新的模板（对标 dsh-bench 的 datasets/）：
- id 小写连字符；name/description 中文优先（英文其次）
- taskTemplate 写清楚背景/范围/目标/约束/输出结构
- 更新本 README 的模板清单
