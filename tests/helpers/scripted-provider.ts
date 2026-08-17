/**
 * 可编程 scripted provider：按 label 后缀 idx 分配行为（reply / stopReason / delay / structured）。
 * 用于插件测试（与 spike A 同源；spike A 的工程教训：capabilities 必须构造时初始化、
 * dispose 用闭包引用）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  SubagentCapabilities,
  SubagentProvider,
  SubagentResult,
  SubagentRun,
  SubagentStartRequest,
  SubagentStopReason,
} from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'

export interface ChildScript {
  reply?: string
  stopReason?: SubagentStopReason
  delayMs?: number
  structured?: unknown
}

const DEFAULT_CAPABILITIES: SubagentCapabilities = {
  outputSchema: true,
  depthLimit: true,
  toolFilter: true,
  persona: true,
}

export class ScriptedProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = DEFAULT_CAPABILITIES
  readonly inheritsParentContext = false
  inFlight = 0
  maxInFlight = 0
  started: { request: SubagentStartRequest; index: number }[] = []
  disposedCount = 0

  constructor(
    readonly name: string,
    private readonly scripts: Record<number, ChildScript> = {},
    private readonly defaultScript: ChildScript = {},
  ) {}

  private scriptFor(request: SubagentStartRequest): ChildScript {
    const idx = Number(request.label?.split(':').pop())
    return Number.isFinite(idx) ? (this.scripts[idx] ?? this.defaultScript) : this.defaultScript
  }

  async start(request: SubagentStartRequest): Promise<SubagentRun> {
    if (request.signal.aborted) throw new Error('scripted start aborted before publication')
    this.inFlight++
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    this.started.push({ request, index: this.started.length })
    const script = this.scriptFor(request)
    const state = { cancelled: false }
    const onAbort = () => { state.cancelled = true }
    request.signal.addEventListener('abort', onAbort, { once: true })

    const result: Promise<SubagentResult> = new Promise<SubagentResult>((resolve) => {
      const delay = script.delayMs ?? 5
      setTimeout(() => {
        this.inFlight--
        resolve({
          output: [{ type: 'text', text: script.reply ?? 'reply' }],
          ...(request.outputSchema !== undefined
            ? { structured: script.structured ?? { summary: script.reply ?? 'reply', findings: [] } }
            : {}),
          stopReason: state.cancelled ? 'aborted' : (script.stopReason ?? 'completed'),
        })
      }, delay)
    }).finally(() => {
      request.signal.removeEventListener('abort', onAbort)
    })

    return {
      id: SessionId(`scripted:${this.name}:${request.label ?? 'x'}`),
      localAgent: undefined,
      result,
      dispose: () => {
        state.cancelled = true
        this.disposedCount++
        request.signal.removeEventListener('abort', onAbort)
        return Promise.resolve()
      },
    }
  }
}

export async function mountScriptedProvider(ctx: Context, provider: ScriptedProvider): Promise<void> {
  ctx.subagents.registerProvider(provider)
}
