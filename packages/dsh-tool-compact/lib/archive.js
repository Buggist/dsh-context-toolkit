/**
 * 折叠层档案：把每次压缩留下的原文，变成**可以安全检索**的分层档案。
 *
 * 三层结构（同目录、同前缀）：
 *   · `compact-<时间>-<会话>.jsonl` —— 原样事件，一行一条（**行可能极大**，实测最长 10 万字符）
 *   · `compact-<时间>-<会话>.md`    —— 骨架誊本：一行一个事件，行有上限，可安全 grep
 *   · `index.md`（在记忆目录里）的「折叠层」表 —— 每次压缩一行：层号 / 时间 / 条数 / tokens / seq 范围 / 摘要 / 文件
 *
 * 为什么必须有骨架：原始事件一行最长 10 万字符，grep 命中一次就往上下文里灌约 2.5 万 token，
 * 等于把刚压掉的又还回去。骨架把命中粒度压到一行几十字，且每行首是 `seq=`，
 * 命中后可以用「`@k`」直接跳到原始文件的第 k 行取全文。
 *
 * 为什么索引必须单独成表：只写不索引的档案=只写不读的日记本。索引是唯一
 * "先看目录、再决定翻哪一层"的入口，它的成本必须低到可以每轮被 read 一次。
 *
 * @module dsh-tool-compact/archive
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { uniquePath, writeSpill } from './spill.js'
import { logicalNameOf, readFirstLine } from './retain.js'

/** 骨架里每个事件摘要的最大字符数。行有上限，grep 才安全。 */
export const PREVIEW_CHARS = 200

/** 骨架里超过这个大小的事件会额外标注体积。 */
const BIG_EVENT_BYTES = 4096

/** 索引里的折叠层表标题。表**永远排在文件末尾**，记忆笔记的行插在它前面。 */
export const LAYER_SECTION = '## 折叠层（archive layers）'

/** 第一次建立折叠层表时写的说明。 */
const LAYER_SECTION_HEAD = [
  LAYER_SECTION,
  '',
  '每次折叠掉的原文都在这里留了一行：插件发起的（`compact_context`、命令桥的 `/compact`）和外部发起的（手敲 `/compact`、DSH 到线自动压缩）都算。',
  '**折叠不会删除任何东西**：DSH 会话日志是 append-only 的，这里只是给「哪一层在哪、讲了什么」编目。',
  '查法：先 grep 本表定位层 → 打开该层的 `.md` 骨架（一行一个事件，`seq=` 开头）→ 按 `@k` 去该层原文的第 k 行取全文。',
  '老层的原文可能已压成 `.jsonl.gz`（保留最近几层明文，更老的自动瘦身）；取之前先 gunzip 解压，内容一字不差。',
  '「层」是从本表第一次归档算起的序号；来源写在「为什么压」列（外部折叠会标 `外部折叠：`，补录的再加 `（回补）`）。**权威定位是 seq 范围**。',
  '「为什么压」是当时 agent 写下的理由；这一层产出的**摘要正文**在会话日志的 `compaction/summary` 事件里（不在这里存第二份）。',
  '',
  '| 时间 | 会话 | 层 | 条数 | tokens | seq 范围 | 为什么压 | 原始文件 | 骨架 |',
  '|---|---|---|---|---|---|---|---|---|',
].join('\n')

/**
 * 把任意文本压成一行预览：折掉换行与连续空白，超长截断。
 *
 * 纯空白输入返回空串——否则会渲染成一行只有 `⏎` 的怪东西（0.4.2 修）。
 * @param text - 任意文本。
 * @param max - 最大字符数。
 * @returns 单行文本。
 */
