/**
 * 三段水位（healthy / watch / act）的纯计算，方便单测。
 *
 * 阈值一律「绝对上限与窗口比例取小」：1M 窗口下正好是 320K / 420K，
 * 换到 200K 窗口自动变成 64K / 84K，不会出现"报警线比窗口还大"的荒谬情况。
 *
 * 第三项钳制：报警线不得超过 DSH 自动压缩线的 85%，否则两条线会打架
 * （我的报警还没响，DSH 已经替我压了）。
 *
 * 320K / 420K 是实测校出来的（2026-12-02）：原先按社区经验写 350K / 450K，
 * 用下来偏乐观——320K 之后腐烂迹象已经能察觉，420K 之后开始大面积改错代码。
 *
 * 这两个数字只对「抗腐烂能力顶级」的模型成立。换模型时不再让用户填 token 数，
 * 而是先查 {@link TIERS} 里的档位（high / medium / low），用档位的比例去折算——
 * 详见 {@link tierEntryFor} 与 {@link thresholdsForTier}。
 * @module dsh-tool-usage/bands
 */

/**
 * 0.4 的 compaction 解析后配置有 `retainTail` / `quoteRatio` / `minSummaryTokens`；
 * 0.2 只有 `retainRatio` / `retainTokens`。按字段形状判别，不按版本号猜。
 * @param config - `compaction.config`。
 * @returns 是否 0.4+ 配置形状。
 */
export function isModernCompactionConfig(config) {
  if (config === null || typeof config !== 'object') return false
  return typeof config.retainTail === 'boolean'
    || typeof config.quoteRatio === 'number'
    || typeof config.quoteTokens === 'number'
    || typeof config.minSummaryTokens === 'number'
}

/** 配置里的数字字段（无效值当没写）。 */
function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * 从 compaction 的解析后配置里取出当前路由的自动压缩策略。
 * modelPolicies 按 provider/model 精确匹配（两版一致）。
 * @param config - `compaction.config`；拿不到服务时传 undefined。
 * @param target - 当前路由 `{ provider, model }`，可省略。
 * @returns `{ modern, thresholdRatio, headroomTokens, autoEnabled }` 或 undefined。
 */
export function autoPolicyOf(config, target) {
  if (config === null || typeof config !== 'object') return undefined
  const modern = isModernCompactionConfig(config)
  const policies = Array.isArray(config.modelPolicies) ? config.modelPolicies : []
  const provider = target && target.provider
  const model = target && target.model
  const override = typeof provider === 'string' && typeof model === 'string'
    ? policies.find(policy => policy !== null && typeof policy === 'object'
      && policy.provider === provider && policy.model === model)
    : undefined
  const ratio = numberOr(override && override.thresholdRatio, numberOr(config.thresholdRatio, undefined))
  const headroom = numberOr(override && override.headroomTokens, numberOr(config.headroomTokens, undefined))
  return {
    modern,
    thresholdRatio: numberOr(ratio, modern ? 0.9 : 0.8),
    headroomTokens: numberOr(headroom, modern ? 32768 : 65536),
    autoEnabled: config.auto !== false,
  }
}

/**
 * DSH 自动压缩触发线，与 compaction-basic 的 resolveCompactSpec 一致：
 *   · 0.2.x：`floor(min(W×thresholdRatio, W−O−headroomTokens))`，默认 0.8 / 65,536；
 *   · 0.4.x：`floor(min(W×thresholdRatio, W−headroomTokens))`，默认 0.9 / 32,768，不扣输出预留。
 * 拿不到配置（`policy` 为 undefined）时按 0.2 默认值兜底。窗口未知时返回 0。
 * @param window - 上下文窗口。
 * @param reservedOutputTokens - 单请求输出预留（0.2 公式才用）。
 * @param policy - {@link autoPolicyOf} 的结果，可省略。
 * @returns 触发线 token 数；自动压缩被关掉时返回 0。
 */
