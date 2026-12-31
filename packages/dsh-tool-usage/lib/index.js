/**
 * dsh-tool-usage —— 让 agent 第一次能看见自己的上下文用量。
 *
 * 设计约束（写死在代码里，别在实现时跑偏）：
 *   · **healthy 段只给数字；进危险区后必须给出流程要求**（2026-12-31 起）。早先版本的
 *     "段位只是事实、不替 agent 决策"实测会被反复拖延：agent 总把"先答用户"排在压缩前面，
 *     水位到了 46%+ 仍不调 compact_context。现在 watch / act 段的注入行与 notes 明确：
 *     压缩优先级不低于用户新输入，先调 compact_context 存档并压缩，再处理新输入。
 *   · **一件事两种粒度**：每轮注入一行极简水位（离散化后很少变化 → DSH 的
 *     runtime-context 在文本不变时根本不发新快照，几乎零成本）；细节只在工具里给全量。
 *   · **换窗口也不坏**：阈值一律「绝对上限与窗口比例取小」，第三项再钳到自动压缩线的 85%。
 *   · **不预测未来**：只报"还剩多少到报警线"，不试图估计下一步会吃多少 token——
 *     那个判断的复杂度会反噬工作本身。
 *
 * 依赖都是在主机平面的核心服务（`tokenMeter` / `systemPrompt` / `llm`），
 * 桌面 profile 里同样可用；本文件不导入任何 `@deepseek-ai/*`。
 * @module dsh-tool-usage
 */

import {
  autoPolicyOf, bandOf, formatContextLine, quantizeHeadroom, quantizePercent, shortTokens, thresholdsForTier, TIERS,
  TIER_IDS, tierEntryFor, DEFAULT_TIER,
} from './bands.js'
import { loadVersions, versionNote } from './version.js'

/** 运行版本的说明行；模块加载时读一次（构建信息不会在进程内变化）。 */
const VERSION_NOTE = versionNote(loadVersions(import.meta.url))

/** 插件标识，与 package.json 的 name 一致。 */
export const name = 'dsh-tool-usage'

/**
 * `tools` 全局必有；`systemPrompt` 用 `ctx.inject` 可选挂载（挂不上工具栏照样工作）。
 */
export const inject = ['tools']

/** 配置默认值。 */
const DEFAULTS = {
  /** 是否注入每轮一行的水位（false = 纯工具模式）。 */
  inject: true,
  /** 写死窗口；0 表示从 llm 解析。 */
  window: 0,
  /** 写死输出预留；仅与 window 一起用。 */
  reservedOutput: 0,
  /** 档位：high / medium / low；空串表示按模型 id 自动识别。 */
  tier: '',
  /** 观察线绝对上限；0 表示跟随档位。 */
  absoluteWatch: 0,
  /** 报警线绝对上限；0 表示跟随档位。 */
  absoluteAct: 0,
  /** 观察线的窗口比例；0 表示跟随档位。 */
  watchRatio: 0,
  /** 报警线的窗口比例；0 表示跟随档位。 */
  actRatio: 0,
  /** 工具默认返回多少个最占地方的节点。 */
  topN: 5,
  /** 注入行百分比的量化台阶。 */
  percentStep: 5,
  /** 注入行剩余空间的量化台阶。 */
  headroomStep: 25000,
}

/** 解析窗口失败后的冷却时间，避免每次渲染都去打 llm。 */
const FAILURE_COOLDOWN_MS = 60000

/** 路由 → 容量缓存。 */
const capacityCache = new Map()
/** 路由 → 上次失败时刻。 */
const failureAt = new Map()
/** 正在解析的路由。 */
const pending = new Set()

/**
 * 取一个服务：先查 agent 作用域，再退回插件自己的（全局）上下文。
 * @param ctx - 插件上下文。
 * @param agent - 调用方 agent。
 * @param serviceName - 服务名。
 * @returns 服务实例或 undefined。
 */