export function previewOf(text, max = PREVIEW_CHARS) {
  const source = String(text ?? '')
  if (source.trim().length === 0) return ''
  const oneLine = source
    .replace(/\r?\n/g, ' ⏎ ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\|/g, '/')
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

/** 把一张图片块折成 `[image 1100x760]`；没尺寸就只写 `[image]`。 */
function imageNote(block) {
  const attachment = block && block.attachment ? block.attachment : {}
  const width = Number(attachment.width)
  const height = Number(attachment.height)
  const size = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? ` ${width}x${height}`
    : ''
  return `[image${size}]`
}

/**
 * 一个事件在骨架里的样子（类型标签 + 一行预览）。
 *
 * 思维过程**不展开**：只给「[reasoning N 字]」。理由是它是当时的草稿，
 * 里面有被推翻的假设，默认塞进上下文会把废弃路线重新注入。
 * @param event - 会话事件（`{ type, data }`）。
 * @returns `{ kind, text }`。
 */
export function describeEvent(event) {
  const data = event && event.data ? event.data : {}
  // v4 日志里两种形状都有：`user/message` 把内容放在 `data.content`，
  // 而 assistant / tool 的结果放在 `data.message.content`。两个都要认，
  // 否则整份骨架里所有用户消息都会是空行（0.4.0 实测踩到）。
  const blocks = Array.isArray(data.message && data.message.content)
    ? data.message.content
    : Array.isArray(data.content) ? data.content : []
  const textOf = () => {
    const first = blocks.find(block => block && block.type === 'text')
    return first && typeof first.text === 'string' ? first.text : ''
  }
  const reasoningOf = () => {
    const first = blocks.find(block => block && block.type === 'reasoning')
    return first && typeof first.text === 'string' ? first.text : ''
  }

  const imageNotes = blocks.filter(block => block && block.type === 'image').map(imageNote)
  /** 正文预览 + 图片标记：图片块本身没有正文，不标出来就等于这行没线索。 */
  const withImages = (text) => {
    const preview = previewOf(text)
    const marks = imageNotes.join(' ')
    if (marks.length === 0) return preview
    return preview.length > 0 ? `${preview} ${marks}` : marks
  }

  if (event.type === 'user/message') {
    return { kind: 'user', text: withImages(textOf()) }
  }
  if (event.type === 'assistant/message') {
    const text = textOf()
    const reasoning = reasoningOf()
    const calls = blocks.filter(block => block && block.type === 'tool-call').map(block => block.name)
    if (text.length > 0) return { kind: 'assistant', text: withImages(text) }
    if (calls.length > 0) return { kind: 'assistant', text: previewOf(`→ 调 ${calls.join(', ')}` + (reasoning.length > 0 ? `（reasoning ${reasoning.length} 字）` : '')) }
    if (reasoning.length > 0) return { kind: 'assistant', text: `[reasoning ${reasoning.length} 字，未展开]` }
    return { kind: 'assistant', text: imageNotes.join(' ') }
  }
  if (event.type === 'tool/call') {
    const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})
    return { kind: `call:${data.name ?? '?'}`, text: previewOf(args) }
  }
  if (event.type === 'tool/result') {
    const first = blocks.find(block => block && block.type === 'text')
    return { kind: 'result', text: withImages(first && typeof first.text === 'string' ? first.text : '') }
  }
  if (event.type === 'compaction/summary') return { kind: 'compact', text: '（这次压缩产出的摘要）' }
  if (event.type === 'compaction/start' || event.type === 'compaction/end') return { kind: 'compact', text: '' }
  if (event.type === 'developer/message') {
    const add = blocks.find(block => block && (block.type === 'tool-addition' || block.type === 'tool-removal'))
    return { kind: 'dev', text: add ? previewOf(`${add.type}: ${add.toolName ?? ''}`) : '' }
  }
  return { kind: String(event.type ?? '?'), text: '' }
}

/**
 * 渲染骨架誊本。
 * @param options - `{ meta, events }`。
 * @param options.meta - `{ createdAt, sessionId, reason, shadowedTokens, start, end, rawName }`。
 * @param options.events - 归档里的原始事件（顺序即原始文件的行序）。
 * @returns Markdown 文本。
 */
