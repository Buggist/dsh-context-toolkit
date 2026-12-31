/**
 * dsh-tool-compact —— 给 agent 一个「自己决定什么时候压缩上下文」的工具。
 *
 * 依托的现有缝（DSH 0.2.0-rc.2 ～ 0.2.2-rc.5，不可改本体）：
 *   · `ctx.tokenMeter.measure(session)` 给出 surface 每个节点的路由价；
 *   · `ctx.compaction.compactRegion(start, end, agent, signal)` 是唯一能在
 *     **turn 内部**调用的强制压缩入口（要求有未闭合的 turn——工具执行时正好满足）。
 *     `compactNow()` 不行：它内部走 `agent.runMaintenance()`，turn 进行中必然抛
 *     「already has active work」；那正是 `/compact` 命令只能在空闲时用的原因。
 *
 * 本文件不导入任何 `@deepseek-ai/*`：外部插件按 `link:` 装进 profile，profile 的
 * node_modules 里没有这些包，裸导入会在加载期直接失败。所有能力都从 `ctx` 取。
 *
 * ⚠️ 关键：**不要**把 `compaction` 写进 `inject`。web/桌面 profile 会在全局层禁用
 * `compaction-basic`（见 `dsh-web-app/cordis.patch.yml` 的 `- id: compaction-basic
 * disabled: true`），改由每个会话的 **agent 预设**在各自作用域里挂载。全局 inject 的结果是
 * 插件永远 pending、工具永不注册。正确做法：只 inject 全局存在的 `tools`，运行时用
 * `agent.ctx.get('compaction')` 从调用方自己的作用域取（预设 realm 是它的祖先）。
 *
 * @module dsh-tool-compact
 */

import { autoPolicyOf, autoThreshold, resolveKeepTokens, selectRange, sumTokens } from './plan.js'
import { resolveSpillDir } from './spill.js'
import { ensureIndex, writeArchive } from './archive.js'
import { indexPath, resolveMemoryDir, writeMemory } from './memory.js'
import { isFresh, readState } from './state.js'
import { createBridge } from './bridge.js'
import { createLogger } from './diag.js'
import { createExternalFoldWatcher } from './external.js'
import { clearExpect, expectFold } from './folds.js'
import { pruneArchives } from './retain.js'
import { loadVersions, versionNote } from './version.js'

/** 运行版本的说明行；模块加载时读一次（构建信息不会在进程内变化）。 */
const VERSION_NOTE = versionNote(loadVersions(import.meta.url))

/** 插件标识，与 package.json 的 name 一致。 */
export const name = 'dsh-tool-compact'

/**
 * 只需要全局存在的 `tools`。`compaction` / `tokenMeter` / `llm` 一律运行时按作用域取，
 * 这样在「主机平面」和「agent 预设」两种组合下都能工作。
 */
export const inject = ['tools']

/**
 * 取一个服务：先查调用方 agent 的作用域（预设 realm 里的 compaction 就在这里），
 * 再退回插件自己的（全局）上下文。
 * @param ctx - 插件上下文。
 * @param agent - 调用方 agent（可能没有 scoped ctx）。
 * @param serviceName - 服务名，例如 'compaction'。
 * @returns 服务实例，取不到则 undefined。
 */
export function serviceOf(ctx, agent, serviceName) {
  const scoped = agent === undefined || agent === null ? undefined : agent.ctx
  if (scoped !== undefined && scoped !== null && typeof scoped.get === 'function') {
    const found = scoped.get(serviceName)
    if (found !== undefined) return found
  }
  return typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined
}

/**
 * 拿不到 compaction 服务时判断 DSH 是 0.4+ 还是 0.2.x：0.4 的 `profileContext` 带
 * `runtimeVersion`，0.2 没有这个字段。判不出来返回 undefined（调用方按 0.2 口径兜底）。
 * @param ctx - 插件上下文。
 * @returns 是否 0.4+，或 undefined。
 */
function modernRuntime(ctx) {
  try {
    const info = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
    const version = info !== null && info !== undefined && typeof info.runtimeVersion === 'string'
      ? info.runtimeVersion
      : ''
    const match = /^(\d+)\.(\d+)\./.exec(version)
    if (match === null) return undefined
    const major = Number(match[1])
    const minor = Number(match[2])
    if (major > 0) return true
    if (minor >= 4) return true
    if (minor < 4) return false
  } catch {
    // profileContext 不可用不阻断压缩。
  }
  return undefined
}

/**
 * 当前路由的自动压缩策略：优先读 compaction 服务解析后的 config（最可靠），
 * 服务取不到时用 profileContext.runtimeVersion 判版本，再判不出来就交给 autoThreshold 按 0.2 兜底。
 * @param ctx - 插件上下文。
 * @param compaction - compaction 服务实例（可能 undefined）。
 * @param target - 当前路由 `{ provider, model }`。
 * @returns 策略对象或 undefined。
 */
function autoPolicyFor(ctx, compaction, target) {
  const config = compaction !== undefined && compaction !== null ? compaction.config : undefined
  const policy = autoPolicyOf(config, target)
  if (policy !== undefined) return policy
  const modern = modernRuntime(ctx)
  return modern === undefined ? undefined : {
    modern,
    thresholdRatio: modern ? 0.9 : 0.8,
    headroomTokens: modern ? 32768 : 65536,
    autoEnabled: true,
  }
}

