/**
 * 折叠区间存档：把这次要压掉的原始事件写成一份 JSONL，路径回给模型。
 *
 * 这是「有损压缩」唯一的补救——checkpoint 一旦落盘，模型就再也看不到原文，
 * 但原文仍在 append-only 日志里。存档后模型可以用 read/grep 把细节找回来。
 *
 * 落点默认 `$DSH_HOME/context-spill/`（可配置），不写进用户的项目目录。
 * 图片块会被替换成占位符，避免一份存档膨胀成几十 MB 的 base64。
 *
 * @module dsh-tool-compact/spill
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 存档目录：配置优先，其次 $DSH_HOME，最后 ~/.dsh。 */
export function resolveSpillDir(configured) {
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'context-spill')
}

/**
 * 文件名里的时间戳：本地时间、可排序、不含冒号。
 * @param now - 生成时间。
 * @returns `YYYYMMDD-HHMMSS`。
 */
export function stamp(now) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * 会话 id 的短形式，用于文件名。
 * @param sessionId - 会话 id。
 * @returns 最多 8 个字母数字字符。
 */
export function shortId(sessionId) {
  const text = String(sessionId ?? 'session')
  const cleaned = text.replace(/[^A-Za-z0-9]/g, '')
  return (cleaned.length >= 8 ? cleaned.slice(0, 8) : cleaned || 'session')
}

/** JSON 序列化时把图片块换成占位符。 */
function imageSafeReplacer(_key, value) {
  if (value !== null && typeof value === 'object' && value.type === 'image') {
    return {
      type: 'image',
      note: '[image data omitted from spill]',
      mediaType: value.mediaType ?? value.mimeType ?? (value.source && (value.source.mediaType ?? value.source.mimeType)) ?? 'unknown',
    }
  }
  return value
}

/**
 * 取一个不冲突的文件名：同名已存在就追加 `-2`、`-3`……
 * 同一秒内压两次是可能的（用户手动压一次、桥又跑一次），
 * 直接覆盖会把上百万 token 的存档悄悄弄丢。
 * @param dir - 目录。
 * @param base - 不含扩展名的文件名。
 * @param ext - 含点的扩展名，例如 `.jsonl`。
 * @returns 绝对路径。
 */
export function uniquePath(dir, base, ext) {
  let candidate = join(dir, `${base}${ext}`)
  let index = 2
  while (existsSync(candidate)) {
    candidate = join(dir, `${base}-${index}${ext}`)
    index += 1
  }
  return candidate
}

/**
 * 写出一次压缩的折叠区间存档。
 * @param options - 目录、会话、被阴影的 seq 列表、以及一行元信息。
 * @returns 存档的绝对路径，以及写入的字节数。
 */
export function writeSpill(options) {
  const { dir, session, seqs, meta } = options
  const now = new Date()
  mkdirSync(dir, { recursive: true })
  const path = uniquePath(dir, `compact-${stamp(now)}-${shortId(session.id)}`, '.jsonl')

  const lines = []
  lines.push(JSON.stringify({
    kind: 'dsh-context-spill',
    version: 1,
    createdAt: now.toISOString(),
    sessionId: String(session.id ?? ''),
    reason: meta.reason ?? '',
    note: '这些事件已被 compact_context 折叠进摘要，不再出现在模型的上下文里。'
      + '用 grep/read 在这份文件里检索被摘要丢掉的细节。',
    shadowedNodes: seqs.length,
    shadowedTokens: meta.shadowedTokens ?? 0,
    range: { start: meta.start, end: meta.end },
  }))

  let missing = 0
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    if (event === undefined) {
      missing += 1
      continue
    }
    lines.push(JSON.stringify({
      seq,
      type: event.type,
      time: event.time,
      data: event.data,
    }, imageSafeReplacer))
  }

  const text = `${lines.join('\n')}\n`
  writeFileSync(path, text, { encoding: 'utf8' })
  return { path, bytes: Buffer.byteLength(text, 'utf8'), missing }
}