export function autoThreshold(window, reservedOutputTokens, policy) {
  if (!(window > 0)) return 0
  if (policy !== undefined && policy !== null && policy.autoEnabled === false) return 0
  const modern = policy !== undefined && policy !== null && policy.modern === true
  const ratio = numberOr(policy && policy.thresholdRatio, modern ? 0.9 : 0.8)
  const headroom = numberOr(policy && policy.headroomTokens, modern ? 32768 : 65536)
  const reserved = modern ? 0 : (reservedOutputTokens > 0 ? reservedOutputTokens : 0)
  const threshold = Math.floor(Math.min(window * ratio, window - reserved - headroom))
  return threshold > 0 ? threshold : 0
}

/** 三段阈值的默认系数；可在插件配置里覆盖。 */
export const BAND_DEFAULTS = Object.freeze({
  /** 观察线的绝对上限（token）。到这里就该开始找闭环点了。 */
  absoluteWatch: 320000,
  /** 报警线的绝对上限（token）。到这里必须存档并压缩。 */
  absoluteAct: 420000,
  /** 观察线的窗口比例上限。 */
  watchRatio: 0.32,
  /** 报警线的窗口比例上限。 */
  actRatio: 0.42,
  /** 报警线不得超过自动压缩线的这个比例。 */
  actShareOfAuto: 0.85,
})

/**
 * 模型「抗上下文腐烂」的三个档位。
 *
 * 阈值不能只按窗口算：同样是 1M 窗口，DeepSeek-V4.1-Flash 能撑到 ~380K 才开始腐烂，
 * 而另一批主流模型在 ~180K 就撞工程硬上限。所以先把模型归到一档，再用这一档的比例
 * 与绝对上限算两条线——用户只需要挑一档，或者干脆什么都不设（自动识别）。
 *
 * 档位比例是相对 DS4.1-Flash 的腐烂点（380K）折算的：观察线 ≈ 0.84×腐烂点，
 * 报警线 ≈ 1.1×腐烂点。所以 1M 窗口下 high 档正好落回实测校准过的 320K / 420K。
 */
export const TIERS = Object.freeze({
  high: Object.freeze({
    watchRatio: 0.32, actRatio: 0.42, absoluteWatch: 320000, absoluteAct: 420000, rotPointTokens: 380000,
  }),
  medium: Object.freeze({
    watchRatio: 0.25, actRatio: 0.33, absoluteWatch: 250000, absoluteAct: 330000, rotPointTokens: 300000,
  }),
  low: Object.freeze({
    watchRatio: 0.15, actRatio: 0.2, absoluteWatch: 150000, absoluteAct: 200000, rotPointTokens: 184000,
  }),
})

/** 认不出的模型走这一档。 */
export const DEFAULT_TIER = 'medium'

/** 合法档位名，供配置校验。 */
export const TIER_IDS = Object.freeze(Object.keys(TIERS))

/**
 * 已知模型的档位表（2026-12 社区横评的腐烂点，按"先具体后笼统"排列）。
 *
 * 匹配方式是「模型 id 小写后包含某个片段」。新增模型只改这张表，不动算法。
 * 只把确有观测的模型放进来：宁可让新模型落到保守的 medium，也不要凭印象猜成 high。
 */
const MODEL_TIERS = Object.freeze([
  // 腐烂点 ≥ ~360K
  { tier: 'high', match: ['deepseek-v4.1-flash', 'deepseek-v4-flash', 'deepseek-flash'] },
  { tier: 'high', match: ['glm-5.2'] },
  { tier: 'high', match: ['kimi-k3', 'kimi-k2'] },
  // 腐烂点 ~260–330K
  { tier: 'medium', match: ['deepseek-v4-pro', 'deepseek-v4.1-pro', 'deepseek-pro'] },
  { tier: 'medium', match: ['claude-opus-4.6', 'claude-opus-4.8', 'claude-opus'] },
  { tier: 'medium', match: ['gemini-3.1-pro', 'gemini-3'] },
  { tier: 'medium', match: ['gpt-5.5', 'gpt-5'] },
  // 腐烂点 ~180K（越过直接报错，而不是悄悄变笨）
  { tier: 'low', match: ['qwen3.7-max', 'qwen3.7'] },
  { tier: 'low', match: ['mimo-v2.5-pro', 'mimo-v2.5'] },
])