/** 配置默认值。 */
const DEFAULTS = {
  /** 未显式给 keep_tokens 时，按窗口的这个比例保留原文尾部。 */
  keepRatio: 0.15,
  /** 保留尾部的最小值。 */
  minKeepTokens: 8192,
  /** 是否把折叠区间存档成文件。 */
  spill: true,
  /** 存档目录；空串表示 $DSH_HOME/context-spill。 */
  spillDir: '',
  /** 命令桥：'auto' 时，取不到 compaction 服务就排队执行 /compact；'off' 时直接报错。 */
  bridge: 'auto',
  /** 命令桥遇到 busy 的重试次数。 */
  bridgeRetries: 3,
  /** 命令桥等待 agent 空闲的超时（毫秒）。 */
  bridgeTimeoutMs: 600000,
  /** 压缩结束后是否唤醒 agent（让它读回记忆存档并接着干活）。 */
  wake: true,
  /** 压缩失败时是否也唤醒（历史没变，agent 可以直接继续）。 */
  wakeOnFailure: true,
  /** 唤醒前等多久（毫秒）：让命令平面收尾，避免和刚结束的维护任务抢时机。 */
  wakeDelayMs: 300,
  /** 唤醒投递失败时的重试次数。 */
  wakeRetries: 3,
  /** 每次重试前的等待（毫秒），按顺序取，用尽后取最后一个。 */
  wakeBackoffMs: [500, 1000, 2000],
  /**
   * 投递后等多久来确认唤醒消息真的进了会话历史（毫秒）。
   * 给足 10s 是因为桌面里用户可能正在打字：唤醒会排在当前回合之后，
   * 窗口太短会制造"没叫醒"的假警报。
   */
  wakeVerifyMs: 10000,
  /**
   * 长尾确认窗口（毫秒）：投递时 agent 已经在回合里，唤醒只能等下一个回合开头被领走，
   * 10s 内注定看不到 `user/message`。这段窗口用来把"排队中"跟踪到底：
   * 真进历史 → `wake confirmed late (<耗时>ms)`；一直没进 → 才记 wakeFailure。
   * 实测：2026-11-23 04:33 那次，别处开了新回合，唤醒 139.3s 后才进历史。
   */
  wakeTailMs: 300000,
  /** 记忆存档目录；空串表示 <spillDir>/memory。 */
  memoryDir: '',
  /** 是否每轮注入一小段「你可以自主管理记忆」的说明。 */
  announce: true,
  /** 老层瘦身：最近几层保留明文 raw（更老的压成 .jsonl.gz）。 */
  retainRawLayers: 3,
  /** 老层瘦身总开关（false 时一层都不压）。 */
  compressOldLayers: true,
  /** 把**外部**折叠（手敲 /compact、DSH 到线自动压缩）也编进折叠层表。 */
  archiveExternalFolds: true,
  /** 第一次见到某个会话时，回补它历史上漏掉的外部折叠（只扫内存快照，一次性）。 */
  backfillExternalFolds: true,
}

const DESCRIPTION = [
  'Fold older conversation history into one durable summary checkpoint to free context space.',
  'The oldest span is replaced by a model-written summary; a verbatim recent tail is kept after it.',
  'Use it when the transcript has grown large and the earlier turns are spent — finished exploration,',
  'resolved dead ends, superseded attempts — so the rest of the task fits and stays fast.',
  'Priority rule: compaction is not lower priority than a new user message. When the runtime context line',
  'is in the watch band and the new user input does not continue the current task (treat the previous task',
  'as closed), or whenever the line is in the act band, call this tool BEFORE answering or acting on that',
  'input, passing `memory` that records the user\'s new request as the next first action. Do not wait for',
  'the user to ask, and do not defer to a later turn (unless the user explicitly says not to compact).',
  'On a bridge profile the call returns queued: end that turn and resume after the wake-up.',
  'Compaction is lossy and invalidates the provider cached prompt prefix, so do not call it without reason',
  'below the watch line or repeatedly; at the watch/act line that cost is not a reason to delay.',
  'dry_run is for inspecting a plan, not a precondition at the watch/act line.',
  'Nothing is deleted by folding: the DSH session log is append-only, so folded turns stay on disk and can',
  'be recovered later. Each fold is archived to the spill directory as a raw JSONL plus a one-line-per-event',
  'Markdown skeleton that is safe to grep (a hit ends with @k, the line number in the raw JSONL), and the',
  'layer index in the memory directory maps every fold to its files.',
  'Pass `memory` (Markdown: goal, decided facts, unfinished work, the next first action — include the user\'s',
  'new request when compacting before handling it — paths) to persist a durable note BEFORE folding; its',
  'absolute path is returned. On profiles where the compaction service is',
  'unreachable (desktop), the same call is accepted as queued instead: /compact runs once this turn ends and',
  'the agent is idle, and this agent is then woken with a [cache-resume] message carrying that memory path,',
  'so the work resumes without losing what the summary dropped.',
].join(' ')