function serviceOf(ctx, agent, serviceName) {
  const scoped = agent === undefined || agent === null ? undefined : agent.ctx
  if (scoped !== undefined && scoped !== null && typeof scoped.get === 'function') {
    const found = scoped.get(serviceName)
    if (found !== undefined) return found
  }
  return typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined
}

/**
 * 拿不到 compaction 服务时判断 DSH 是 0.4+ 还是 0.2.x：0.4 的 `profileContext` 带
 * `runtimeVersion`，0.2 没有这个字段。判不出来返回 undefined。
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
    // profileContext 不可用不阻断报数。
  }
  return undefined
}

/**
 * 当前路由的自动压缩策略：优先读 compaction 服务解析后的配置（0.2 与 0.4 字段形状不同），
 * 服务取不到时用 profileContext.runtimeVersion 判版本，再判不出来留给 autoThreshold 按 0.2 兜底。
 * @param ctx - 插件上下文。
 * @param agent - 调用方 agent。
 * @returns 策略对象或 undefined。
 */
function autoPolicyFor(ctx, agent) {
  let service
  try {
    service = serviceOf(ctx, agent, 'compaction')
  } catch {
    service = undefined
  }
  const policy = autoPolicyOf(service !== undefined && service !== null ? service.config : undefined, routeOf(agent))
  if (policy !== undefined) return policy
  const modern = modernRuntime(ctx)
  return modern === undefined ? undefined : {
    modern,
    thresholdRatio: modern ? 0.9 : 0.8,
    headroomTokens: modern ? 32768 : 65536,
    autoEnabled: true,
  }
}

/**
 * 某个工具在「这个 agent 眼里」是否存在。
 *
 * 用途只有一处：报警带上那句"压缩怎么走"的提示要看 `compact_context` 在不在。
 * `tools.get(name, scope)` 里 scope 传 agent —— 视图是「全局 ∪ 该作用域」，被 restrict 掉才算不可见。
 * 任何一步取不到或抛错都按"没有"处理（宁可少说一句，也不谎称能用）。
 * @param ctx - 插件上下文。
 * @param agent - 调用方 agent。
 * @param toolName - 工具名。
 * @returns 是否可见。
 */
export function hasToolVisible(ctx, agent, toolName) {
  const tools = serviceOf(ctx, agent, 'tools')
  if (tools === undefined || tools === null || typeof tools.get !== 'function') return false
  try {
    if (tools.get(toolName, agent) !== undefined) return true
  } catch {
    // 下面再试一次不带 scope 的全局视图。
  }
  try {
    return tools.get(toolName) !== undefined
  } catch {
    return false
  }
}

/**
 * 报警带上那条「这场压缩怎么走」的提示。
 *
 * 三条路：① agent 自己能拿到 `compaction` 服务（headless/TUI）→ 不提示，直接压；
 * ② 拿不到服务但 `compact_context` 可见（桌面/Web profile，dsh-tool-compact 0.2+ 的命令桥）→
 *   工具可用，只是压缩排到回合结束、agent 空闲之后执行，完成后会唤醒自己；
 * ③ 两者都没有 → 只能用户手敲 `/compact`。
 *
 * 措辞的教训（2026-11-23）：这条提示以前只写「只能由用户执行 /compact（或等命令桥方案）」，
 * 写于命令桥存在之前。实测有会话里的 agent 据此断定「我这个会话里 compact_context 调不动」，
 * 于是明明工具就在工具表里、一次都没调（`session-6e991b9a`，详见 dsh-tool-compact 的坑 15）。
 * 所以现在按实际能力分辨，不再让一句过期的提示替 agent 做决定。
 * @param options - 两个事实。
 * @param options.compactionAvailable - agent 是否拿得到 `compaction` 服务。
 * @param options.bridgeAvailable - `compact_context` 是否在工具表里。
 * @returns 要追加的提示；第一条路返回 undefined。
 */
