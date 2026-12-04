/**
 * external.js / folds.js 的单元测试：外部折叠进表 + 回补 + 去重。
 * `node tests/external.test.mjs` 直接跑，不需要 DSH 运行时。
 *
 * 钉住四条性质：
 *   · **自己人的折叠不写第二遍**（登记本消费）；
 *   · **外部折叠会进表**，理由列标明来源（命令 / 自动）；
 *   · **回补只补表里没有的层**，且回补的行带「（回补）」标记；
 *   · **同一层不会因为实时补录 + 回补撞车而写两遍**（seq 范围去重）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { layerRanges } from '../lib/archive.js'
import {
  MAX_BACKFILL_PER_PASS, createExternalFoldWatcher, externalReason, isCommandFold, reconcileSession, shadowedRangeOf,
} from '../lib/external.js'
import { clearExpect, consumeExpect, expectFold, pendingExpectations, resetExpectations } from '../lib/folds.js'

// 与 bridge.test.mjs 同一个理由：诊断日志按 `$DSH_HOME/logs/` 落盘，
// 不改指临时目录，测试就会往真实日志里写假记录。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'external-logs-'))

let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }
const checkAsync = async (name, fn) => { await fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

const temp = (prefix) => mkdtempSync(join(tmpdir(), prefix))
const waitTick = () => new Promise(resolve => setImmediate(resolve))

/** 假 ctx：`on` 返回 disposer、可以手动 emit；`root` 指向自己（模拟根作用域）。 */
function makeCtx() {
  const handlers = new Map()
  const ctx = {
    logger: { info() {} },
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
      return () => { handlers.set(event, (handlers.get(event) || []).filter(item => item !== fn)) }
    },
    emit(event, ...args) {
      for (const fn of [...(handlers.get(event) || [])]) fn(...args)
    },
    listeners(event) { return (handlers.get(event) || []).length },
  }
  ctx.root = ctx
  return ctx
}

const summaryData = (start, end, extra = {}) => ({
  shadowedRange: { start, end },
  shadowedSeqs: Array.from({ length: end - start + 1 }, (_value, index) => start + index),
  shadowedTokenCount: 1000 * (end - start + 1),
  ...extra,
})

const textEvent = (seq, type, text) => ({
  seq,
  type,
  time: 1795380000000 + seq,
  data: { message: { role: 'user', content: [{ type: 'text', text }] } },
})

/** 假 session：`eventAt` 供写档取原文，`snapshotEvents` 供回补扫描。 */
function makeSession(id, size) {
  const entries = new Map()
  for (let seq = 1; seq <= size; seq += 1) entries.set(seq, textEvent(seq, seq % 2 === 0 ? 'assistant/message' : 'user/message', `行 ${seq}`))
  return {
    id,
    eventAt: seq => entries.get(seq),
    snapshotEvents: () => [...entries.values()],
    push(event) {
      entries.set(event.seq, event)
      return event
    },
  }
}

/** 测试用配置：全部落到临时目录，绝不碰真实 ~/.dsh。 */
const settingsFor = (dir) => ({
  spill: true,
  spillDir: dir,
  memoryDir: '',
  retainRawLayers: 3,
  compressOldLayers: false,
  archiveExternalFolds: true,
  backfillExternalFolds: true,
})

const indexOf = (dir) => join(dir, 'memory', 'index.md')
const rawFiles = (dir) => readdirSync(dir).filter(name => name.endsWith('.jsonl'))
const rowsOf = (dir, sessionId) => {
  let text
  try {
    text = readFileSync(indexOf(dir), 'utf8')
  } catch {
    return []
  }
  const start = text.indexOf('## 折叠层')
  if (start < 0) return []
  return text.slice(start).split('\n').filter(line => line.startsWith('| ') && line.includes(`| ${sessionId} |`))
}

check('登记本：登记后消费一次即失，第二次不算自己人', () => {
  resetExpectations()
  const token = expectFold('session-a')
  assert.equal(pendingExpectations(), 1)
  assert.equal(consumeExpect('session-a'), true)
  assert.equal(consumeExpect('session-a'), false, '同一登记只能消费一次')
  clearExpect('session-a', token)
  assert.equal(pendingExpectations(), 0)
})

check('登记本：过期登记不会被当成自己人（否则真实外部折叠会被永久吞掉）', () => {
  resetExpectations()
  expectFold('session-b', { now: 1000, ttlMs: 50 })
  assert.equal(consumeExpect('session-b', { now: 1001 }), true)
  expectFold('session-c', { now: 1000, ttlMs: 50 })
  assert.equal(consumeExpect('session-c', { now: 2000 }), false, '过期登记必须失效')
  assert.equal(pendingExpectations({ now: 2000 }), 0)
})