/** 输出契约：全部扁平标量，避免 oneOf 在子集校验上出岔子。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'mode',
    'queued',
    'dryRun',
    'compacted',
    'window',
    'autoThresholdTokens',
    'currentTokens',
    'keepTokens',
    'foldedNodes',
    'foldedTokens',
    'keptNodes',
    'keptTokens',
    'estimatedAfterTokens',
    'afterTokens',
    'spillPath',
    'skeletonPath',
    'spillDirHint',
    'memoryPath',
    'wake',
    'notes',
  ],
  properties: {
    mode: {
      type: 'string',
      enum: ['immediate', 'queued'],
      description: 'immediate = folded inside this turn; queued = scheduled to run /compact once the agent is idle.',
    },
    queued: {
      type: 'boolean',
      description: 'True when a deferred /compact is pending for this agent — either accepted now or still queued from an earlier call.',
    },
    dryRun: { type: 'boolean', description: 'True when this call only computed the plan.' },
    compacted: { type: 'boolean', description: 'True when history was actually folded in this call.' },
    window: { type: 'integer', description: "The routed model's context window; 0 when unknown." },
    autoThresholdTokens: { type: 'integer', description: 'Water mark at which automatic compaction fires; 0 when unknown.' },
    currentTokens: { type: 'integer', description: 'Measured request pressure before this call.' },
    keepTokens: { type: 'integer', description: 'Verbatim tail budget actually applied.' },
    foldedNodes: { type: 'integer', description: 'Surface nodes folded into the summary.' },
    foldedTokens: { type: 'integer', description: 'Approximate tokens folded into the summary.' },
    keptNodes: { type: 'integer', description: 'Surface nodes kept verbatim after the summary.' },
    keptTokens: { type: 'integer', description: 'Approximate tokens kept verbatim.' },
    estimatedAfterTokens: { type: 'integer', description: 'Expected request pressure once the summary lands.' },
    afterTokens: { type: 'integer', description: 'Measured request pressure after the call; 0 when unchanged.' },
    spillPath: { type: 'string', description: 'Absolute path of the folded-span archive, or an empty string.' },
    skeletonPath: {
      type: 'string',
      description: 'Absolute path of the one-line-per-event skeleton (safe to grep), or an empty string.',
    },
    spillDirHint: {
      type: 'string',
      description: 'In queued mode, the directory where the deferred /compact will drop its archive.',
    },
    memoryPath: {
      type: 'string',
      description: 'Absolute path of the memory note written from the `memory` argument before folding; empty when none was given.',
    },
    wake: {
      type: 'boolean',
      description: 'True when the bridge will wake this agent with a [cache-resume] message after the compaction settles.',
    },
    notes: {
      type: 'array',
      description: 'Caveats worth reading before the next call.',
      items: { type: 'string' },
    },
  },
}

/**
 * 合并配置：只接受已知键且类型匹配，其余一律用默认值。
 * @param config - Loader 传进来的插件配置。
 * @returns 规整后的配置。
 */
function normalizeConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const pick = (key, fallback) => (typeof source[key] === typeof fallback ? source[key] : fallback)
  return {
    keepRatio: pick('keepRatio', DEFAULTS.keepRatio),
    minKeepTokens: pick('minKeepTokens', DEFAULTS.minKeepTokens),
    spill: pick('spill', DEFAULTS.spill),
    spillDir: pick('spillDir', DEFAULTS.spillDir),
    bridge: pick('bridge', DEFAULTS.bridge),
    bridgeRetries: pick('bridgeRetries', DEFAULTS.bridgeRetries),
    bridgeTimeoutMs: pick('bridgeTimeoutMs', DEFAULTS.bridgeTimeoutMs),
    wake: pick('wake', DEFAULTS.wake),
    wakeOnFailure: pick('wakeOnFailure', DEFAULTS.wakeOnFailure),
    wakeDelayMs: pick('wakeDelayMs', DEFAULTS.wakeDelayMs),
    wakeRetries: pick('wakeRetries', DEFAULTS.wakeRetries),
    wakeBackoffMs: pick('wakeBackoffMs', DEFAULTS.wakeBackoffMs),
    wakeVerifyMs: pick('wakeVerifyMs', DEFAULTS.wakeVerifyMs),
    wakeTailMs: pick('wakeTailMs', DEFAULTS.wakeTailMs),
    memoryDir: pick('memoryDir', DEFAULTS.memoryDir),
    announce: pick('announce', DEFAULTS.announce),
    retainRawLayers: pick('retainRawLayers', DEFAULTS.retainRawLayers),
    compressOldLayers: pick('compressOldLayers', DEFAULTS.compressOldLayers),
    archiveExternalFolds: pick('archiveExternalFolds', DEFAULTS.archiveExternalFolds),
    backfillExternalFolds: pick('backfillExternalFolds', DEFAULTS.backfillExternalFolds),
  }
}

/** 把任意异常折成一行文本。 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 给压缩失败换一句模型能据此行动的话。
 * `compactRegion` 在 turn 内走的是「自动路径」分支，抛出的是原始错误（不是 ManualCompactionError
 * 的那套错误码），所以除了 `busy` 只能靠消息文本区分。
 * @param error - compactRegion 抛出的异常。
 * @returns 供工具结果使用的错误。
 */
function classifyFailure(error) {
  const code = error !== null && typeof error === 'object' ? error.code : undefined
  const message = messageOf(error)
  if (code === 'busy') {
    return new Error(`另一次压缩正在进行（compaction busy），等它结束再试。原始信息：${message}`)
  }
  if (code === 'changed' || /history changed|SurfaceChanged/i.test(message)) {
    return new Error(`选中的历史在摘要期间发生了变化，本次没有替换任何内容；可以直接重试。原始信息：${message}`)
  }
  if (/no text summary content/i.test(message)) {
    return new Error(
      '摘要器这次没有产出任何文本（历史太短、太碎或全是工具调用时会发生），历史未被改动。'
      + '可以重试，或把 keep_tokens 调小一些让折叠区间更集中。',
    )
  }
  if (/MAX_TOKENS|truncat/i.test(message)) {
    return new Error(`摘要被输出上限截断，本次作废、历史未被改动；可以重试或分两次压缩。原始信息：${message}`)
  }
  return error instanceof Error ? error : new Error(message)
}

