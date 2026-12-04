/**
 * 老层瘦身（`lib/retain.js`）的单元测试：`node tests/retain.test.mjs` 直接跑。
 *
 * 钉住的是那条不能让的底线：**先解压校验、再删原件**。
 * 所以失败路径的断言比成功路径更重要——每一种失败都必须留下原文件。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

import {
  MIN_COMPRESS_BYTES, compressArchive, gzipNameOf, listRawArchives, logicalNameOf, pickCompressible,
  pruneArchives, readFirstLine, resolveRawPath,
} from '../lib/retain.js'
import { ensureIndex } from '../lib/archive.js'

let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

// 临时目录放在系统 tmp 下（测试产物，跑完就删）。
const made = []
const tempDir = (tag) => {
  const dir = mkdtempSync(join(tmpdir(), `dsh-retain-${tag}-`))
  made.push(dir)
  return dir
}
const bigText = () => {
  const line = JSON.stringify({ seq: 1, type: 'assistant/message', data: { text: 'x'.repeat(400) } })
  const lines = []
  let bytes = 0
  while (bytes < MIN_COMPRESS_BYTES + 32 * 1024) {
    lines.push(line)
    bytes += line.length + 1
  }
  return `${lines.join('\n')}\n`
}

check('pickCompressible：留最新 3 层，压更老的（按名字升序即从旧到新）', () => {
  assert.deepEqual(pickCompressible(['a.jsonl', 'b.jsonl', 'c.jsonl', 'd.jsonl'], 3), ['a.jsonl'])
  assert.deepEqual(pickCompressible(['a.jsonl', 'b.jsonl'], 3), [])
  assert.deepEqual(pickCompressible(['a.jsonl', 'b.jsonl', 'c.jsonl'], 0), ['a.jsonl', 'b.jsonl', 'c.jsonl'])
  assert.deepEqual(pickCompressible([], 3), [])
})

check('文件名互转：.jsonl ↔ .jsonl.gz', () => {
  assert.equal(gzipNameOf('x.jsonl'), 'x.jsonl.gz')
  assert.equal(logicalNameOf('x.jsonl.gz'), 'x.jsonl')
  assert.equal(logicalNameOf('x.jsonl'), 'x.jsonl')
})

check('roundtrip：压成功 → .gz 在、原件不在、解压后逐字节相同', () => {
  const dir = tempDir('ok')
  const text = bigText()
  writeFileSync(join(dir, 'compact-20260101-000000-s.jsonl'), text, 'utf8')
  const result = compressArchive(dir, 'compact-20260101-000000-s.jsonl')
  assert.equal(result.ok, true, result.error)
  assert.ok(result.bytesAfter < result.bytesBefore / 2, '压缩率应该明显（JSONL 重复度高）')
  assert.ok(existsSync(join(dir, 'compact-20260101-000000-s.jsonl.gz')))
  assert.ok(!existsSync(join(dir, 'compact-20260101-000000-s.jsonl')), '原件应该已被删掉')
  const restored = gunzipSync(readFileSync(join(dir, 'compact-20260101-000000-s.jsonl.gz'))).toString('utf8')
  assert.equal(restored, text)
  assert.ok(!existsSync(join(dir, 'compact-20260101-000000-s.jsonl.gz.tmp')), '临时文件不该留下')
})

check('太小的层不压，原件保持不动', () => {
  const dir = tempDir('small')
  writeFileSync(join(dir, 'compact-a.jsonl'), '{"seq":1}\n', 'utf8')
  const result = compressArchive(dir, 'compact-a.jsonl')
  assert.equal(result.ok, false)
  assert.equal(result.error, '太小，不值得压')
  assert.ok(existsSync(join(dir, 'compact-a.jsonl')))
  assert.ok(!existsSync(join(dir, 'compact-a.jsonl.gz')))
})

check('目标 .gz 已存在时不动手（避免覆盖一份已有档案）', () => {
  const dir = tempDir('exists')
  writeFileSync(join(dir, 'compact-a.jsonl'), bigText(), 'utf8')
  writeFileSync(join(dir, 'compact-a.jsonl.gz'), 'already here', 'utf8')
  const result = compressArchive(dir, 'compact-a.jsonl')
  assert.equal(result.ok, false)
  assert.equal(result.error, '压缩件已存在')
  assert.equal(readFileSync(join(dir, 'compact-a.jsonl.gz'), 'utf8'), 'already here')
  assert.ok(existsSync(join(dir, 'compact-a.jsonl')))
})

check('改名失败时保留原件（磁盘上已有同名目录）', () => {
  const dir = tempDir('rename')
  const name = 'compact-b.jsonl'
  writeFileSync(join(dir, name), bigText(), 'utf8')
  mkdirSync(join(dir, `${name}.gz`)) // 占住目标名：rename 必然失败
  const result = compressArchive(dir, name)
  assert.equal(result.ok, false)
  assert.ok(existsSync(join(dir, name)), '失败必须保留原件')
  assert.ok(!existsSync(join(dir, `${name}.gz.tmp`)), '临时文件必须清掉')
})

check('resolveRawPath / readFirstLine：明文与压缩两种形态都能读', () => {
  const dir = tempDir('read')
  const header = JSON.stringify({ kind: 'dsh-context-spill', sessionId: 's', shadowedNodes: 3, shadowedTokens: 42, range: { start: 1, end: 9 }, reason: 'r', createdAt: '2026-01-01T00:00:00.000Z' })
  writeFileSync(join(dir, 'compact-plain.jsonl'), `${header}\n{"seq":1}\n`, 'utf8')
  writeFileSync(join(dir, 'compact-gz.jsonl'), `${header}\n${bigText()}`, 'utf8')
  assert.equal(compressArchive(dir, 'compact-gz.jsonl').ok, true)
  assert.ok(resolveRawPath(dir, 'compact-plain.jsonl').endsWith('.jsonl'))
  assert.ok(resolveRawPath(dir, 'compact-gz.jsonl').endsWith('.jsonl.gz'))
  assert.equal(resolveRawPath(dir, 'compact-missing.jsonl'), '')
  assert.equal(readFirstLine(dir, 'compact-plain.jsonl'), header)
  assert.equal(readFirstLine(dir, 'compact-gz.jsonl'), header, '压缩层也要能读出首行')
})

check('pruneArchives：只压超出保留窗口的，保留最近 N 层明文', () => {
  const dir = tempDir('prune')
  const names = ['compact-1.jsonl', 'compact-2.jsonl', 'compact-3.jsonl', 'compact-4.jsonl', 'compact-5.jsonl']
  for (const name of names) writeFileSync(join(dir, name), bigText(), 'utf8')
  const result = pruneArchives({ dir, keepRaw: 2 })
  assert.deepEqual(result.compressed.sort(), ['compact-1.jsonl', 'compact-2.jsonl', 'compact-3.jsonl'])
  assert.deepEqual(result.failed, [])
  assert.ok(result.savedBytes > 0)
  for (const name of ['compact-4.jsonl', 'compact-5.jsonl']) assert.ok(existsSync(join(dir, name)), `${name} 应保留明文`)
  assert.ok(existsSync(join(dir, 'compact-1.jsonl.gz')))
})

check('pruneArchives：开关关掉时什么都不做', () => {
  const dir = tempDir('off')
  writeFileSync(join(dir, 'compact-1.jsonl'), bigText(), 'utf8')
  writeFileSync(join(dir, 'compact-2.jsonl'), bigText(), 'utf8')
  const result = pruneArchives({ dir, keepRaw: 0, enabled: false })
  assert.deepEqual(result.compressed, [])
  assert.equal(statSync(join(dir, 'compact-1.jsonl')).size > 0, true)
})

check('ensureIndex 认得压缩层，并且索引里记的是逻辑名 .jsonl', () => {
  const dir = tempDir('index')
  const header = JSON.stringify({ kind: 'dsh-context-spill', sessionId: 's1', shadowedNodes: 5, shadowedTokens: 99, range: { start: 3, end: 20 }, reason: 'test', createdAt: '2026-02-02T00:00:00.000Z' })
  writeFileSync(join(dir, 'compact-20260202-000000-s1.jsonl'), `${header}\n${bigText()}`, 'utf8')
  assert.equal(compressArchive(dir, 'compact-20260202-000000-s1.jsonl').ok, true)
  const indexPath = join(dir, 'index.md')
  const added = ensureIndex({ dir, indexPath })
  assert.equal(added, 1)
  const index = readFileSync(indexPath, 'utf8')
  const row = index.split('\n').find(line => line.includes('compact-20260202-000000-s1')) ?? ''
  assert.ok(row.includes('compact-20260202-000000-s1.jsonl'), '索引记逻辑名')
  assert.ok(!row.includes('.jsonl.gz'), '表里的文件名不该带压缩后缀')
})

for (const dir of made) rmSync(dir, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
