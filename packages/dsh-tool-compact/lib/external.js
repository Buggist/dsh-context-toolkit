/**
 * 外部折叠的补录：把**不是本插件发起**的折叠，也编进折叠层表。
 *
 * 有两条路会折掉历史、却不经过本插件：
 *   · 用户（或别的插件/脚本）执行 `/compact` 命令；
 *   · DSH 自己到线（状态边界压力）或上下文溢出恢复时自动压缩。
 *
 * 它们都会在会话日志里留下 `compaction/summary`（带 `shadowedSeqs` / `shadowedRange` /
 * `shadowedTokenCount`），原文也照旧留在 append-only 日志里——缺的只是"有人把它编目"。
 * 不补的话，折叠层表会出现两种病：**层号断档**（表里第 4 层其实是真实第 6 层），
 * 以及**回查漏层**（表是唯一入口，没进表的历史等于找不到）。
 *
 * 两条补录路径共用一套写档逻辑（`writeArchive`），区别只在时机与理由：
 *   · 实时补录：`compaction/summary` 一出现就写（外部折叠刚发生就是这种）；
 *   · 回补：进程第一次看到某个会话时，把该会话历史上漏掉的层一次性补上
 *     （只扫内存里的 `snapshotEvents()`，不解压磁盘上的老会话文件）。
 *
 * 去重有两道：`folds.js` 的登记本（防自己人写两遍）、索引里的 seq 范围
 * （防重启重放 / 实时与回补撞车）。范围是权威定位，层号只是给人看的序号。
 *
 * @module dsh-tool-compact/external
 */

import { layerRanges, writeArchive } from './archive.js'
import { consumeExpect } from './folds.js'
import { indexPath, resolveMemoryDir } from './memory.js'
import { pruneArchives } from './retain.js'
import { resolveSpillDir } from './spill.js'

/** 「为什么压」列里标识外部来源的前缀。 */
export const EXTERNAL_PREFIX = '外部折叠：'

/** 一条 `compaction/summary` 是不是命令路径（`/compact`）发起的。 */
export function isCommandFold(data) {
  if (data === null || data === undefined) return false
  return data.sourceCommandId !== undefined && data.sourceCommandId !== null
}

/**
 * 每次回补最多补几层：防止某个会话攒了几十个洞时，一次事件里同步写掉几百 MB。
 * 补不完的下一轮（下次见到该会话）会继续补。
 * @type {number}
 */
export const MAX_BACKFILL_PER_PASS = 8

/**
 * 从摘要事件里取出被折叠的 seq 范围；两个字段都在就用 `shadowedRange`，否则按 seqs 首尾算。
 * @param data - `compaction/summary` 的 `data`。
 * @returns `{ start, end }` 或 undefined。
 */
export function shadowedRangeOf(data) {
  if (data === null || data === undefined) return undefined
  const range = data.shadowedRange
  if (range !== null && range !== undefined
    && Number.isFinite(range.start) && Number.isFinite(range.end)) {
    return { start: Number(range.start), end: Number(range.end) }
  }
  const seqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.filter(Number.isFinite) : []
  if (seqs.length === 0) return undefined
  return { start: seqs[0], end: seqs[seqs.length - 1] }
}

/**
 * 外部折叠的理由文案（写进索引「为什么压」列）。
 * @param data - `compaction/summary` 的 `data`。
 * @param options - `{ backfill }`：是不是事后补录的。
 * @returns 单行中文。
 */
export function externalReason(data, options) {
  const base = isCommandFold(data)
    ? `${EXTERNAL_PREFIX}用户或脚本执行 /compact（不经过插件）`
    : `${EXTERNAL_PREFIX}DSH 到线自动压缩`
  return options !== undefined && options.backfill === true ? `${base}（回补）` : base
}

/**
 * 把一次外部折叠写成一层档案（原文 + 骨架 + 索引一行）。
 * @param options - `{ dir, indexPath, session, data, createdAt, backfill }`。
 * @returns `writeArchive` 的结果，或 undefined（信息不全，没写）。
 */
export function writeExternalLayer(options) {
  const { dir, session, data } = options
  const range = shadowedRangeOf(data)
  const seqs = Array.isArray(data && data.shadowedSeqs) ? data.shadowedSeqs.filter(Number.isFinite) : []
  if (range === undefined || seqs.length === 0) return undefined
  return writeArchive({
    dir,
    session,
    seqs,
    indexPath: options.indexPath,
    meta: {
      createdAt: typeof options.createdAt === 'string' && options.createdAt.length > 0
        ? options.createdAt
        : new Date().toISOString(),
      reason: externalReason(data, { backfill: options.backfill === true }),
      shadowedTokens: Number.isFinite(data.shadowedTokenCount) ? Math.round(data.shadowedTokenCount) : 0,
      start: range.start,
      end: range.end,
    },
  })
}

/**
 * 回补某个会话历史上漏掉的层。
 *
 * 只读内存快照（`session.snapshotEvents()`，DSH 内部有缓存），不解压磁盘上的老会话文件；
 * 所以"历史老会话"不会被回补，只有这个进程真的打开过的会话才有机会。
 * @param options - `{ session, dir, indexPath, log }`。
 * @returns `{ added, scanned, skipped }`。
 */