/**
 * 解析 agent 当前模型路由。
 *
 * DSH 0.2.1 起，会话可以用 `agent.model.select()` 持久记录模型选择；
 * `agent.options.provider/model` 只是「还没有选择或请求记录」时的回退值。
 * 所以 0.2.2 上必须优先读 `agent.model.current()`，否则用户中途换模型后，
 * 压缩仍按启动时的默认模型算窗口。0.2.0-rc.2 没有 `agent.model`，自然走回退。
 * @param agent - 调用方 agent。
 * @returns `{ provider, model }`，取不到时字段为 undefined。
 */
export function routeOf(agent) {
  const options = (agent && agent.options) || {}
  const model = agent && agent.model
  if (model !== null && model !== undefined && typeof model.current === 'function') {
    try {
      const selection = model.current()
      if (selection !== null && selection !== undefined
        && typeof selection.provider === 'string' && typeof selection.model === 'string') {
        return { provider: selection.provider, model: selection.model }
      }
    } catch {
      // 投影不可用时退回 options，压缩不因读路由失败而中断。
    }
  }
  return { provider: options.provider, model: options.model }
}

/**
 * 读路由的窗口与输出预留；任何一步失败都退回「未知」，不阻断压缩。
 * @param ctx - 插件上下文。
 * @param agent - 调用方 agent（提供 provider/model/maxTokens）。
 * @param signal - 取消信号。
 * @returns `{ window, reservedOutputTokens }`。
 */
async function readCapacity(ctx, agent, signal) {
  const llm = serviceOf(ctx, agent, 'llm')
  const options = (agent && agent.options) || {}
  const { provider, model } = routeOf(agent)
  if (llm === undefined || typeof provider !== 'string' || typeof model !== 'string') {
    return { window: 0, reservedOutputTokens: 0 }
  }
  try {
    const info = await llm.resolveModelInfo(provider, model, signal)
    const context = info && info.context
    const window = context && typeof context.contextWindow === 'number' ? context.contextWindow : 0
    const reserved = typeof options.maxTokens === 'number'
      ? options.maxTokens
      : (info && typeof info.defaultMaxTokens === 'number' ? info.defaultMaxTokens : 0)
    return { window, reservedOutputTokens: reserved }
  } catch {
    return { window: 0, reservedOutputTokens: 0 }
  }
}