export function renderSkeleton({ meta, events }) {
  const lines = []
  const total = events.length
  const last = events[total - 1]
  const first = events[0]
  const timeOf = (event) => {
    const value = event && typeof event.time === 'number' ? new Date(event.time) : null
    if (value === null) return '--:--:--'
    const pad = (n) => String(n).padStart(2, '0')
    return `${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`
  }

  lines.push(`# 折叠层骨架 · ${total} 条事件`)
  lines.push('')
  lines.push(`- 生成时间：${meta.createdAt ?? ''}`)
  lines.push(`- 会话：${meta.sessionId ?? ''}`)
  lines.push(`- 时间跨度：${first ? timeOf(first) : '?'} → ${last ? timeOf(last) : '?'}（seq ${meta.start ?? '?'}..${meta.end ?? '?'}）`)
  lines.push(`- 折叠：${total} 条 / 约 ${Number(meta.shadowedTokens ?? 0).toLocaleString('en-US')} tokens`)
  if (Number(meta.missing) > 0) {
    lines.push(`- ⚠️ 缺失：有 ${meta.missing} 条事件已不在会话里，未写入本层（行号只数实际写下的条目）。`)
  }
  if (typeof meta.reason === 'string' && meta.reason.length > 0) lines.push(`- 压缩理由：${previewOf(meta.reason, 160)}`)
  lines.push(`- 原始事件：${meta.rawName ?? ''}（**行可能极大，别整份 read**）`)
  lines.push('- 时间列是本机时间；索引表里那列是 UTC。')
  lines.push('')
  lines.push('## 怎么查')
  lines.push('')
  lines.push('1. 先 grep 本文件找一个关键词，命中行以 `seq=` 开头，尾部 `@k` 是原始文件的第 k 行。')
  lines.push('2. 要全文：`read` 原始文件，`offset=k`、`limit=1`（一次只取一条）。')
  lines.push(`3. 每行摘要最多 ${PREVIEW_CHARS} 字；思维过程只标字数，需要时再按 seq 取原文。`)
  lines.push('4. 原文**没有丢**：DSH 会话日志是 append-only 的，这里只是编目，不是唯一副本。')
  lines.push('')
  lines.push('## 事件')
  lines.push('')

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    const { kind, text } = describeEvent(event)
    const size = Buffer.byteLength(JSON.stringify(event), 'utf8')
    const sizeNote = size > BIG_EVENT_BYTES ? ` (+${Math.round(size / 1024)}KB)` : ''
    const body = text.length > 0 ? `${text}${sizeNote}` : sizeNote.trim()
    lines.push(`seq=${event.seq}  ${timeOf(event)}  ${kind}  ${body}  @${index + 2}`)
  }

  return `${lines.join('\n')}\n`
}