export function reconcileSession(options) {
  const { session, dir, indexPath: index } = options
  const result = { added: 0, scanned: 0, skipped: 0 }
  if (session === null || session === undefined || typeof session.snapshotEvents !== 'function') return result
  const sessionId = String(session.id ?? '')
  const known = layerRanges(index, sessionId)
  let events
  try {
    events = session.snapshotEvents()
  } catch {
    return result
  }
  const pending = []
  for (const event of events) {
    if (event === null || event === undefined || event.type !== 'compaction/summary') continue
    // 只回补**这个会话自己**的折叠：子会话 fork 了父会话的历史，父会话的折叠不该在这里
    // 再存一份（否则每个 fork 都复制一遍几 MB 的档，表里也会多出一堆重复层）。
    if (typeof session.isOwnSeq === 'function' && !session.isOwnSeq(event.seq)) continue
    result.scanned += 1
    const range = shadowedRangeOf(event.data)
    if (range === undefined) continue
    const key = `${range.start}..${range.end}`
    if (known.has(key)) continue
    known.add(key)
    pending.push(event)
  }
  for (const event of pending.slice(0, MAX_BACKFILL_PER_PASS)) {
    const written = writeExternalLayer({
      dir,
      indexPath: index,
      session,
      data: event.data,
      createdAt: typeof event.time === 'number' ? new Date(event.time).toISOString() : undefined,
      backfill: true,
    })
    if (written === undefined) result.skipped += 1
    else result.added += 1
  }
  result.skipped += Math.max(0, pending.length - MAX_BACKFILL_PER_PASS)
  return result
}

/**
 * 老层瘦身（与工具路径同一套策略）；失败不影响补录。
 * @param options - `{ dir, settings, log }`。
 */
function pruneQuietly(options) {
  const { dir, settings, log } = options
  if (settings.compressOldLayers === false) return
  try {
    pruneArchives({ dir, keepRaw: settings.retainRawLayers, enabled: true })
  } catch (error) {
    log(`prune after external fold failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 装上外部折叠监听。
 *
 * 挂在**根作用域**上：插件自己的 scope 与 agent 是兄弟分支，挂错了连一个事件都收不到。
 * @param ctx - 插件上下文。
 * @param settings - 规整后的配置。
 * @param log - 诊断日志函数（可省略）。
 * @returns 卸载函数（插件 dispose 时调用）。
 */
export function createExternalFoldWatcher(ctx, settings, log = () => {}) {
  const enabled = settings !== null && settings !== undefined
    && settings.spill !== false
    && settings.archiveExternalFolds !== false
  if (!enabled) return () => {}
  const events = ctx !== null && typeof ctx === 'object' && ctx.root ? ctx.root : ctx
  if (events === null || events === undefined || typeof events.on !== 'function') return () => {}

  const dir = resolveSpillDir(settings.spillDir)
  const index = indexPath(resolveMemoryDir(settings.memoryDir, dir))
  /** 已经回补过的会话：每个进程生命周期内只扫一次。 */
  const reconciled = new Set()
  let disposed = false

  const backfill = (session) => {
    if (disposed || settings.backfillExternalFolds === false) return
    try {
      const result = reconcileSession({ session, dir, indexPath: index })
      if (result.added > 0) {
        log(`backfilled ${result.added} external layer(s) for ${String((session && session.id) ?? '').slice(-8)}`
          + (result.skipped > 0 ? ` (${result.skipped} left for the next pass)` : ''))
        pruneQuietly({ dir, settings, log })
      }
    } catch (error) {
      log(`backfill failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const disposer = events.on('session/event', (session, event) => {
    if (disposed || session === null || session === undefined) return
    const sessionId = String(session.id ?? '')

    // 回补放在事件循环的下一拍：分发压缩事件的调用链不该被一堆同步写盘拖住。
    if (!reconciled.has(sessionId)) {
      reconciled.add(sessionId)
      setImmediate(() => backfill(session))
    }

    if (event === null || event === undefined || event.type !== 'compaction/summary') return
    // 本插件自己压的：登记本里有，说明别的路径正在/已经写档，这里不能重复写。
    if (consumeExpect(sessionId)) return

    const data = event.data
    const range = shadowedRangeOf(data)
    if (range === undefined) return
    if (layerRanges(index, sessionId).has(`${range.start}..${range.end}`)) return

    try {
      const written = writeExternalLayer({
        dir,
        indexPath: index,
        session,
        data,
        createdAt: typeof event.time === 'number' ? new Date(event.time).toISOString() : undefined,
        backfill: false,
      })
      if (written === undefined) return
      log(`archived external fold ${range.start}..${range.end} of ${sessionId.slice(-8)} -> ${written.rawPath}`)
      pruneQuietly({ dir, settings, log })
    } catch (error) {
      log(`archiving external fold failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  return () => {
    disposed = true
    try {
      if (typeof disposer === 'function') disposer()
    } catch {
      // 已经摘掉了
    }
  }
}