export function compactionNote({ compactionAvailable, bridgeAvailable }) {
  if (compactionAvailable) return undefined
  if (bridgeAvailable) {
    return '本 profile 里 agent 直接取不到 `compaction` 服务（预设 isolate realm），但 `compact_context` 可用：它走命令桥，'
      + '调用后结束本轮，插件在回合结束后替你执行 `/compact`（这条路径不吃 keep_tokens，默认几乎全压），压缩完成后会唤醒你；'
      + '唤醒后再处理用户的新需求——不要把新需求放在压缩之前，也不要在排队后继续塞长内容。'
  }
  return '本 profile 里 agent 取不到 `compaction` 服务，也没有 `compact_context` 这个工具：这次压缩只能由用户执行 /compact。'
}

/**
 * 「为什么这条线画在这儿」——只在观察带 / 报警带追加，健康带不打扰。
 *
 * 前几版只给动作（"到线了，去存档再压"），从不说线为什么在这儿。实测后果：
 * 会话 `6e991b9a` 的 agent 看到 52%（离 DSH 自动压缩线 678K 还有 15 万）就自洽地决定不压，
 * 因为它不知道线是从"长上下文几时开始变差"反推出来的。
 *
 * 数字也会漂：0.1.2 按社区经验写 350K / 450K，2026-12-02 用下来发现偏乐观，
 * 实测校准到 320K / 420K（320K 起能察觉退化，420K 之后开始大面积改错）。
 * 所以这段文字里所有数字都按当前窗口算，不写死。
 * @param bands - 三条线（tokens）。
 * @returns 一段中文提示。
 */
export function bandRationale({ watchAtTokens, actAtTokens, autoThresholdTokens, rotPointTokens = 380000 }) {
  const k = (tokens) => `${Math.round(tokens / 1000)}K`
  const rot = k(rotPointTokens)
  const lead =
    autoThresholdTokens > actAtTokens
      ? `，比 DSH 自动压缩线（${k(autoThresholdTokens)}）早约 ${k(autoThresholdTokens - actAtTokens)}`
      : '（本窗口下 DSH 自动压缩线不比它远，这条线由窗口比例或自动线决定）'
  return (
    `线为什么画在这儿：这一档的模型，上下文约 ${rot} 起就开始"腐烂"（远处的细节变模糊、指令跟随变松、` +
    '重复与跑偏变多），越过腐烂点后急剧恶化——会开始大面积改错代码、引入 bug。' +
    `本窗口按比例折成 ${k(watchAtTokens)} / ${k(actAtTokens)} 两条线${lead}` +
    '——等到自动线才压，就让腐烂区间的输出决定了后面所有活儿的底稿。' +
    '（社区观测 + 本项目实测，非官方指标；换模型或版本会漂移）'
  )
}

/**
 * 规整 Loader 传来的配置：类型不符就用默认值。
 * @param config - 原始配置。
 * @returns 规整后的配置。
 */
function normalizeConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const pick = (key) => (typeof source[key] === typeof DEFAULTS[key] ? source[key] : DEFAULTS[key])
  const tier = typeof source.tier === 'string' && TIER_IDS.includes(source.tier) ? source.tier : DEFAULTS.tier
  return {
    inject: pick('inject'),
    window: pick('window'),
    reservedOutput: pick('reservedOutput'),
    tier,
    absoluteWatch: pick('absoluteWatch'),
    absoluteAct: pick('absoluteAct'),
    watchRatio: pick('watchRatio'),
    actRatio: pick('actRatio'),
    topN: pick('topN'),
    percentStep: pick('percentStep'),
    headroomStep: pick('headroomStep'),
  }
}

/**
 * 解析 agent 当前模型路由。
 *
 * DSH 0.2.1 起，会话可以用 `agent.model.select()` 持久记录模型选择；
 * `agent.options.provider/model` 只是「还没有选择或请求记录」时的回退值。
 * 所以 0.2.2 上必须优先读 `agent.model.current()`，否则用户中途换模型后，
 * 水位仍按启动时的默认模型算档位。0.2.0-rc.2 没有 `agent.model`，自然走回退。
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
      // 投影不可用时退回 options，报数不因读路由失败而中断。
    }
  }
  return { provider: options.provider, model: options.model }
}

/**
 * 这次用哪一档，以及为什么。
 *
 * 优先级：配置里写死的 tier > 按模型 id 查表 > 保守默认（medium）。
 * 走保守默认的理由是不对称性：早压只损失一点上下文，晚压会让模型在腐烂的上下文里做错事。
 * @param agent - 调用方 agent（读当前模型路由）。
 * @param config - 规整后的配置。
 * @returns `{ tier, source, model, provider, matched }`。
 */