/**
 * 查一个模型属于哪一档。
 * @param model - 模型 id（可带前缀，大小写不敏感）。
 * @param provider - provider id，用于将来按厂商兜底（当前未用）。
 * @returns `{ tier, matched }`；认不出时 `{ tier: DEFAULT_TIER, matched: null }`。
 */
export function tierEntryFor(model, provider) {
  const id = String(model ?? '').toLowerCase()
  if (id.length > 0) {
    for (const entry of MODEL_TIERS) {
      const hit = entry.match.find(fragment => id.includes(fragment))
      if (hit !== undefined) return { tier: entry.tier, matched: hit }
    }
  }
  // provider 目前只是占位：将来同厂多模型时可在这里加"该厂默认档"。
  void provider
  return { tier: DEFAULT_TIER, matched: null }
}

/**
 * 只取档位名。
 * @param model - 模型 id。
 * @param provider - provider id。
 * @returns 档位名。
 */
export function tierFor(model, provider) {
  return tierEntryFor(model, provider).tier
}

/**
 * 按档位算两条线：档位给比例与绝对上限，`overrides` 里的显式值再盖上去。
 * @param window - 上下文窗口（> 0）。
 * @param reservedOutputTokens - 单请求输出预留。
 * @param tier - 档位名；不认识的值退回 {@link DEFAULT_TIER}。
 * @param overrides - 用户显式写的覆盖项。
 * @param autoPolicy - {@link autoPolicyOf} 的结果；不给则按 0.2 默认公式兜底。
 * @returns `{ watchAtTokens, actAtTokens, autoThresholdTokens }`。
 */
export function thresholdsForTier(window, reservedOutputTokens, tier, overrides = {}, autoPolicy) {
  const base = TIERS[tier] ?? TIERS[DEFAULT_TIER]
  return thresholds(window, reservedOutputTokens, { ...base, ...(overrides || {}) }, autoPolicy)
}

/**
 * 算出某个窗口下的两条线。
 * @param window - 上下文窗口（> 0）。
 * @param reservedOutputTokens - 单请求输出预留。
 * @param overrides - 覆盖默认系数的对象。
 * @param autoPolicy - {@link autoPolicyOf} 的结果；不给则按 0.2 默认公式兜底。
 * @returns `{ watchAtTokens, actAtTokens, autoThresholdTokens }`。
 */
export function thresholds(window, reservedOutputTokens, overrides = {}, autoPolicy) {
  const d = { ...BAND_DEFAULTS, ...(overrides || {}) }
  const auto = autoThreshold(window, reservedOutputTokens, autoPolicy)
  let act = Math.min(d.absoluteAct, Math.floor(window * d.actRatio))
  if (auto > 0) act = Math.min(act, Math.floor(auto * d.actShareOfAuto))
  act = Math.max(act, 1)
  const actCeiling = Math.max(act - 1, 1)
  const watch = Math.max(0, Math.min(d.absoluteWatch, Math.floor(window * d.watchRatio), Math.floor(act * 0.8), actCeiling))
  return { watchAtTokens: watch, actAtTokens: act, autoThresholdTokens: auto }
}

/**
 * 当前处在哪一段。
 * @param surfaceTokens - 当前 surface 计价 token。
 * @param bands - {@link thresholds} 的结果。
 * @returns `'healthy' | 'watch' | 'act'`。
 */
export function bandOf(surfaceTokens, bands) {
  if (bands.actAtTokens > 0 && surfaceTokens >= bands.actAtTokens) return 'act'
  if (bands.watchAtTokens > 0 && surfaceTokens >= bands.watchAtTokens) return 'watch'
  return 'healthy'
}