check('登记本：只撤销自己的凭证，不会误伤后一次登记', () => {
  resetExpectations()
  const first = expectFold('session-d')
  expectFold('session-d')
  assert.equal(clearExpect('session-d', first), false, '旧凭证不该撤销新登记')
  assert.equal(pendingExpectations(), 1)
  resetExpectations()
})

check('来源判定：有 sourceCommandId 是命令折叠，没有是自动压缩', () => {
  assert.equal(isCommandFold({ sourceCommandId: 'cmd-1' }), true)
  assert.equal(isCommandFold({}), false)
  assert.equal(isCommandFold(undefined), false)
  assert.match(externalReason({ sourceCommandId: 'x' }), /\/compact/)
  assert.match(externalReason({}), /自动压缩/)
  assert.match(externalReason({}, { backfill: true }), /（回补）/)
})

check('shadowedRangeOf：优先用 shadowedRange，缺了就按 seqs 首尾算', () => {
  assert.deepEqual(shadowedRangeOf({ shadowedRange: { start: 3, end: 9 }, shadowedSeqs: [3, 9] }), { start: 3, end: 9 })
  assert.deepEqual(shadowedRangeOf({ shadowedSeqs: [4, 5, 8] }), { start: 4, end: 8 })
  assert.equal(shadowedRangeOf({ shadowedSeqs: [] }), undefined)
  assert.equal(shadowedRangeOf(undefined), undefined)
})