export function resolveTier(agent, config) {
  const route = routeOf(agent)
  const model = typeof route.model === 'string' ? route.model : ''
  const provider = typeof route.provider === 'string' ? route.provider : ''
  if (config !== undefined && config !== null && config.tier !== '' && config.tier !== undefined) {
    return { tier: config.tier, source: 'config', model, provider, matched: null }
  }
  const entry = tierEntryFor(model, provider)
  return {
    tier: entry.tier,
    source: entry.matched === null ? 'default' : 'model',
    model,
    provider,
    matched: entry.matched,
  }
}

/**
 * 「这一档是怎么来的」——附在 `context_usage` 的 notes 里，让朋友一眼看懂自己处在哪一档。
 * @param view - {@link resolveTier} 的返回值。
 * @returns 一行中文说明。
 */
export function tierNote(view) {
  const spec = TIERS[view.tier] ?? TIERS[DEFAULT_TIER]
  const ratios = `${spec.watchRatio.toFixed(2)} / ${spec.actRatio.toFixed(2)}`
  const origin =
    view.source === 'config'
      ? '插件配置指定'
      : view.source === 'model'
        ? `按模型 ${view.model} 识别，命中 ${view.matched}`
        : `模型 ${view.model.length > 0 ? view.model : '(未知)'} 未收录，按保守默认`
  return `档位 ${view.tier}（${origin}）· 比例 ${ratios} · 该档腐烂点约 ${Math.round(spec.rotPointTokens / 1000)}K。`
    + '想换档：插件配置里写 tier: high|medium|low；想精调：覆盖 absoluteWatch / absoluteAct / watchRatio / actRatio。'
}

/** 组装 thresholds 的覆盖项：只传用户显式写了的，其余交给档位。 */
function bandOverrides(config) {
  const overrides = {}
  if (config.absoluteWatch > 0) overrides.absoluteWatch = config.absoluteWatch
  if (config.absoluteAct > 0) overrides.absoluteAct = config.absoluteAct
  if (config.watchRatio > 0) overrides.watchRatio = config.watchRatio
  if (config.actRatio > 0) overrides.actRatio = config.actRatio
  return overrides
}

/** 一个 agent 的路线键（provider/model）。 */
function routeKey(agent) {
  const route = routeOf(agent)
  return `${String(route.provider ?? '?')}/${String(route.model ?? '?')}`
}

/**
 * 解析窗口与输出预留；失败返回 undefined。
 * @param ctx - 插件上下文。
 * @param agent - 调用方 agent。
 * @param signal - 取消信号。
 * @param config - 插件配置（可写死 window）。
 * @returns `{ window, reservedOutputTokens }` 或 undefined。
 */
async function resolveCapacity(ctx, agent, signal, config) {
  if (config.window > 0) {
    return { window: config.window, reservedOutputTokens: config.reservedOutput > 0 ? config.reservedOutput : 0 }
  }
  const llm = serviceOf(ctx, agent, 'llm')
  const options = (agent && agent.options) || {}
  const { provider, model } = routeOf(agent)
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return undefined
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  try {
    const info = await llm.resolveModelInfo(provider, model, signal)
    const context = info && info.context
    const window = context && typeof context.contextWindow === 'number' ? context.contextWindow : 0
    if (!(window > 0)) return undefined
    const reserved = typeof options.maxTokens === 'number'
      ? options.maxTokens
      : (info && typeof info.defaultMaxTokens === 'number' ? info.defaultMaxTokens : 0)
    return { window, reservedOutputTokens: reserved }
  } catch {
    return undefined
  }
}