/** 结果渲染（中文，供人和模型在 transcript 里阅读）。 */
export function renderResult(_args, value) {
  const lines = []
  if (value.queued) {
    lines.push(
      `已排队：本回合结束后执行 /compact。届时会折叠约 ${value.foldedNodes} 个较早节点`
      + `（约 ${value.foldedTokens} tokens），下一轮开始时上下文约 ${value.estimatedAfterTokens} tokens。`
      + '本轮内看不到变化，也别再往里塞长内容。',
    )
  } else if (value.dryRun) {
    lines.push(
      `预演（没有改动任何东西）：当前 surface 约 ${value.currentTokens} tokens；`
      + `若折叠 ${value.foldedNodes} 个较早节点（约 ${value.foldedTokens} tokens），`
      + `将保留最近 ${value.keptNodes} 个节点（约 ${value.keptTokens} tokens）加一份摘要，`
      + `下一次请求约 ${value.estimatedAfterTokens} tokens。`,
    )
  } else if (value.compacted) {
    lines.push(
      `已压缩：折叠 ${value.foldedNodes} 个较早节点（约 ${value.foldedTokens} tokens），`
      + `上下文占用 ${value.currentTokens} → ${value.afterTokens} tokens；`
      + `保留最近 ${value.keptNodes} 个节点（约 ${value.keptTokens} tokens）原文在摘要之后。`,
    )
  } else {
    lines.push(`没有压缩：当前 surface 约 ${value.currentTokens} tokens，保留尾部已经覆盖全部历史。`)
  }
  if (value.spillPath) {
    lines.push(`折叠区间的原始事件已存档：${value.spillPath} —— 摘要漏掉的细节可以用 read/grep 在那里找回。`)
  }
  if (value.skeletonPath) {
    lines.push(`骨架誊本（一行一个事件、行有上限，可安全 grep）：${value.skeletonPath} —— 命中行尾的 @k 是原始文件第 k 行。`)
  }
  if (value.memoryPath) {
    lines.push(`记忆存档：${value.memoryPath} —— 压缩后先 read 它，结论和下一步动作都在里面。`)
  }
  if (value.wake) {
    lines.push('压缩结束后插件会叫醒你（一条 [cache-resume] 消息），写明这次压缩是**你自己**触发的，并附记忆存档路径。'
      + '插件会核对它是否真的进入会话历史（而不是只投进收件箱）；没进去就把这件事写进 state.json，下次请求时提醒你。')
  }
  for (const note of value.notes || []) lines.push(`· ${note}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 构造工具定义。字段形状照抄 `defineTool` 编译后的结果（见 packages/core/tools/src/schema.ts），
 * 从而不必导入 `@deepseek-ai/dsh-tools`。
 * @param ctx - 插件上下文。
 * @param settings - 规整后的配置。
 * @returns 可直接交给 `ctx.tools.register()` 的定义。
 */
function createTool(ctx, settings, bridge) {
  return {
    name: 'compact_context',
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        keep_tokens: {
          type: 'integer',
          description: 'Verbatim recent tail to keep, in tokens. Omit for ~15% of the context window. 0 keeps only the current step.',
        },
        dry_run: {
          type: 'boolean',
          description: 'Only compute and report the fold plan; do not summarize and do not touch history.',
        },
        reason: {
          type: 'string',
          description: 'One line on why this history can be folded now; recorded in the archive header.',
        },
        memory: {
          type: 'string',
          description: 'Key memories to persist BEFORE folding, as Markdown (goal, decided facts, unfinished work, '
            + 'the next first action, file paths). Written to disk synchronously and the absolute path is returned; '
            + 'the same path is handed back in the [cache-resume] message that wakes you after compaction.',
        },
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: renderResult,
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      // 手写定义不经过 defineTool 的参数校验，这里自己兜住畸形入参。
      const input = args !== null && typeof args === 'object' ? args : {}
      const agent = exec.agent
      if (agent === undefined || agent.session === undefined) {
        throw new Error('compact_context requires an owning agent session')
      }
      const session = agent.session
      const meter = serviceOf(ctx, agent, 'tokenMeter')
      if (meter === undefined) {
        throw new Error('compact_context: tokenMeter 不可用（本 profile 没有挂 @deepseek-ai/dsh-token-meter）')
      }
      const compaction = serviceOf(ctx, agent, 'compaction')
      const bridgeMode = compaction === undefined
      if (bridgeMode && settings.bridge === 'off') {
        throw new Error(
          'compact_context: 找不到 compaction 服务，且命令桥已关闭（bridge: off）。'
          + '桌面/Web profile 会把 compaction-basic 挂进 agent 预设作用域，'
          + '如果 agent 的作用域里也没有，说明该会话的预设没有挂压缩后端。',
        )
      }
      const dryRun = input.dry_run === true
      const measurement = meter.measure(session)
      const capacity = await readCapacity(ctx, agent, exec.signal)
      const autoPolicy = autoPolicyFor(ctx, compaction, routeOf(agent))
      // 命令桥走的是 `/compact`：不接受参数，保留量由 compaction 配置决定（实测≈0，几乎全压）。
      const keepTokens = bridgeMode
        ? 0
        : resolveKeepTokens(input.keep_tokens, capacity.window, measurement.totalTokens, settings)
      const plan = selectRange(session, measurement, keepTokens)
      const notes = []
      if (VERSION_NOTE !== '') notes.push(VERSION_NOTE)

      // 输出 schema 是整数标量，统一取整，避免浮点数让输出校验失败。
      const base = {
        mode: bridgeMode ? 'queued' : 'immediate',
        queued: false,
        dryRun,
        compacted: false,
        window: Math.round(capacity.window),
        autoThresholdTokens: Math.round(autoThreshold(capacity.window, capacity.reservedOutputTokens, autoPolicy)),
        currentTokens: Math.round(measurement.totalTokens),
        keepTokens: Math.round(keepTokens),
        foldedNodes: 0,
        foldedTokens: 0,
        keptNodes: measurement.nodes.length,
        keptTokens: Math.round(sumTokens(measurement.nodes)),
        estimatedAfterTokens: Math.round(measurement.totalTokens),
        afterTokens: 0,
        spillPath: '',
        skeletonPath: '',
        spillDirHint: bridgeMode ? resolveSpillDir(settings.spillDir) : '',
        memoryPath: '',
        wake: bridgeMode && settings.wake !== false,
        notes,
      }

      /**
       * 压缩**之前**把 agent 交给我们的记忆落盘。
       * 必须在折叠之前完成：折叠一旦发生，路径就只能靠这条存档本身流传下去。
       * @returns 存档绝对路径；没给 memory 或写入失败时返回空串。
       */
      const persistMemory = () => {
        const body = typeof input.memory === 'string' ? input.memory : ''
        if (body.trim().length === 0) return { path: '', indexPath: '' }
        try {
          const written = writeMemory({
            dir: resolveMemoryDir(settings.memoryDir, resolveSpillDir(settings.spillDir)),
            session,
            body,
            reason: typeof input.reason === 'string' ? input.reason.trim() : '',
          })
          return { path: written.path, indexPath: written.indexPath }
        } catch (error) {
          notes.push(`记忆存档写入失败（${messageOf(error)}）；请改用 write 自己保存，并把路径写进本轮正文。`)
          return { path: '', indexPath: '' }
        }
      }

      if (plan === null) {
        notes.push('没有可安全折叠的历史：保留尾部（或未闭合的 tool-pair）已经覆盖了整个 surface。')
        if (base.autoThresholdTokens > 0 && measurement.totalTokens < base.autoThresholdTokens) {
          notes.push(`当前占用还低于自动压缩触发线（${base.autoThresholdTokens}），本来不必压缩。`)
        }
        return base
      }

      // ── 命令桥：桌面 / Web profile 里取不到 compaction，改排到回合结束后执行 /compact ──
      if (bridgeMode) {
        const folded = {
          foldedNodes: plan.shadowedNodes,
          foldedTokens: Math.round(plan.shadowedTokens),
          keptNodes: plan.keptNodes,
          keptTokens: Math.round(plan.keptTokens),
          estimatedAfterTokens: Math.round(plan.keptTokens + 3500),
        }
        if (input.keep_tokens !== undefined && input.keep_tokens !== 0) {
          notes.push('命令桥走的是 /compact：它不接受 keep_tokens，这次会按 /compact 的默认策略（≈0，几乎全压）折叠。')
        }
        if (dryRun) {
          notes.push('这是预演：真压会在本回合结束后执行 /compact（retainTokens≈0，几乎全压）。')
          if (typeof input.memory === 'string' && input.memory.trim().length > 0) {
            notes.push('预演不写记忆存档；真压会在折叠前一刻把它落盘。')
          }
          return { ...base, ...folded }
        }
        // 记忆必须在排队**之前**落盘：这一轮结束后历史就被折走了，没有第二次机会。
        const memory = persistMemory()
        base.memoryPath = memory.path
        const reasonText = typeof input.reason === 'string' ? input.reason.trim() : ''
        const accepted = bridge.queue(agent, {
          reason: reasonText,
          spillDir: base.spillDirHint,
          spill: settings.spill,
          session,
          memoryPath: base.memoryPath,
        })
        if (!accepted.accepted) {
          notes.push('这个 agent 已经排过一次压缩，本次不重复排队（避免连压两次）；'
            + '上一次的排队仍在等待本回合结束，结束后会唤醒你。')
          // 仍要如实说"已排队"：这是"上一次的排队还在"，不是"无事可做"。
          return { ...base, ...folded, queued: true }
        }
        if (base.memoryPath.length > 0) {
          notes.push(`记忆已存档：${base.memoryPath}。建议把它也写进你这一轮的正文——`
            + '/compact 会保留压缩前最后一条 assistant 消息，正文里的路径一定活下来。')
          if (memory.indexPath.length > 0) notes.push(`记忆索引（按关键词翻旧存档）：${memory.indexPath}`)
        } else {
          notes.push('这次没有记忆存档：压缩后你只剩摘要。想留住关键结论，下次调用时带 memory 参数（插件会在折叠前落盘）。')
        }
        notes.push('已排到本回合结束后执行 /compact：下一轮开始时历史已被折叠成摘要，本轮看不到变化。')
        notes.push('不要在本轮继续塞长文档或长日志——压缩要等这一轮结束才发生。')
        if (settings.spill) {
          notes.push(`被折叠的原始事件会自动存档到 ${base.spillDirHint}（文件名 compact-<时间>-<会话>.jsonl，`
            + '同一前缀还有一份 .md 骨架誊本：一行一个事件、可安全 grep）。')
        }
        return { ...base, ...folded, queued: true }
      }

      const foldedFraction = measurement.totalTokens > 0 ? plan.shadowedTokens / measurement.totalTokens : 0
      if (foldedFraction > 0.8) {
        notes.push(`这次会折掉约 ${Math.round(foldedFraction * 100)}% 的历史；确认摘要能带走必要结论再真压。`)
      }
      if (base.autoThresholdTokens > 0 && measurement.totalTokens < base.autoThresholdTokens) {
        notes.push(
          `注意：当前占用 ${measurement.totalTokens} 低于自动触发线 ${base.autoThresholdTokens}，`
          + '这次是主动压缩，会一次性损失较多细节。',
        )
      }
      if (capacity.window === 0) {
        notes.push('拿不到模型窗口，保留量按当前占用的约 20% 估算。')
      }

      // 立即压模式：同样先落盘再折叠。回合没结束，所以不需要唤醒。
      const memory = persistMemory()
      const memoryPath = memory.path
      if (dryRun) {
        if (memoryPath.length > 0) notes.push('预演不写记忆存档；真压会先落盘。')
        return {
          ...base,
          foldedNodes: plan.shadowedNodes,
          foldedTokens: Math.round(plan.shadowedTokens),
          keptNodes: plan.keptNodes,
          keptTokens: Math.round(plan.keptTokens),
          estimatedAfterTokens: Math.round(plan.keptTokens + 3500),
          afterTokens: 0,
        }
      }
      if (memoryPath.length > 0) {
        notes.push(`记忆已存档：${memoryPath}。摘要漏掉的细节可以 read 它找回。`)
        if (memory.indexPath.length > 0) notes.push(`记忆索引（按关键词翻旧存档）：${memory.indexPath}`)
      } else {
        notes.push('这次没有记忆存档：折叠后只剩摘要，想留住关键结论请下次带 memory 参数。')
      }

      // 先登记"这次折叠是我发起的"：外部折叠补录监听（external.js）靠它区分来源，
      // 否则他会把这次自己的折叠再写一遍存档。失败时要撤销，见下面的 catch。
      const foldToken = settings.spill ? expectFold(session.id) : undefined
      let result
      try {
        result = await compaction.compactRegion(plan.start, plan.end, agent, exec.signal)
      } catch (error) {
        if (foldToken !== undefined) clearExpect(session.id, foldToken)
        throw classifyFailure(error)
      }
      // 事件在 `compactRegion` 内已经发出来了，登记通常已被消费；这里只是兜底，
      // 免得登记残留到 TTL 结束前把一次真实的外部折叠误判成自己人。
      if (foldToken !== undefined) clearExpect(session.id, foldToken)

      let afterTokens = 0
      try {
        afterTokens = meter.measure(session).totalTokens
      } catch (error) {
        notes.push(`压缩已成功，但复测失败：${messageOf(error)}`)
      }

      let spillPath = ''
      let skeletonPath = ''
      if (settings.spill) {
        try {
          const spilled = writeArchive({
            dir: resolveSpillDir(settings.spillDir),
            session,
            seqs: result.shadowedSeqs !== undefined ? result.shadowedSeqs : plan.shadowedSeqs,
            meta: {
              createdAt: new Date().toISOString(),
              reason: typeof input.reason === 'string' ? input.reason.trim() : '',
              shadowedTokens: result.shadowedTokenCount,
              start: result.shadowedRange && result.shadowedRange.start,
              end: result.shadowedRange && result.shadowedRange.end,
            },
            indexPath: indexPath(resolveMemoryDir(settings.memoryDir, resolveSpillDir(settings.spillDir))),
          })
          spillPath = spilled.rawPath
          skeletonPath = spilled.skeletonPath
          if (spilled.missing > 0) {
            notes.push(`存档里有 ${spilled.missing} 条事件已不在日志中，未能写入。`)
          }
          if (spilled.bytes > 32 * 1024 * 1024) {
            notes.push(`存档偏大（${Math.round(spilled.bytes / 1048576)} MB），只建议按需 grep，不要整份 read。`)
          }
          if (skeletonPath.length > 0) {
            notes.push(`骨架誊本（一行一个事件、可安全 grep）：${skeletonPath}；命中行的 @k 就是原始文件的第 k 行。`)
          }
        } catch (error) {
          notes.push(`存档失败（${messageOf(error)}）；原始事件仍在 append-only 日志里，但模型没有直达路径。`)
        }
      } else {
        notes.push('存档已在配置中关闭（spill: false）。')
      }

      // 顺手瘦身：新层刚写完，最近几层保留明文，更老的压成 .gz（失败不影响本次压缩）。
      if (settings.spill && settings.compressOldLayers) {
        try {
          const pruned = pruneArchives({
            dir: resolveSpillDir(settings.spillDir),
            keepRaw: settings.retainRawLayers,
            enabled: true,
          })
          if (pruned.compressed.length > 0) {
            notes.push(`老层瘦身：压掉了 ${pruned.compressed.length} 层原文（省 ${Math.round(pruned.savedBytes / 1048576)} MB）；`
              + `最近 ${settings.retainRawLayers} 层仍保留明文，更老的按需 gunzip 即可，内容一字不差。`)
          }
          if (pruned.failed.length > 0) {
            notes.push(`有 ${pruned.failed.length} 层没能压缩（原件已保留）：${pruned.failed.map(item => item.name).join(', ')}。`)
          }
        } catch {
          // 瘦身是维护动作，失败了不该影响压缩本身。
        }
      }

      return {
        ...base,
        compacted: true,
        memoryPath,
        foldedNodes: Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : plan.shadowedNodes,
        foldedTokens: Math.round(typeof result.shadowedTokenCount === 'number' ? result.shadowedTokenCount : plan.shadowedTokens),
        keptNodes: plan.keptNodes,
        keptTokens: Math.round(plan.keptTokens),
        estimatedAfterTokens: Math.round(plan.keptTokens + 3500),
        afterTokens: Math.round(afterTokens),
        spillPath,
        skeletonPath,
      }
    },
  }
}

/**
 * 每轮注入的「记忆自主权 + 压缩优先级」说明。
 *
 * 以前这里只陈述能力与机制，还写了「别拿它当省事手段」，和 `dsh-tool-usage` 的
 * act 行互相拉扯；实测 agent 因此总把「先答用户」排在压缩前面（2026-12-31 排查）。
 * 现在这里明确优先级，与 usage 的 watch / act 行同一套语义：
 * 到线后先调用 compact_context（带 memory）存档并压缩，再处理用户的新输入。
 * 措辞注意：这段文本每轮都随请求走（省的是日志噪音，不是 prompt token），
 * 所以不能太长，也不能把压缩说成无害——有损与缓存代价照实写，只是不拿它当拖延理由。
 * @param settings - 规整后的配置（用来算出记忆目录）。
 * @returns 一段常量文本。
 */
export function memoryBrief(settings) {
  const memoryDir = resolveMemoryDir(settings.memoryDir, resolveSpillDir(settings.spillDir))
  // spill 关掉时没有骨架誊本，这句不能照旧写（0.4.2 修：别对 agent 说没有的东西）。
  const archiveLine = settings.spill === false
    ? ['· 折叠不会删除原文：会话日志是 append-only 的，被折掉的事件仍在磁盘上，可用 grep/read 回查。']
    : [
        '· 折叠不会删除原文：会话日志是 append-only 的，每层还另有骨架誊本（一行一个事件、可安全 grep）；',
        '  要查细节先看索引定位到层，再 grep 骨架，`@k` 是原始文件第 k 行。',
      ]
  return [
    '[memory] 你可以自主管理长期记忆，不必等用户提醒：',
    '· 调 compact_context 时带 memory=<markdown>，插件会在折叠**之前**把它落盘并返回绝对路径（也可以用 write 自己写文件）。',
    '· DSH 会保留压缩前最后一条 assistant 消息——把存档路径写进你这一轮的正文，它一定活下来。',
    '· 你自己触发的压缩结束后会收到一条 [cache-resume] 消息：标明触发者（你自己 / 用户 / DSH 自动压缩）',
    '  并附存档路径；先 read 存档，再接着做没完成的事。',
    `· 旧记忆在 ${memoryDir}：index.md 是索引（上半是结论笔记，下半是每次折叠的「折叠层」表），先 grep 它。`,
    ...archiveLine,
    '· 压缩有代价（摘要必然有损、provider 缓存前缀会从折叠点失效），所以没到线不要无理由反复压；到线了就该压，这份代价不是拖延的理由。',
    '· 压缩的优先级不低于用户的新输入：水位到 watch 线后，只要用户的新输入不属于当前任务（上一任务可视为已闭环），或水位已过 act 线，',
    '  就先调 compact_context（带 memory，把用户的新需求写进“下一步第一动作”）存档并压缩，再处理用户输入；',
    '  不得先答用户或等下一轮，也不要等用户提醒（用户明确说“先别压缩”时除外）。',
  ].join('\n')
}

/** 默认配置下的说明文本（供测试/外部引用）。 */
export const MEMORY_BRIEF = memoryBrief({ memoryDir: '', spillDir: '' })

/**
 * 注册「记忆自主权」说明为运行时上下文。
 * @param ctx - 插件上下文。
 * @param service - systemPrompt 服务。
 * @param settings - 规整后的配置。
 */
function registerBrief(ctx, service, settings) {
  if (service === undefined || typeof service.context !== 'function') return
  const text = memoryBrief(settings)
  try {
    service.context({
      name: 'compact:memory',
      order: 30,
      text: () => text,
    })
  } catch {
    // systemPrompt 拒绝注册（例如同名冲突）时不阻断工具。
  }
}

/**
 * 注册「上次压缩的后续状态」为运行时上下文。
 *
 * 只在**有事要说**的时候才出文本（正常情况返回空串），所以稳态下不占上下文。
 * 覆盖两种事实：
 *   · 唤醒投递失败 —— 否则 agent 会"以为自己会被叫醒"，停在原地比没这功能更糟；
 *   · 排队中断（进程重启/插件卸载/超时）—— 否则 agent 会带着"我刚压过"的错误认知继续。
 * @param ctx - 插件上下文。
 * @param service - systemPrompt 服务。
 * @param settings - 规整后的配置。
 */
function registerStateSection(ctx, service, settings) {
  if (service === undefined || typeof service.context !== 'function') return
  try {
    service.context({
      name: 'compact:state',
      order: 31,
      text: (context) => {
        try {
          const agent = context && context.agent
          if (agent === undefined || agent === null || agent.session === undefined) return ''
          const sessionId = String(agent.session.id ?? '')
          const dir = resolveSpillDir(settings.spillDir)
          const state = readState(dir)
          const lines = []
          const failure = state.wakeFailure
          if (failure !== null && failure.sessionId === sessionId && isFresh(failure.at, 48)) {
            lines.push(`[compact] 上一次压缩后的自动唤醒没有确认成功（${failure.at}：${failure.reason || '未知原因'}）。`)
            lines.push('如果本轮前面没有出现过 [cache-resume] 唤醒消息，就当作它没生效——自行继续之前的工作；'
              + (failure.memoryPath ? `记忆存档在 ${failure.memoryPath}。` : '需要时再调一次 compact_context。'))
          }
          const orphan = state.orphans.find(item => item.sessionId === sessionId && isFresh(item.at, 24))
          if (orphan !== undefined) {
            lines.push(`[compact] 上一次排队的压缩没有执行（${orphan.at} 排队，${orphan.reason || '进程中断'}），历史没有被压缩。`)
            lines.push('需要的话再调一次 compact_context。')
          }
          return lines.join('\n')
        } catch {
          return ''
        }
      },
    })
  } catch {
    // 注册失败不阻断工具。
  }
}

/**
 * 插件入口：注册 `compact_context` 一个工具，并按配置注入记忆说明。
 * @param ctx - host 上下文。
 * @param config - Loader 配置（可省略）。
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  const bridge = createBridge(ctx, settings)
  ctx.tools.register(createTool(ctx, settings, bridge))
  // 外部折叠（手敲 /compact、DSH 到线自动压）也要进折叠层表，否则表会出现层号断档。
  // 监听挂在根作用域；它随插件的 cordis scope 一起回收，不需要手动摘（与命令桥的
  // `agent/status` 监听同一个规矩：谁注册在 ctx 上，谁跟着 ctx 走）。
  createExternalFoldWatcher(ctx, settings, createLogger(ctx, 'tool-compact external'))
  // 给"这个功能出现之前就存在"的档案补上目录行（只读每份文件的首行，很便宜）。
  try {
    ensureIndex({
      dir: resolveSpillDir(settings.spillDir),
      indexPath: indexPath(resolveMemoryDir(settings.memoryDir, resolveSpillDir(settings.spillDir))),
    })
  } catch {
    // 索引补录失败不该影响工具注册。
  }
  // 启动时扫一遍老层：只压「已在层表里」的层不方便判断，改成按层数保留——
  // 最近 retainRawLayers 层不动，更老的压成 .gz（带解压校验，失败保留原件）。
  if (settings.compressOldLayers) {
    try {
      pruneArchives({
        dir: resolveSpillDir(settings.spillDir),
        keepRaw: settings.retainRawLayers,
        enabled: true,
      })
    } catch {
      // 瘦身失败不该影响工具注册。
    }
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (scope) => {
      if (settings.announce) registerBrief(ctx, scope.systemPrompt, settings)
      registerStateSection(ctx, scope.systemPrompt, settings)
    })
  } else if (typeof ctx.get === 'function') {
    const service = ctx.get('systemPrompt')
    if (settings.announce) registerBrief(ctx, service, settings)
    registerStateSection(ctx, service, settings)
  }
}

export { createTool, normalizeConfig }