/** 索引单元格：竖线与换行都不能出现。 */
function cell(text) {
  const flat = String(text ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim()
  return flat.length > 0 ? flat : '-'
}

/**
 * 表头说明里"以前是真的、现在变假了"的句子，以及它们的当前写法。
 *
 * 老索引文件不会因为升级而重写，所以「用户手敲的 `/compact` 不会出现在这里」这种
 * 现在已经不成立的说明会一直留在用户的 index.md 里，被 agent 当成事实读进去。
 * 每次建表/补行时顺手替换掉（纯字符串替换，命中才写盘，幂等）。
 */
const HINT_MIGRATIONS = [
  [
    '每次 `compact_context`（或命令桥的 `/compact`）折叠掉的原文都在这里留了一行。',
    '每次折叠掉的原文都在这里留了一行：插件发起的（`compact_context`、命令桥的 `/compact`）和外部发起的（手敲 `/compact`、DSH 到线自动压缩）都算。',
  ],
  [
    '「层」是从本表第一次归档算起的序号（用户自己手敲的 `/compact` 不经过插件，不会出现在这里）；**权威定位是 seq 范围**。',
    '「层」是从本表第一次归档算起的序号；来源写在「为什么压」列（外部折叠会标 `外部折叠：`，补录的再加 `（回补）`）。**权威定位是 seq 范围**。',
  ],
]

/**
 * 把老表头里已经过时的说明换成现在的措辞。
 * @param text - 索引文件全文。
 * @returns 替换后的全文；没有命中就原样返回。
 */
function migrateHints(text) {
  let out = text
  for (const [from, to] of HINT_MIGRATIONS) {
    if (out.includes(from)) out = out.replace(from, to)
  }
  return out
}

/**
 * 保证索引文件里有折叠层表；表永远排在文件末尾。
 * @param indexPath - 索引文件路径。
 * @returns 是否新建了表。
 */
export function ensureLayerSection(indexPath) {
  mkdirSync(dirname(indexPath), { recursive: true })
  if (!existsSync(indexPath)) {
    writeFileSync(indexPath, `# Memory index\n\n${LAYER_SECTION_HEAD}\n`, { encoding: 'utf8' })
    return true
  }
  const text = readFileSync(indexPath, 'utf8')
  if (text.includes(LAYER_SECTION)) {
    const migrated = migrateHints(text)
    if (migrated !== text) writeFileSync(indexPath, migrated, { encoding: 'utf8' })
    return false
  }
  const glue = text.endsWith('\n') ? '\n' : '\n\n'
  appendFileSync(indexPath, `${glue}${LAYER_SECTION_HEAD}\n`, { encoding: 'utf8' })
  return true
}

/**
 * 追加一行折叠层记录。重复的层（同原始文件、或同会话同 seq 范围）会被忽略。
 *
 * 第二道去重（seq 范围）是给「同一次折叠被两条路径各写一遍」兜底用的：
 * 实时补录、回补、工具自己写档三条路径都有可能撞车，而 seq 范围才是层的权威身份。
 * @param options - `{ indexPath, row }`。
 * @returns 是否写入。
 */
export function appendLayerRow({ indexPath, row }) {
  ensureLayerSection(indexPath)
  const text = readFileSync(indexPath, 'utf8')
  if (row.rawName && text.includes(`| ${row.rawName} |`)) return false
  const range = Number(row.missing) > 0 ? `${row.range}（缺 ${row.missing}）` : row.range
  // 比较用的是**不带**「（缺 N）」后缀的原始范围，`layerRanges` 也给的是这一种。
  const bareRange = String(row.range ?? '').trim()
  if (row.sessionId && bareRange.length > 0 && layerRanges(indexPath, row.sessionId).has(bareRange)) return false
  const line = `| ${cell(row.createdAt)} | ${cell(row.sessionId)} | ${cell(row.layer)} `
    + `| ${cell(row.nodes)} | ${cell(Number(row.tokens ?? 0).toLocaleString('en-US'))} `
    + `| ${cell(range)} | ${cell(previewOf(row.reason, 90))} | ${cell(row.rawName)} | ${cell(row.skeletonName ?? '-')} |\n`
  appendFileSync(indexPath, line, { encoding: 'utf8' })
  return true
}

/**
 * 从索引的**折叠层表**里数出某会话已有的层数。
 *
 * 只数表格本身：上半部分记忆笔记的表里也有会话 id，混进来会把层号顶到 5、6 上去
 * （第一次实测就踩到了，0.4.0 修正）。
 * @param indexPath - 索引文件路径。
 * @param sessionId - 会话 id。
 * @returns 该会话已有的层数。
 */
export function layerCount(indexPath, sessionId) {
  try {
    const text = readFileSync(indexPath, 'utf8')
    const start = text.indexOf(LAYER_SECTION)
    if (start < 0) return 0
    const body = text.slice(start)
    const needle = `| ${sessionId} |`
    return body.split('\n').filter(line => line.startsWith('| ') && line.includes(needle)).length
  } catch {
    return 0
  }
}

/**
 * 某会话已经在表里的 seq 范围集合，形如 `Set{'8..103', '111..221'}`。
 *
 * 补录时要靠它去重：同一层可能被"实时补录"写一次、"回补"又扫到一次，
 * 两张表（记忆笔记 / 折叠层表）上半部分的干扰行也必须排除，所以只从表头切起。
 * 范围单元格可能带「（缺 N）」后缀，比较前去掉。
 * @param indexPath - 索引文件路径。
 * @param sessionId - 会话 id。
 * @returns 范围字符串集合。
 */
export function layerRanges(indexPath, sessionId) {
  const ranges = new Set()
  try {
    const text = readFileSync(indexPath, 'utf8')
    const start = text.indexOf(LAYER_SECTION)
    if (start < 0) return ranges
    const needle = `| ${sessionId} |`
    for (const line of text.slice(start).split('\n')) {
      if (!line.startsWith('| ') || !line.includes(needle)) continue
      // | 时间 | 会话 | 层 | 条数 | tokens | seq 范围 | … → split 后范围在第 6 格。
      const range = String(line.split('|')[6] ?? '').split('（')[0].trim()
      if (/^\d+\.\.\d+$/.test(range)) ranges.add(range)
    }
  } catch {
    // 索引读不到就是空集合：宁可多写一层，也不要漏掉真实折叠。
  }
  return ranges
}


/**
 * 写出一层档案：原始事件 + 骨架 + 索引一行。
 * @param options - `{ dir, session, seqs, meta, indexPath }`。
 * @returns `{ rawPath, skeletonPath, bytes, missing, events }`。
 */
export function writeArchive(options) {
  const { dir, session, seqs, meta, indexPath } = options
  const spilled = writeSpill({ dir, session, seqs, meta })
  const events = []
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    if (event !== undefined) events.push({ seq, type: event.type, time: event.time, data: event.data })
  }

  const rawName = basename(spilled.path)
  const base = rawName.replace(/\.jsonl$/, '')
  let skeletonPath = ''
  try {
    const target = uniquePath(dir, base, '.md')
    const text = renderSkeleton({
      meta: {
        createdAt: meta.createdAt ?? new Date().toISOString(),
        sessionId: String((session && session.id) ?? ''),
        reason: meta.reason,
        shadowedTokens: meta.shadowedTokens,
        start: meta.start,
        end: meta.end,
        rawName,
        missing: spilled.missing,
      },
      events,
    })
    writeFileSync(target, text, { encoding: 'utf8' })
    skeletonPath = target
  } catch {
    skeletonPath = ''
  }

  if (typeof indexPath === 'string' && indexPath.length > 0) {
    try {
      appendLayerRow({
        indexPath,
        row: {
          createdAt: meta.createdAt ?? new Date().toISOString(),
          sessionId: String((session && session.id) ?? ''),
          layer: layerCount(indexPath, String((session && session.id) ?? '')) + 1,
          nodes: events.length,
          tokens: meta.shadowedTokens,
          range: `${meta.start ?? '?'}..${meta.end ?? '?'}`,
          missing: spilled.missing,
          reason: meta.reason,
          rawName,
          skeletonName: skeletonPath.length > 0 ? basename(skeletonPath) : '-',
        },
      })
    } catch {
      // 索引失败不影响档案本身。
    }
  }

  return { rawPath: spilled.path, skeletonPath, bytes: spilled.bytes, missing: spilled.missing, events }
}

