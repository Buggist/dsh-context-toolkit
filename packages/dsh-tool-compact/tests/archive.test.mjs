/**
 * archive.js 的单元测试：折叠层档案（原始 + 骨架 + 索引）。
 * `node tests/archive.test.mjs` 直接跑，不需要运行时。
 *
 * 钉住三条性质：
 *   · **骨架每行有上限**——否则 grep 一次就把刚省下的 token 吐回去；
 *   · **思维过程不展开**——只标字数，避免把废弃的假设重新注入；
 *   · **索引是唯一入口**，且记忆行与折叠层表互不覆盖（折叠层表永远在文件末尾）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  appendLayerRow, describeEvent, ensureIndex, ensureLayerSection, previewOf, renderSkeleton, writeArchive,
} from '../lib/archive.js'
import { indexPath, writeMemory } from '../lib/memory.js'

let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

const temp = (prefix) => mkdtempSync(join(tmpdir(), prefix))
const makeSession = (id, entries) => ({ id, eventAt: (seq) => entries.get(seq) })

const textEvent = (seq, type, text, time = 1795380000000 + seq) => ({
  seq,
  type,
  time,
  data: { message: { role: type === 'user/message' ? 'user' : 'tool', content: [{ type: 'text', text }] } },
})

check('previewOf：换行折成一行、超长截断、去掉竖线', () => {
  const one = previewOf('第一行\n第二行\n\n第三行')
  assert.ok(!one.includes('\n'))
  assert.ok(one.includes('⏎'))
  const long = previewOf('x'.repeat(500), 100)
  assert.equal(long.length, 100)
  assert.ok(long.endsWith('…'))
  assert.ok(!previewOf('a|b').includes('|'))
})

check('describeEvent：认 v4 的两种内容形状（user 在 data.content，tool 在 data.message.content）', () => {
  const user = describeEvent({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '用户说了话' }] } })
  assert.equal(user.kind, 'user')
  assert.match(user.text, /用户说了话/)
  const tool = describeEvent({ type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: '工具输出' }] } } })
  assert.match(tool.text, /工具输出/)
})

check('describeEvent：思维过程不展开，只标字数', () => {
  const event = {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'y'.repeat(2400) }] } },
  }
  const { kind, text } = describeEvent(event)
  assert.equal(kind, 'assistant')
  assert.match(text, /reasoning 2400 字/)
  assert.ok(!text.includes('yyyy'))
})

check('describeEvent：tool/call 带工具名，tool/result 截断', () => {
  const call = describeEvent({ type: 'tool/call', data: { name: 'pwsh', arguments: '{"command":"ls"}' } })
  assert.equal(call.kind, 'call:pwsh')
  assert.match(call.text, /ls/)
  const result = describeEvent(textEvent(3, 'tool/result', 'z'.repeat(50_000)))
  assert.equal(result.kind, 'result')
  assert.equal(result.text.length, 200)
})

check('renderSkeleton：100KB 的工具结果也不会让任何一行超过 400 字符', () => {
  const events = [
    textEvent(10, 'user/message', '请帮我看一下这个长输出'),
    textEvent(11, 'tool/result', 'q'.repeat(100_000)),
    { seq: 12, type: 'assistant/message', time: 3, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'r'.repeat(9000) }] } } },
  ]
  const text = renderSkeleton({
    meta: { createdAt: '2026-11-24T00:00:00.000Z', sessionId: 'session-x', reason: 'unit', shadowedTokens: 1234, start: 10, end: 12, rawName: 'compact-a.jsonl' },
    events,
  })
  const longest = Math.max(...text.split('\n').map(line => line.length))
  assert.ok(longest <= 400, `最长行 ${longest} 字符`)
  assert.match(text, /seq=10/)
  assert.match(text, /seq=11/)
  assert.match(text, /@2/)
  assert.match(text, /append-only/)
})

check('renderSkeleton：行尾 @k 与原始文件行号一致（首条事件在第 2 行）', () => {
  const events = [textEvent(1, 'user/message', 'a'), textEvent(2, 'assistant/message', 'b')]
  const text = renderSkeleton({
    meta: { createdAt: '', sessionId: 's', reason: '', shadowedTokens: 0, start: 1, end: 2, rawName: 'r.jsonl' },
    events,
  })
  assert.match(text, /seq=1 .* @2\n/)
  assert.match(text, /seq=2 .* @3\n/)
})

check('writeArchive：写原始 + 骨架 + 索引一行', () => {
  const dir = temp('archive-')
  try {
    const entries = new Map([
      [1, textEvent(1, 'user/message', 'hello world')],
      [2, textEvent(2, 'assistant/message', 'hi there')],
    ])
    const session = makeSession('session-abc', entries)
    const index = join(dir, 'memory', 'index.md')
    const written = writeArchive({
      dir,
      session,
      seqs: [1, 2],
      meta: { createdAt: '2026-11-24T00:00:00.000Z', reason: '测试压缩', shadowedTokens: 77, start: 1, end: 2 },
      indexPath: index,
    })
    assert.ok(written.rawPath.endsWith('.jsonl'))
    assert.ok(written.skeletonPath.endsWith('.md'))
    assert.equal(written.events.length, 2)
    const files = readdirSync(dir)
    assert.equal(files.filter(name => name.endsWith('.jsonl')).length, 1)
    assert.equal(files.filter(name => name.endsWith('.md')).length, 1)
    const indexText = readFileSync(index, 'utf8')
    assert.match(indexText, /## 折叠层/)
    assert.match(indexText, /测试压缩/)
    assert.match(indexText, /session-abc/)
    // 再压一层：层号自增，行数 +1（范围必须不同——同一 seq 范围只可能是同一次折叠）
    writeArchive({
      dir,
      session,
      seqs: [1, 2],
      meta: { createdAt: '2026-11-24T01:00:00.000Z', reason: '第二层', shadowedTokens: 5, start: 3, end: 4 },
      indexPath: index,
    })
    const rows = readFileSync(index, 'utf8').split('\n').filter(line => line.startsWith('| ') && line.includes('session-abc'))
    assert.equal(rows.length, 2)
    assert.match(rows[1], /\| 2 \|/, '第二层应编号为 2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('ensureLayerSection：老索引里那句「手敲的 /compact 不会出现在这里」会被改写', () => {
  const dir = temp('archive-migrate-')
  try {
    const index = join(dir, 'index.md')
    // 0.4.3 及以前写下的表头：这句话现在是假的了。
    const legacy = [
      '# Memory index',
      '',
      '## 折叠层（archive layers）',
      '',
      '每次 `compact_context`（或命令桥的 `/compact`）折叠掉的原文都在这里留了一行。',
      '「层」是从本表第一次归档算起的序号（用户自己手敲的 `/compact` 不经过插件，不会出现在这里）；**权威定位是 seq 范围**。',
      '',
      '| 时间 | 会话 | 层 | 条数 | tokens | seq 范围 | 为什么压 | 原始文件 | 骨架 |',
      '|---|---|---|---|---|---|---|---|---|',
      '| 2026-11-22T16:59:26.167Z | session-old | 1 | 26 | 8,531 | 8..103 | old | compact-a.jsonl | compact-a.md |',
      '',
    ].join('\n')
    writeFileSync(index, legacy, 'utf8')
    ensureLayerSection(index)
    const text = readFileSync(index, 'utf8')
    assert.ok(!text.includes('不会出现在这里'), '过时说明必须被换掉')
    assert.match(text, /外部折叠会标/)
    assert.match(text, /session-old/, '老行不能动')
    // 幂等：再跑一次不该再改
    ensureLayerSection(index)
    assert.equal(readFileSync(index, 'utf8'), text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('appendLayerRow：同一份原始文件、或同会话同 seq 范围，都不会重复入目录', () => {
  const dir = temp('archive-dup-')
  try {
    const index = join(dir, 'index.md')
    const row = {
      createdAt: '2026-11-24T00:00:00.000Z',
      sessionId: 'session-dup',
      layer: 1,
      nodes: 2,
      tokens: 3,
      range: '1..2',
      reason: 'x',
      rawName: 'compact-1.jsonl',
      skeletonName: 'compact-1.md',
    }
    assert.equal(appendLayerRow({ indexPath: index, row }), true)
    assert.equal(appendLayerRow({ indexPath: index, row }), false, '同原始文件要拒绝')
    // 换一个文件名：同一次折叠被两条路径各写一遍的情况，靠 seq 范围也要拒绝。
    assert.equal(appendLayerRow({ indexPath: index, row: { ...row, layer: 2, rawName: 'compact-2.jsonl' } }), false,
      '同会话同范围必须拒绝（否则一次折叠会在表里出现两行）')
    // 别的会话同样的范围不算重复。
    assert.equal(appendLayerRow({ indexPath: index, row: { ...row, sessionId: 'session-other', rawName: 'compact-3.jsonl' } }), true)
    // 带「缺 N」后缀的范围也要认得出来是同一层。
    assert.equal(appendLayerRow({ indexPath: index, row: { ...row, range: '1..2', missing: 2, rawName: 'compact-4.jsonl' } }), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('writeArchive：某条 seq 在会话里找不到时，@k 仍与原始文件行号对齐', () => {
  const dir = temp('archive-align-')
  try {
    const entries = new Map([
      [1, textEvent(1, 'user/message', 'A')],
      [3, textEvent(3, 'assistant/message', 'C')],
    ])
    const session = makeSession('session-align', entries)
    const index = join(dir, 'memory', 'index.md')
    const written = writeArchive({
      dir,
      session,
      seqs: [1, 2, 3],
      meta: { createdAt: '2026-11-24T00:00:00.000Z', reason: '缺一条', shadowedTokens: 3, start: 1, end: 3 },
      indexPath: index,
    })
    assert.equal(written.missing, 1)
    const raw = readFileSync(written.rawPath, 'utf8').split('\n').filter(Boolean)
    const rows = readFileSync(written.skeletonPath, 'utf8').split('\n').filter(line => line.startsWith('seq='))
    assert.equal(rows.length, 2)
    for (const row of rows) {
      const k = Number(row.match(/@(\d+)$/)[1])
      const seq = Number(row.match(/seq=(\d+)/)[1])
      assert.equal(Number(JSON.parse(raw[k - 1]).seq), seq, `@${k} 指向的原始行必须就是 seq=${seq}`)
    }
    // 缺失要在骨架头和索引行里都留痕，不然这一层看起来和完整层一样。
    assert.match(readFileSync(written.skeletonPath, 'utf8'), /缺失：有 1 条/)
    assert.match(readFileSync(index, 'utf8'), /缺 1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('图片块在骨架里可见（[image 1100x760]），空白文本不渲染成 ⏎', () => {
  const imageResult = {
    seq: 9,
    type: 'tool/result',
    time: 1,
    data: { message: { role: 'tool', content: [
      { type: 'text', text: '<path>a.png</path>' },
      { type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', width: 1100, height: 760 } },
    ] } },
  }
  const { text } = describeEvent(imageResult)
  assert.match(text, /\[image 1100x760\]/)
  const blank = describeEvent({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '  \n ' }] } } })
  assert.ok(!blank.text.includes('⏎'), `空白不该渲染成 ⏎，实际：${JSON.stringify(blank.text)}`)
})

check('ensureIndex：给功能出现之前的旧档案补目录行（骨架缺失就标 -）', () => {
  const dir = temp('archive-legacy-')
  try {
    const index = join(dir, 'index.md')
    const header = {
      kind: 'dsh-context-spill',
      version: 1,
      createdAt: '2026-11-23T04:41:01.595Z',
      sessionId: 'session-old',
      reason: '旧的那次压缩',
      shadowedNodes: 196,
      shadowedTokens: 95165,
      range: { start: 5006, end: 5488 },
    }
    writeFileSync(join(dir, 'compact-20261123-044101-session.jsonl'), `${JSON.stringify(header)}\n`, 'utf8')
    const added = ensureIndex({ dir, indexPath: index })
    assert.equal(added, 1)
    const text = readFileSync(index, 'utf8')
    assert.match(text, /旧的那次压缩/)
    assert.match(text, /95,165/)
    assert.match(text, /5006\.\.5488/)
    // 幂等：再跑一次不再追加
    assert.equal(ensureIndex({ dir, indexPath: index }), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('层号只数折叠层表：记忆笔记里的同一个会话 id 不能把层号顶高', () => {
  const dir = temp('archive-count-')
  try {
    const memoryDir = join(dir, 'memory')
    const index = indexPath(memoryDir)
    // 先有一条同会话的记忆笔记（在表的上半部分）。
    writeMemory({ dir: memoryDir, session: { id: 'session-ctx' }, body: '# 笔记\n\n结论', reason: 'r' })
    const entries = new Map([[1, textEvent(1, 'user/message', 'a')]])
    const session = makeSession('session-ctx', entries)
    writeArchive({
      dir,
      session,
      seqs: [1],
      meta: { createdAt: '2026-11-24T00:00:00.000Z', reason: '第一层', shadowedTokens: 1, start: 1, end: 1 },
      indexPath: index,
    })
    const layerRow = readFileSync(index, 'utf8').split('\n').find(line => line.includes('第一层'))
    assert.match(layerRow, /\| 1 \|/, `层号应为 1，实际：${layerRow}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('索引不变式：记忆笔记的行插在折叠层表之前', () => {
  const dir = temp('archive-order-')
  try {
    const memoryDir = join(dir, 'memory')
    const first = writeMemory({ dir: memoryDir, session: { id: 'session-o' }, body: '# 笔记一\n\n结论 A', reason: 'r1' })
    ensureLayerSection(indexPath(memoryDir))
    const second = writeMemory({ dir: memoryDir, session: { id: 'session-o' }, body: '# 笔记二\n\n结论 B', reason: 'r2' })
    const text = readFileSync(indexPath(memoryDir), 'utf8')
    const sectionAt = text.indexOf('## 折叠层')
    assert.ok(sectionAt > 0, '应有折叠层表')
    assert.ok(text.indexOf('memory-' + first.path.split('memory-')[1]) < sectionAt, '第一条笔记应在表之前')
    assert.ok(text.indexOf('memory-' + second.path.split('memory-')[1]) < sectionAt, '第二条笔记也应在表之前')
    assert.equal(text.split('## 折叠层').length - 1, 1, '折叠层表只应出现一次')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${checks} checks passed`)
