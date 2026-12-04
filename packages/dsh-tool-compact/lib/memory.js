/**
 * 记忆存档：压缩**之前**把 agent 自己挑出来的关键记忆落盘成一份 Markdown。
 *
 * 为什么必须写在压缩之前、并且由插件来写：
 *   · 折叠是有损的——checkpoint 落盘后原文就离开上下文了；
 *   · `/compact` 的保留量≈0，agent 压缩后**记不住任何路径**，
 *     除非路径出现在"压缩前最后一条 assistant 消息"里（这是唯一一定活下来的位置）；
 *   · 由插件代写，路径就是确定的：可以随唤醒消息一起投递回去，不依赖 agent 的记忆。
 *
 * 落点默认 `<spillDir>/memory/`，与折叠区存档放在一起但分开目录，
 * 因为前者是"agent 想留下的"、后者是"机械倒出来的"。
 *
 * 另外维护一份 `index.md`：只写不索引的记忆库等于只写不读的日记本，
 * 几十个文件之后 agent 就没有任何导航手段了。
 *
 * @module dsh-tool-compact/memory
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import { shortId, stamp, uniquePath } from './spill.js'

/**
 * 解析记忆存档目录。
 * @param configured - 显式配置的目录（优先）。
 * @param spillDir - 折叠区存档目录，用来派生默认值。
 * @returns 目录的绝对路径。
 */
export function resolveMemoryDir(configured, spillDir) {
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  if (typeof spillDir === 'string' && spillDir.trim().length > 0) return join(spillDir.trim(), 'memory')
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'memory')
}

/**
 * 记忆索引文件路径。
 * @param dir - 记忆存档目录。
 * @returns 绝对路径。
 */
export function indexPath(dir) {
  return join(dir, 'index.md')
}

/** 索引文件不存在时先写的表头。 */
const INDEX_HEADER = [
  '# Memory index',
  '',
  '`compact_context` 每带一次 `memory` 参数就追加一行（时间 · 会话 · 理由 · 首句 · 文件）。',
  '想找某个主题：先用 grep 在这份索引里搜关键词，再 read 命中的文件。',
  '',
  '| 时间 | 会话 | 理由 | 首句 | 文件 |',
  '|---|---|---|---|---|',
  '',
].join('\n')

/**
 * 从记忆正文里取一句可读的摘要：优先第一行**非标题**文字（标题通常只是"记忆"这种空话）。
 * @param body - 记忆正文。
 * @returns 最多 80 字符的一行。
 */
export function firstLineOf(body) {
  const lines = String(body ?? '')
    .split(/\r?\n/)
    .map(text => text.trim())
    .filter(text => text.length > 0)
  const plain = lines.find(text => !text.startsWith('#'))
  const chosen = (plain ?? lines[0] ?? '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^#+\s*/, '')
    .replace(/\|/g, '/')
    .replace(/\s+/g, ' ')
  return chosen.length > 80 ? `${chosen.slice(0, 79)}…` : chosen
}

/**
 * 往索引里追加一行；索引不存在就先写表头。
 *
 * 注意：索引文件末尾是 `archive.js` 维护的「折叠层」表（那一段永远在最后）。
 * 记忆行必须插在它**前面**，否则会跑到那张表的下面去，把两张表粘成一团。
 * @param dir - 记忆存档目录。
 * @param row - `{ createdAt, sessionId, reason, summary, fileName }`。
 * @returns 索引的绝对路径。
 */
function appendIndex(dir, row) {
  const path = indexPath(dir)
  mkdirSync(dir, { recursive: true })
  if (!existsSync(path)) writeFileSync(path, INDEX_HEADER, { encoding: 'utf8' })
  const cell = (text) => String(text ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim() || '-'
  const line = `| ${cell(row.createdAt)} | ${cell(row.sessionId)} | ${cell(row.reason)} | ${cell(row.summary)} | ${cell(row.fileName)} |\n`
  const text = readFileSync(path, 'utf8')
  const marker = text.indexOf('## 折叠层')
  if (marker < 0) {
    appendFileSync(path, line, { encoding: 'utf8' })
  } else {
    const head = text.slice(0, marker).replace(/\n+$/, '\n')
    writeFileSync(path, `${head}${line}\n${text.slice(marker)}`, { encoding: 'utf8' })
  }
  return path
}

/**
 * 把 agent 的记忆正文写成一份文件，并追加一行到索引。
 * @param options - `{ dir, session, body, reason }`。
 * @returns `{ path, bytes, indexPath }`。
 */
export function writeMemory(options) {
  const { dir, session, body, reason } = options
  const now = new Date()
  mkdirSync(dir, { recursive: true })
  const path = uniquePath(dir, `memory-${stamp(now)}-${shortId(session && session.id)}`, '.md')
  const fileName = basename(path)

  const normalizedReason = typeof reason === 'string' && reason.length > 0 ? reason : '(none)'
  const header = [
    '# Memory before context compaction',
    '',
    `- createdAt: ${now.toISOString()}`,
    `- session: ${String((session && session.id) ?? '')}`,
    `- reason: ${normalizedReason}`,
    '- writtenBy: dsh-tool-compact (compact_context)',
    '- note: Written just before history was folded. Read this file to recover anything the',
    '  compacted summary dropped. It is a durable, model-authored note — not a transcript.',
    '',
    '---',
    '',
  ].join('\n')

  const text = `${header}${String(body ?? '').trimEnd()}\n`
  writeFileSync(path, text, { encoding: 'utf8' })

  // 索引失败不应让"已经落盘的记忆"变成一次工具失败。
  let index = ''
  try {
    index = appendIndex(dir, {
      createdAt: now.toISOString(),
      sessionId: String((session && session.id) ?? ''),
      reason: normalizedReason,
      summary: firstLineOf(body),
      fileName,
    })
  } catch {
    index = ''
  }

  return { path, bytes: Buffer.byteLength(text, 'utf8'), indexPath: index }
}