/**
 * 百分比量化到台阶（默认 5%）。同样的数字不重复下发，运行时上下文就不发新快照。
 * @param percent - 原始百分比。
 * @param step - 台阶。
 * @returns 量化后的百分比。
 */
export function quantizePercent(percent, step = 5) {
  const s = step > 0 ? step : 5
  return Math.max(0, Math.floor(percent / s) * s)
}

/**
 * 剩余空间量化（默认 25K 一档，四舍五入），理由同上：文本不变就不重发。
 * @param tokens - 剩余 token。
 * @param step - 台阶。
 * @returns 量化后的 token 数。
 */
export function quantizeHeadroom(tokens, step = 25000) {
  const s = step > 0 ? step : 25000
  return Math.max(0, Math.round(tokens / s) * s)
}

/** 把 token 数压成 "470K" / "1000K" 这种短写法。 */
export function shortTokens(tokens) {
  return `${Math.round(tokens / 1000)}K`
}

/**
 * 组装每轮注入的那一行。
 *
 * healthy 段只陈述事实；watch / act 段带明确的流程要求（2026-12-31 起）：
 *   · 压缩的优先级不低于用户的新输入，不得以"先答用户、等下一轮"为由拖延；
 *   · watch 段（危险区）：用户的新输入若不属于当前任务（上一任务可视为已闭环），
 *     这就是最合适的压缩点——先调 compact_context 存档并压缩，再处理新输入（返回 queued 时等唤醒）；
 *   · act 段：立即先调 compact_context 存档并压缩，再处理用户输入（用户明确说先别压除外）。
 *
 * 以前这两段只写英文的"建议"（不点名工具、不说"先于回答"），实测会被反复推迟；
 * 措辞必须点名 compact_context 并说清它与用户输入的先后关系。
 * @param view - `{ band, surfaceTokens, window, headroomToAct }`。
 * @param options - `{ percentStep, headroomStep }`。
 * @returns 一行文本。
 */
export function formatContextLine(view, options = {}) {
  const percent = quantizePercent((view.surfaceTokens / view.window) * 100, options.percentStep)
  // 台阶跟着窗口缩放：1M 窗口 25K 一档，12K 窗口 1K 一档，否则小窗口会一律显示 0K。
  const scaledStep = Math.max(1000, Math.floor(view.window / 40))
  const step = options.headroomStep > 0 ? Math.min(options.headroomStep, scaledStep) : scaledStep
  const headroom = quantizeHeadroom(view.headroomToAct, step)
  const head = `ctx ~${percent}% of ${shortTokens(view.window)}`
  if (view.band === 'act') {
    // 420K 之上腐烂已经造成实际损害（大面积改错、引入 bug），
    // 所以这里是"先压缩、后处理用户输入"的硬要求，不再是可选建议。
    return `${head} · past act-line · act: 已过报警线——先调 compact_context（带 memory：`
      + '目标/已定决策/未完成项/关键路径/下一步第一动作，把用户新需求写进去）存档并压缩，再处理用户输入；'
      + '用户输入不高于压缩优先级，不得先答用户或等下一轮（用户明确说先别压除外）；返回 queued 就结束本轮等唤醒。'
  }
  const tail = `${shortTokens(headroom)} to act-line`
  if (view.band === 'watch') {
    // 320K 起进入危险区：换新任务的那一刻就是闭环点，先压再答，不把用户输入排在压缩之前。
    return `${head} · ${tail} · watch: 危险区，找闭环点——用户新输入若不属于当前任务（上一任务已闭环），`
      + '就视为压缩点：先调 compact_context（带 memory，把用户新需求记成下一步第一动作）存档并压缩，'
      + '再处理新输入；若返回 queued，就结束本轮等唤醒。别等用户提醒，也别先答用户或等下一轮。'
  }
  return `${head} · ${tail}`
}