/**
 * 同步取容量：命中缓存直接返回，未命中则发起一次后台解析（本轮先不出行）。
 * @param ctx - 插件上下文。
 * @param agent - 当前 agent。
 * @param config - 插件配置。
 * @returns 容量或 undefined。
 */
function capacitySync(ctx, agent, config) {
  if (config.window > 0) {
    return { window: config.window, reservedOutputTokens: config.reservedOutput > 0 ? config.reservedOutput : 0 }
  }
  const key = routeKey(agent)
  const hit = capacityCache.get(key)
  if (hit !== undefined) return hit
  const failed = failureAt.get(key)
  if (failed !== undefined && Date.now() - failed < FAILURE_COOLDOWN_MS) return undefined
  if (pending.has(key)) return undefined
  pending.add(key)
  void resolveCapacity(ctx, agent, undefined, config)
    .then((value) => {
      if (value === undefined) failureAt.set(key, Date.now())
      else { capacityCache.set(key, value); failureAt.delete(key) }
    })
    .catch(() => { failureAt.set(key, Date.now()) })
    .finally(() => { pending.delete(key) })
  return undefined
}

/**
 * 异步取容量：工具里用，直接等结果。
 * @param ctx - 插件上下文。
 * @param agent - 调用方 agent。
 * @param signal - 取消信号。
 * @param config - 插件配置。
 * @returns 容量或 undefined。
 */
async function capacityAsync(ctx, agent, signal, config) {
  if (config.window > 0) {
    return { window: config.window, reservedOutputTokens: config.reservedOutput > 0 ? config.reservedOutput : 0 }
  }
  const key = routeKey(agent)
  const hit = capacityCache.get(key)
  if (hit !== undefined) return hit
  const value = await resolveCapacity(ctx, agent, signal, config)
  if (value === undefined) failureAt.set(key, Date.now())
  else { capacityCache.set(key, value); failureAt.delete(key) }
  return value
}

/** 从一个会话事件猜节点的种类（尽量用人能读懂的名字）。 */
function kindOf(event) {
  if (event === null || event === undefined) return 'unknown'
  const source = event.data && event.data.message && event.data.message.source
  const sourceKind = source && typeof source.kind === 'string' ? source.kind : undefined
  if (sourceKind === 'compaction') return 'checkpoint'
  if (sourceKind === 'runtime-context') return 'runtime'
  switch (event.type) {
    case 'user/message': return 'user'
    case 'assistant/message': return 'assistant'
    case 'tool/result': return 'tool-result'
    case 'tool/call': return 'tool-call'
    case 'system/message': return 'system'
    case 'developer/message': return 'developer'
    default: return String(event.type)
  }
}

