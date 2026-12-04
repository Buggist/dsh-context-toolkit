/**
 * 折叠来源登记：区分「本插件发起的折叠」与「外部折叠」。
 *
 * 为什么需要这个：`session/event` 里的 `compaction/summary` 不说明是谁发起的。
 * 插件自己压的时候有两条路径（工具的 `compactRegion`、命令桥的 `/compact`），
 * 它们各自会写存档；外部折叠（用户手敲 `/compact`、DSH 到线自动压缩、别的插件调命令）
 * 没有一个监听者会去写存档。补录监听如果无条件写，就会把自己人的折叠也写第二遍。
 *
 * 做法：谁发起谁先登记（`expectFold`），补录监听见到事件时先看登记本——
 * 在册就**消费掉并跳过**（说明同一 tick 里已经有别的路径负责写档），不在册才当外部折叠补录。
 *
 * 登记自带 TTL：压缩失败、或者事件压根没发出来时，登记会在几分钟后自动作废，
 * 不会把后来一次真实的外部折叠永久性地误判成"自己人"。
 *
 * @module dsh-tool-compact/folds
 */

/** 登记的有效期：一次压缩最多跑这么久，超时即作废。 */
export const DEFAULT_TTL_MS = 5 * 60 * 1000

/** sessionId → `{ sessionId, expiresAt }`。同一会话同一时刻只可能有一次压缩在跑。 */
const registry = new Map()

/** 取当前时间（测试可以注入）。 */
function nowOf(options) {
  return options !== undefined && Number.isFinite(options.now) ? Number(options.now) : Date.now()
}

/**
 * 登记一次「本插件即将发起的折叠」。
 * @param sessionId - 会话 id。
 * @param options - `{ now, ttlMs }`，仅测试用。
 * @returns 登记凭证；`clearExpect` 只认这张凭证。
 */
export function expectFold(sessionId, options) {
  const id = String(sessionId ?? '')
  const ttl = options !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0
    ? Number(options.ttlMs)
    : DEFAULT_TTL_MS
  const token = { sessionId: id, expiresAt: nowOf(options) + ttl }
  registry.set(id, token)
  return token
}

/**
 * 补录监听用：这个会话的这次折叠是不是"自己人"？是就消费掉登记并返回 true。
 * @param sessionId - 会话 id。
 * @param options - `{ now }`，仅测试用。
 * @returns 是否在册（且未过期）。
 */
export function consumeExpect(sessionId, options) {
  const id = String(sessionId ?? '')
  const token = registry.get(id)
  if (token === undefined) return false
  registry.delete(id)
  return nowOf(options) <= token.expiresAt
}

/**
 * 撤销登记。压缩失败、或自己已经写完存档时调用，避免把下一次真实的外部折叠误判成自己人。
 * @param sessionId - 会话 id。
 * @param token - `expectFold` 的返回值；省略时无条件撤销该会话的登记。
 * @returns 是否真的撤销了。
 */
export function clearExpect(sessionId, token) {
  const id = String(sessionId ?? '')
  const current = registry.get(id)
  if (current === undefined) return false
  if (token !== undefined && current !== token) return false
  registry.delete(id)
  return true
}

/**
 * 清空登记本（测试与插件卸载用）。
 * @returns 清掉的条数。
 */
export function resetExpectations() {
  const count = registry.size
  registry.clear()
  return count
}

/**
 * 还有多少条未过期的登记（诊断/测试用）。
 * @param options - `{ now }`，仅测试用。
 * @returns 条数。
 */
export function pendingExpectations(options) {
  const now = nowOf(options)
  let live = 0
  for (const token of registry.values()) if (now <= token.expiresAt) live += 1
  return live
}
