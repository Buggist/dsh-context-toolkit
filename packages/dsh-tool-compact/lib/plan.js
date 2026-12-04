/**
 * 选段与定价：从 DSH 自己的策略里抄出来的那 30 行。
 *
 * 为什么不直接 import `@deepseek-ai/dsh-compaction` 的 `toolPairingBalancedBefore`：
 * 外部插件是按 `link:` 装进 profile 的，profile 的 node_modules 里没有
 * `@deepseek-ai/*`，所以裸导入必然失败（DSH 自带的 tool 包能导入，是因为它们
 * 住在 app.asar 的 dsh/node_modules 里）。这里重写一份，只依赖 `session` 实例，
 * 与 `compaction-basic/src/region.ts:117-155` 的选段算法逐行等价：
 *
 *   1. surface[0] 若是 system/message，永不进阴影区间 → 从 1 开始；
 *   2. 从尾往前累加 node.tokens，累计 ≥ keepTokens 即定为保留起点；
 *   3. 再向前回退，直到该切点不切断「已发出但未回答的 tool call」；
 *   4. 区间 = [firstIdx, keepFromIdx-1]。
 *
 * @module dsh-tool-compact/plan
 */

/** 一条 assistant/message 里发出的 tool call 数量（未回答的正计数）。 */
function eventDelta(event) {
  if (event.type === 'assistant/message') {
    const content = event.data && event.data.message && event.data.message.content
    if (!Array.isArray(content)) return 0
    let calls = 0
    for (const block of content) {
      if (block && block.type === 'tool-call') calls += 1
    }
    return calls
  }
  if (event.type === 'tool/result') return -1
  return 0
}

/**
 * 算出 surface 上每一个切点的 tool-pair 平衡性。
 * `cuts[i]` 表示「seqs[i] 之前的那个切点是否平衡」，`cuts[n]` 是尾部切点。
 * @param session - 会话实例。
 * @param seqs - 当前 surface 的 seq 列表（head → tail）。
 * @returns 长度 n+1 的布尔数组。
 */
export function balanceCuts(session, seqs) {
  const cuts = [true]
  let open = 0
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    if (event === undefined || event.seq !== seq) {
      throw new Error(`compact_context: surface seq ${seq} has no matching session event (corrupt surface)`)
    }
    open += eventDelta(event)
    if (open < 0) {
      throw new Error(`compact_context: tool/result at surface seq ${seq} has no unanswered tool-call (corrupt surface)`)
    }
    cuts.push(open === 0)
  }
  return cuts
}

/** 节点价格求和。 */
export function sumTokens(nodes) {
  let total = 0
  for (const node of nodes) total += node.tokens
  return total
}

/** surface 头节点是否为 system/message（系统提示词永不被折叠）。 */
function isSystemHead(session, seq) {
  const event = session.eventAt(seq)
  return event !== undefined && event.type === 'system/message'
}

/**
 * 选出一段可以整体折叠成 checkpoint 的连续历史。
 * @param session - 会话实例。
 * @param measurement - `ctx.tokenMeter.measure(session)` 的结果。
 * @param keepTokens - 保留多少 token 的原文尾部；0 表示只留最后一个平衡的 step。
 * @returns 选段结果，或 null（没有可压缩的历史）。
 */
export function selectRange(session, measurement, keepTokens) {
  const priced = measurement.nodes
  const seqs = session.surface.nodes
  if (priced.length !== seqs.length || seqs.some((seq, index) => seq !== (priced[index] && priced[index].seq))) {
    throw new Error('compact_context: token-meter surface does not match the session surface; retry once the current step settles')
  }
  if (priced.length === 0) return null

  const firstIdx = isSystemHead(session, seqs[0]) ? 1 : 0

  let accumulated = 0
  let keepFromIdx = priced.length
  for (let index = priced.length - 1; index >= 0; index -= 1) {
    accumulated += priced[index].tokens
    keepFromIdx = index
    if (accumulated >= keepTokens) break
  }
  if (keepFromIdx <= firstIdx) return null

  const cuts = balanceCuts(session, seqs)
  while (keepFromIdx > firstIdx && !cuts[keepFromIdx]) keepFromIdx -= 1
  if (keepFromIdx <= firstIdx) return null

  const shadowed = priced.slice(firstIdx, keepFromIdx)
  const kept = priced.slice(keepFromIdx)
  return {
    start: seqs[firstIdx],
    end: seqs[keepFromIdx - 1],
    shadowedSeqs: seqs.slice(firstIdx, keepFromIdx),
    shadowedNodes: shadowed.length,
    shadowedTokens: sumTokens(shadowed),
    keptNodes: kept.length,
    keptTokens: sumTokens(kept),
  }
}

/**
 * 决定这次保留多少原文尾部。
 * @param explicit - 模型显式给的 keep_tokens（可省略，0 是合法值）。
 * @param window - 模型上下文窗口；0 表示未知。
 * @param totalTokens - 当前占用。
 * @param config - 插件配置。
 * @returns 保留 token 数。
 */
export function resolveKeepTokens(explicit, window, totalTokens, config) {
  if (typeof explicit === 'number') return Math.max(0, Math.floor(explicit))
  if (window > 0) {
    const fromWindow = Math.floor(window * config.keepRatio)
    return Math.max(config.minKeepTokens, Math.min(fromWindow, Math.floor(window * 0.5)))
  }
  // 窗口未知：按当前占用的 20% 保留（不低于 1024）。
  return Math.max(1024, Math.floor(totalTokens * 0.2))
}

/**
 * 自动压缩的触发线（只用于给模型一个参照，不参与决策）。
 * 与 compaction-basic 默认值一致：min(W×0.8, W−O−headroom)，headroom 65,536。
 * @param window - 上下文窗口。
 * @param reservedOutputTokens - 单请求输出预留。
 * @returns 触发线；窗口未知时返回 0。
 */
export function autoThreshold(window, reservedOutputTokens) {
  if (!(window > 0)) return 0
  const headroom = 65536
  const messageBudget = window - (reservedOutputTokens > 0 ? reservedOutputTokens : 0)
  const pressureBudget = messageBudget - headroom
  const byRatio = Math.floor(window * 0.8)
  const threshold = Math.min(byRatio, pressureBudget)
  return threshold > 0 ? threshold : 0
}