/**
 * 给已经存在、但索引里还没有的档案补行（插件启动时跑一次）。
 *
 * 只补目录、不重写原始文件；旧层没有骨架就留 `-`（要骨架得看当时有没有这个功能）。
 * @param options - `{ dir, indexPath }`。
 * @returns 补了几行。
 */
export function ensureIndex({ dir, indexPath }) {
  if (typeof dir !== 'string' || dir.length === 0) return 0
  if (!existsSync(dir)) return 0
  const files = readdirSync(dir)
    .filter(name => name.startsWith('compact-') && (name.endsWith('.jsonl') || name.endsWith('.jsonl.gz')))
    .sort()
  let added = 0
  for (const name of files) {
    try {
      const header = readFirstLine(dir, name)
      if (header.length === 0) continue
      const meta = JSON.parse(header)
      if (meta && meta.kind === 'dsh-context-spill') {
        // 索引里永远记逻辑名（`.jsonl`），这样同一层的明文/压缩态不会让表分叉。
        const logical = logicalNameOf(name)
        const skeletonName = logical.replace(/\.jsonl$/, '.md')
        const wrote = appendLayerRow({
          indexPath,
          row: {
            createdAt: meta.createdAt ?? '',
            sessionId: String(meta.sessionId ?? ''),
            layer: layerCount(indexPath, String(meta.sessionId ?? '')) + 1,
            nodes: meta.shadowedNodes ?? 0,
            tokens: meta.shadowedTokens ?? 0,
            range: `${(meta.range && meta.range.start) ?? '?'}..${(meta.range && meta.range.end) ?? '?'}`,
            reason: meta.reason,
            rawName: logical,
            skeletonName: existsSync(join(dir, skeletonName)) ? skeletonName : '-',
          },
        })
        if (wrote) added += 1
      }
    } catch {
      // 单份档案坏了不该影响其它档案。
    }
  }
  return added
}