await checkAsync('实时补录：外部折叠一出现就写一层，理由标明是自动压缩', async () => {
  resetExpectations()
  const dir = temp('external-live-')
  try {
    const ctx = makeCtx()
    const stop = createExternalFoldWatcher(ctx, settingsFor(dir))
    const session = makeSession('session-live', 6)
    ctx.emit('session/event', session, { seq: 6, type: 'compaction/summary', time: 1795380000000, data: summaryData(1, 4) })
    await waitTick()

    const rows = rowsOf(dir, 'session-live')
    assert.equal(rows.length, 1, `应当只有一行，实际：${rows.join('\n')}`)
    assert.match(rows[0], /外部折叠：DSH 到线自动压缩/)
    assert.equal(rawFiles(dir).length, 1)
    assert.ok(layerRanges(indexOf(dir), 'session-live').has('1..4'))
    stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('自己人：登记过的折叠不会被补录监听写第二遍', async () => {
  resetExpectations()
  const dir = temp('external-self-')
  try {
    const ctx = makeCtx()
    const stop = createExternalFoldWatcher(ctx, settingsFor(dir))
    const session = makeSession('session-self', 6)
    expectFold('session-self')
    ctx.emit('session/event', session, { seq: 6, type: 'compaction/summary', time: 1795380000000, data: summaryData(1, 4) })
    await waitTick()
    assert.equal(rowsOf(dir, 'session-self').length, 0, '登记过就必须跳过（工具/命令桥自己会写）')
    resetExpectations()
    stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('去重：同一 seq 范围只写一层（实时补录 + 回补撞车）', async () => {
  resetExpectations()
  const dir = temp('external-dedupe-')
  try {
    const ctx = makeCtx()
    const stop = createExternalFoldWatcher(ctx, settingsFor(dir))
    const session = makeSession('session-dup', 6)
    const event = { seq: 6, type: 'compaction/summary', time: 1795380000000, data: summaryData(1, 4) }
    session.push(event)
    ctx.emit('session/event', session, event)
    await waitTick()
    assert.equal(rowsOf(dir, 'session-dup').length, 1)
    // 同一事件再来一次（重启重放之类）
    ctx.emit('session/event', session, event)
    await waitTick()
    assert.equal(rowsOf(dir, 'session-dup').length, 1, '同一范围必须只有一行')
    assert.equal(rawFiles(dir).length, 1, '不能多写一份原文')
    stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('回补：历史上漏掉的外部折叠在没有实时事件时也能补齐', async () => {
  resetExpectations()
  const dir = temp('external-backfill-')
  try {
    const ctx = makeCtx()
    const stop = createExternalFoldWatcher(ctx, settingsFor(dir))
    const session = makeSession('session-back', 12)
    session.push({ seq: 7, type: 'compaction/summary', time: 1795380000000, data: summaryData(1, 3) })
    session.push({ seq: 12, type: 'compaction/summary', time: 1795380001000, data: summaryData(4, 9) })
    // 只发一条无关事件（模拟"进程刚注意到这个会话"），回补应当由它触发。
    ctx.emit('session/event', session, { seq: 11, type: 'user/message', data: { content: [{ type: 'text', text: '继续' }] } })
    await waitTick()
    await waitTick()

    const rows = rowsOf(dir, 'session-back')
    assert.equal(rows.length, 2, `应当补两行，实际：${rows.join('\n')}`)
    assert.ok(rows.every(row => row.includes('（回补）')), '回补的行要标出来')
    assert.ok(layerRanges(indexOf(dir), 'session-back').has('1..3'))
    assert.ok(layerRanges(indexOf(dir), 'session-back').has('4..9'))
    stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('回补：只补表里没有的层，已在表里的不再写', () => {
  resetExpectations()
  const dir = temp('external-reconcile-')
  try {
    const session = makeSession('session-known', 8)
    session.push({ seq: 8, type: 'compaction/summary', time: 1795380000000, data: summaryData(1, 4) })
    const first = reconcileSession({ session, dir, indexPath: indexOf(dir) })
    assert.equal(first.added, 1)
    const second = reconcileSession({ session, dir, indexPath: indexOf(dir) })
    assert.equal(second.added, 0, '第二遍应当没有可补的层')
    assert.equal(rawFiles(dir).length, 1, '不能重复写原文')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('回补：单次最多补 MAX_BACKFILL_PER_PASS 层，剩下的留到下一轮', () => {
  resetExpectations()
  const dir = temp('external-cap-')
  try {
    const total = MAX_BACKFILL_PER_PASS + 3
    const session = makeSession('session-cap', total * 4)
    for (let index = 1; index <= total; index += 1) {
      const start = (index - 1) * 4 + 1
      session.push({ seq: index * 4, type: 'compaction/summary', time: 1795380000000 + index, data: summaryData(start, start + 2) })
    }
    const first = reconcileSession({ session, dir, indexPath: indexOf(dir) })
    assert.equal(first.added, MAX_BACKFILL_PER_PASS)
    assert.equal(first.skipped, 3)
    const second = reconcileSession({ session, dir, indexPath: indexOf(dir) })
    assert.equal(second.added, 3, '下一轮应当补完剩下的')
    assert.equal(rawFiles(dir).length, total)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('回补：只管会话自己的折叠，不从父会话继承的历史里复制存档', () => {
  resetExpectations()
  const dir = temp('external-fork-')
  try {
    const session = makeSession('session-fork', 10)
    // 模拟 fork：seq < 8 是继承来的父会话历史。
    session.isOwnSeq = seq => seq >= 8
    session.push({ seq: 5, type: 'compaction/summary', time: 1795380000000, data: summaryData(1, 4) })
    session.push({ seq: 10, type: 'compaction/summary', time: 1795380001000, data: summaryData(8, 9) })
    const result = reconcileSession({ session, dir, indexPath: indexOf(dir) })
    assert.equal(result.added, 1, '只该回补自己那一层')
    assert.ok(layerRanges(indexOf(dir), 'session-fork').has('8..9'))
    assert.ok(!layerRanges(indexOf(dir), 'session-fork').has('1..4'), '继承来的层不该复制')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('spill 关掉时不挂监听（没有存档就没有表行）', async () => {
  const dir = temp('external-off-')
  try {
    const ctx = makeCtx()
    createExternalFoldWatcher(ctx, { ...settingsFor(dir), spill: false })
    assert.equal(ctx.listeners('session/event'), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('archiveExternalFolds=false 时不挂监听，backfillExternalFolds=false 时只做实时补录', async () => {
  resetExpectations()
  const offDir = temp('external-off2-')
  const noBackfillDir = temp('external-nobackfill-')
  try {
    const offCtx = makeCtx()
    createExternalFoldWatcher(offCtx, { ...settingsFor(offDir), archiveExternalFolds: false })
    assert.equal(offCtx.listeners('session/event'), 0)

    const ctx = makeCtx()
    const stop = createExternalFoldWatcher(ctx, { ...settingsFor(noBackfillDir), backfillExternalFolds: false })
    const session = makeSession('session-nb', 10)
    session.push({ seq: 6, type: 'compaction/summary', time: 1795380000000, data: summaryData(1, 2) })
    ctx.emit('session/event', session, { seq: 10, type: 'user/message', data: { content: [{ type: 'text', text: 'x' }] } })
    await waitTick()
    await waitTick()
    assert.equal(rowsOf(noBackfillDir, 'session-nb').length, 0, '回补关掉就不该补历史')
    stop()
  } finally {
    rmSync(offDir, { recursive: true, force: true })
    rmSync(noBackfillDir, { recursive: true, force: true })
  }
})

console.log(`\n${checks} checks passed`)