/** 取一个事件的文本预览（只取 text 块）。 */
function previewOf(event, limit = 60) {
  const message = event && event.data && event.data.message
  const content = message && message.content
  if (!Array.isArray(content)) return ''
  const text = content
    .filter(block => block && block.type === 'text')
    .map(block => block.text || '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** 安全地按 seq 取事件。 */
function eventAt(session, seq) {
  try {
    return typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
  } catch {
    return undefined
  }
}

/**
 * 最占地方的 N 个节点。
 * @param session - 会话。
 * @param measurement - tokenMeter 的测量结果。
 * @param limit - 取几个。
 * @returns `[{ seq, kind, tokens, preview }]`。
 */
function topNodes(session, measurement, limit) {
  return [...measurement.nodes]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, limit)
    .map((node) => {
      const event = eventAt(session, node.seq)
      return {
        seq: Math.round(node.seq),
        kind: kindOf(event),
        tokens: Math.round(node.tokens),
        preview: previewOf(event),
      }
    })
}

/**
 * 按种类汇总 token。
 * @param session - 会话。
 * @param measurement - 测量结果。
 * @returns `[{ kind, tokens }]`，按 token 降序。
 */
function tokensByKind(session, measurement) {
  const totals = new Map()
  for (const node of measurement.nodes) {
    const kind = kindOf(eventAt(session, node.seq))
    totals.set(kind, (totals.get(kind) || 0) + node.tokens)
  }
  return [...totals.entries()]
    .map(([kind, tokens]) => ({ kind, tokens: Math.round(tokens) }))
    .sort((a, b) => b.tokens - a.tokens)
}

/** 输出契约：全部扁平标量与简单数组，避免校验踩坑。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'band', 'surfaceTokens', 'window', 'ratioPct',
    'watchAtTokens', 'actAtTokens', 'headroomToAct',
    'autoThresholdTokens', 'headroomToAuto',
    'topSegments', 'byType', 'injectedLine', 'notes',
  ],
  properties: {
    band: { type: 'string', enum: ['healthy', 'watch', 'act'] },
    surfaceTokens: { type: 'integer' },
    window: { type: 'integer' },
    ratioPct: { type: 'integer' },
    watchAtTokens: { type: 'integer' },
    actAtTokens: { type: 'integer' },
    headroomToAct: { type: 'integer' },
    autoThresholdTokens: { type: 'integer' },
    headroomToAuto: { type: 'integer' },
    topSegments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['seq', 'kind', 'tokens', 'preview'],
        properties: {
          seq: { type: 'integer' },
          kind: { type: 'string' },
          tokens: { type: 'integer' },
          preview: { type: 'string' },
        },
      },
    },
    byType: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'tokens'],
        properties: {
          kind: { type: 'string' },
          tokens: { type: 'integer' },
        },
      },
    },
    injectedLine: { type: 'string' },
    notes: { type: 'array', items: { type: 'string' } },
  },
}

/** 段位的中文名，供渲染用。 */
const BAND_LABELS = { healthy: '健康', watch: '观察带', act: '报警' }

/**
 * 结果渲染。
 * @param _args - 工具入参（未用）。
 * @param value - 工具输出。
 * @returns 一个 text 内容块。
 */
function renderUsage(_args, value) {
  const lines = []
  if (!(value.window > 0)) {
    // 窗口解析失败时的降级渲染：只报占用，不编造水位。
    lines.push(`上下文 ${value.surfaceTokens} tokens · 窗口未知，三段水位不可用`)
  } else {
    lines.push(
      `上下文 ${value.surfaceTokens} tokens / 窗口 ${value.window}（约 ${value.ratioPct}%）· ${BAND_LABELS[value.band] || value.band}`,
    )
    lines.push(
      `观察线 ${value.watchAtTokens} · 报警线 ${value.actAtTokens} · 距报警线 ${value.headroomToAct}；`
      + (value.autoThresholdTokens > 0
        ? `DSH 自动压缩线 ${value.autoThresholdTokens}（距它 ${value.headroomToAuto}）`
        : 'DSH 自动压缩线在当前窗口下不会触发（窗口太小或输出预留过大）'),
    )
  }
  if (value.topSegments.length > 0) {
    const parts = value.topSegments.map(segment =>
      `#${segment.seq} ${segment.kind} ${segment.tokens}${segment.preview ? ` 「${segment.preview}」` : ''}`)
    lines.push(`最占地方：${parts.join('；')}`)
  }
  if (value.byType.length > 0) {
    lines.push(`按类型：${value.byType.map(entry => `${entry.kind} ${entry.tokens}`).join(' / ')}`)
  }
  for (const note of value.notes) lines.push(`· ${note}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 构造工具定义（手写对象，形状与 defineTool 的编译结果一致）。
 * @param ctx - 插件上下文。
 * @param config - 规整后的配置。
 * @returns 可直接交给 `ctx.tools.register()` 的定义。
 */
export function createTool(ctx, config) {
  return {
    name: 'context_usage',
    description: [
      'Report this agent\'s own context usage against three bands (healthy / watch / act).',
      'Returns surface tokens, the model window, three thresholds, headroom to each line,',
      'the biggest surface nodes (seq / kind / tokens / preview) and per-kind totals.',
      'The runtime context line and the per-band notes state the required workflow; this tool',
      'reports the numbers behind them. Use it when you are about to start a large read, dump a',
      'long log, fetch a big page, or want exact numbers before deciding to compact.',
      'Priority rule for the watch and act bands: compaction is not lower priority than a new user',
      'message. In the watch band, a new user request that does not continue the current task (the',
      'previous task can be treated as closed) is the closure point — call compact_context first',
      '(with memory), then handle the request. Past the act line, always compact first unless the',
      'user explicitly says not to. Compaction is lossy and invalidates the provider cached prefix;',
      'that is why the bands exist, not a reason to skip compaction once a line is crossed.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        top_n: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'How many of the biggest surface nodes to list. Defaults to 5.',
        },
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderUsage },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      const agent = exec.agent
      if (agent === undefined || agent === null || agent.session === undefined) {
        throw new Error('context_usage: 需要一个所属的 agent 会话')
      }
      const meter = serviceOf(ctx, agent, 'tokenMeter')
      if (meter === undefined) {
        throw new Error('context_usage: tokenMeter 不可用（本 profile 没有挂 @deepseek-ai/dsh-token-meter）')
      }
      const tierView = resolveTier(agent, config)
      const tierSpec = TIERS[tierView.tier] ?? TIERS[DEFAULT_TIER]
      const capacity = await capacityAsync(ctx, agent, exec.signal, config)
      const measurement = meter.measure(agent.session)
      const surfaceTokens = Math.round(measurement.totalTokens)
      const requested = Number.isInteger(input.top_n) ? input.top_n : config.topN
      const topN = Math.max(1, Math.min(20, requested))
      const notes = []
      notes.push('估价口径：4 字符/token 的固定启发式，中文通常低估 1.2–1.7 倍；总量里含工具 schema 的估价。')
      // 拿不到窗口不报错：占用统计仍然有用，只是三段水位算不出来。报错会把 agent 卡死在那里。
      if (capacity === undefined) {
        notes.push('⚠ 拿不到当前模型的上下文窗口（llm.resolveModelInfo 没给出 context.contextWindow）。'
          + '三段水位因此不可用，下面只有占用统计，别拿它当水位用。'
          + '修法：在这个 profile 的插件配置里写死 window（可选 reservedOutput）后重启。')
        notes.push(tierNote(tierView))
        if (VERSION_NOTE !== '') notes.push(VERSION_NOTE)
        return {
          band: 'healthy',
          surfaceTokens,
          window: 0,
          ratioPct: 0,
          watchAtTokens: 0,
          actAtTokens: 0,
          headroomToAct: 0,
          autoThresholdTokens: 0,
          headroomToAuto: 0,
          topSegments: topNodes(agent.session, measurement, topN),
          byType: tokensByKind(agent.session, measurement),
          injectedLine: '',
          notes,
        }
      }
      const autoPolicy = autoPolicyFor(ctx, agent)
      const bands = thresholdsForTier(
        capacity.window, capacity.reservedOutputTokens, tierView.tier, bandOverrides(config), autoPolicy,
      )
      const band = bandOf(surfaceTokens, bands)
      const headroomToAct = Math.max(0, Math.round(bands.actAtTokens - surfaceTokens))
      const headroomToAuto = Math.max(0, Math.round(bands.autoThresholdTokens - surfaceTokens))
      if (band === 'watch') {
        notes.push(`观察带（已过 ${shortTokens(bands.watchAtTokens)}）：从现在起进入危险区。**用户的新输入如果不属于当前任务**`
          + '（上一任务可视为已闭环），就把它当作最合适的压缩点：先调用 compact_context（带 memory，'
          + '把用户的新需求记成下一步第一动作）存档并压缩，再处理新输入（返回 queued 就结束本轮，等唤醒后再处理）；不要等用户提醒，'
          + '也不要先答用户或等下一轮。当前任务内部的自然闭环点同样要压；'
          + `跳过闭环点继续做，万一到 ${shortTokens(bands.actAtTokens)} 还没等来新的闭环点，`
          + '就只能在"强行打断任务"和"拖着腐烂的上下文低效工作"之间二选一。')
      }
      if (band === 'act') {
        notes.push(`已过 ${shortTokens(bands.actAtTokens)} 报警线：**立即**按固定清单存档记忆`
          + '（目标 / 已定决策 / 未完成项 / 关键路径与坑 / 下一步第一动作，含用户刚提的新需求），'
          + '然后调用 compact_context 压缩。用户的新输入不高于压缩优先级（用户明确说先别压除外）：'
          + '不得先答用户或等下一轮；若返回 queued，就结束本轮等唤醒。'
          + '这个量级上腐烂已经很严重——会开始大面积改错代码、引入 bug，'
          + '继续做下去的损失已经大于打断任务的损失。')
      }
      // 到了要判断"压不压"的时候才解释线的来历；健康带不打扰。
      if (band === 'watch' || band === 'act') {
        notes.push(bandRationale({ ...bands, rotPointTokens: tierSpec.rotPointTokens }))
      }
      notes.push(tierNote(tierView))
      if (VERSION_NOTE !== '') notes.push(VERSION_NOTE)
      if (band === 'act' && serviceOf(ctx, agent, 'compaction') === undefined) {
        const note = compactionNote({
          compactionAvailable: false,
          bridgeAvailable: hasToolVisible(ctx, agent, 'compact_context'),
        })
        if (note !== undefined) notes.push(note)
      }
      const injectedLine = formatContextLine(
        { band, surfaceTokens, window: capacity.window, headroomToAct },
        { percentStep: config.percentStep, headroomStep: config.headroomStep },
      )
      return {
        band,
        surfaceTokens,
        window: Math.round(capacity.window),
        ratioPct: Math.round((surfaceTokens / capacity.window) * 100),
        watchAtTokens: Math.round(bands.watchAtTokens),
        actAtTokens: Math.round(bands.actAtTokens),
        headroomToAct,
        autoThresholdTokens: Math.round(bands.autoThresholdTokens),
        headroomToAuto,
        topSegments: topNodes(agent.session, measurement, topN),
        byType: tokensByKind(agent.session, measurement),
        injectedLine,
        notes,
      }
    },
  }
}

/**
 * 注册每轮一行的运行时上下文。
 * @param ctx - 插件上下文。
 * @param service - systemPrompt 服务。
 * @param config - 规整后的配置。
 */
function registerSection(ctx, service, config) {
  if (!config.inject || service === undefined || typeof service.context !== 'function') return
  try {
    service.context({
      name: 'usage:context',
      order: 20,
      text: (context) => {
        try {
          const agent = context && context.agent
          if (agent === undefined || agent === null || agent.session === undefined) return ''
          const capacity = capacitySync(ctx, agent, config)
          if (capacity === undefined) return ''
          const meter = serviceOf(ctx, agent, 'tokenMeter')
          if (meter === undefined) return ''
          const measurement = meter.measure(agent.session)
          const tierView = resolveTier(agent, config)
          const bands = thresholdsForTier(
            capacity.window, capacity.reservedOutputTokens, tierView.tier, bandOverrides(config), autoPolicyFor(ctx, agent),
          )
          const surfaceTokens = Math.round(measurement.totalTokens)
          // 会话刚开始时计价还是 0（DSH 在首次组装时尚未把本轮消息计价），这一轮就不出行。
          if (!(surfaceTokens > 0)) return ''
          return formatContextLine(
            {
              band: bandOf(surfaceTokens, bands),
              surfaceTokens,
              window: capacity.window,
              headroomToAct: Math.max(0, bands.actAtTokens - surfaceTokens),
            },
            { percentStep: config.percentStep, headroomStep: config.headroomStep },
          )
        } catch {
          return ''
        }
      },
    })
  } catch {
    // systemPrompt 拒绝注册（例如同名冲突）时不阻断工具。
  }
}

/**
 * 插件入口。
 * @param ctx - 插件上下文。
 * @param rawConfig - Loader 传入的配置。
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  ctx.tools.register(createTool(ctx, config))
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (scope) => registerSection(ctx, scope.systemPrompt, config))
  } else if (typeof ctx.get === 'function') {
    registerSection(ctx, ctx.get('systemPrompt'), config)
  }
}
