/**
 * bridge.js 的单元测试：用假的 ctx / commands / session 验证排队语义。
 * `node tests/bridge.test.mjs` 直接跑，不需要 DSH 运行时。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridge } from '../lib/bridge.js'
import { pendingExpectations, resetExpectations } from '../lib/folds.js'

// 诊断日志按 `$DSH_HOME/logs/` 落盘：测试必须改指临时目录，否则每跑一次就往真实日志里
// 塞一批假记录（`queued /compact for gent-nv2` 这种），以后排障会被带偏。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'bridge-logs-'))

let checks = 0
const check = async (name, fn) => { await fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/** 极简的事件总线，形状与 cordis ctx 对齐（on 返回 disposer、get 取服务）。 */
function makeCtx(commands) {
  const handlers = new Map()
  const ctx = {
    logger: { info() {} },
    commands,
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
      return () => {
        handlers.set(event, (handlers.get(event) || []).filter(existing => existing !== fn))
      }
    },
    get(name) {
      if (name === 'commands') return ctx.commands
      return undefined
    },
    emit(event, ...args) {
      for (const fn of [...(handlers.get(event) || [])]) fn(...args)
    },
    listeners(event) { return (handlers.get(event) || []).length },
  }
  return ctx
}

// 状态文件会落在 spillDir 下，测试必须指向临时目录，绝不能污染真实的 ~/.dsh/context-spill。
const STATE_DIR = mkdtempSync(join(tmpdir(), 'bridge-state-'))
process.on('exit', () => { try { rmSync(STATE_DIR, { recursive: true, force: true }) } catch { /* 忽略 */ } })

const SETTINGS = {
  bridge: 'auto',
  bridgeRetries: 0,
  bridgeTimeoutMs: 5000,
  spill: true,
  spillDir: STATE_DIR,
  wake: false,
}

/** 一个假 session：只实现 eventAt。 */
function makeSession(id, events) {
  return { id, eventAt: seq => events.get(seq) }
}

await check('空闲时执行一次 /compact，且只执行一次', async () => {
  const calls = []
  const ctx = makeCtx({
    async execute(agent, line) {
      calls.push({ agent, line })
      return { commandId: 'c1', result: { kind: 'success', text: 'Compacted 3 history items (~100 tokens).' } }
    },
  })
  const bridge = createBridge(ctx, SETTINGS)
  const agent = { id: 'agent-a' }
  const session = makeSession('session-a', new Map())
  const accepted = bridge.queue(agent, { reason: 'test', spillDir: tmpdir(), spill: false, session })
  assert.equal(accepted.accepted, true)

  ctx.emit('agent/status', { agent, status: 'running' })
  assert.equal(calls.length, 0, 'running 状态不该触发')
  ctx.emit('agent/status', { agent, status: 'idle' })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await wait(200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].line, '/compact')
  assert.equal(ctx.listeners('agent/status'), 0, '执行完要摘监听')
})

await check('同一 agent 重复排队被拒绝', async () => {
  let calls = 0
  const ctx = makeCtx({ async execute() { calls += 1; return { result: { kind: 'success', text: 'ok' } } } })
  const bridge = createBridge(ctx, SETTINGS)
  const agent = { id: 'agent-b' }
  const session = makeSession('session-b', new Map())
  assert.equal(bridge.queue(agent, { reason: '', spillDir: tmpdir(), spill: false, session }).accepted, true)
  assert.equal(bridge.queue(agent, { reason: '', spillDir: tmpdir(), spill: false, session }).accepted, false)
  ctx.emit('agent/status', { agent, status: 'idle' })
  await wait(200)
  assert.equal(calls, 1)
})

await check('别的 agent 空闲不会触发自己的排队', async () => {
  let calls = 0
  const ctx = makeCtx({ async execute() { calls += 1; return { result: { kind: 'success', text: 'ok' } } } })
  const bridge = createBridge(ctx, SETTINGS)
  const mine = { id: 'agent-c' }
  const other = { id: 'agent-d' }
  bridge.queue(mine, { reason: '', spillDir: tmpdir(), spill: false, session: makeSession('s-c', new Map()) })
  ctx.emit('agent/status', { agent: other, status: 'idle' })
  await wait(200)
  assert.equal(calls, 0)
  ctx.emit('agent/status', { agent: mine, status: 'idle' })
  await wait(200)
  assert.equal(calls, 1)
})

await check('compaction/summary 到达时把折叠区间存档落盘', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spill-test-'))
  try {
    const summaryEvent = { type: 'compaction/summary', data: { shadowedSeqs: [1, 2], shadowedTokenCount: 42, shadowedRange: { start: 1, end: 2 } } }
    const events = new Map([
      [1, { type: 'user/message', time: 1, data: { message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } } }],
      [2, { type: 'assistant/message', time: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } } }],
    ])
    const session = makeSession('session-e', events)
    const ctx = makeCtx({
      async execute() {
        // 模拟 compaction 在 execute 期间发出 summary
        ctx.emit('session/event', session, summaryEvent)
        return { result: { kind: 'success', text: 'Compacted 2 history items (~42 tokens).' } }
      },
    })
    const bridge = createBridge(ctx, SETTINGS)
    const agent = { id: 'agent-e' }
    bridge.queue(agent, { reason: 'unit', spillDir: dir, spill: true, session })
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(250)

    const { readdirSync } = await import('node:fs')
    const files = readdirSync(dir)
    // 0.4.0 起每层会写两份：原始事件 .jsonl + 骨架 .md（外加 memory/ 目录放索引）。
    const raw = files.filter(name => name.endsWith('.jsonl'))
    const skeletons = files.filter(name => name.endsWith('.md'))
    assert.equal(raw.length, 1, `expected one raw archive, got ${files.join(',')}`)
    assert.equal(skeletons.length, 1, `expected one skeleton, got ${files.join(',')}`)
    const text = readFileSync(join(dir, raw[0]), 'utf8')
    assert.match(text, /"reason":"unit"/)
    assert.match(text, /"shadowedNodes":2/)
    assert.match(text, /hello/)
    const skeleton = readFileSync(join(dir, skeletons[0]), 'utf8')
    assert.match(skeleton, /seq=1/, '骨架里应有一行 seq=1')
    assert.match(skeleton, /hello/, '骨架应保留一行预览')
    assert.match(skeleton, /append-only/, '骨架应说明原文没有丢')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('/compact 未注册（execute 返回 undefined）时安静放弃', async () => {
  const ctx = makeCtx({ async execute() { return undefined } })
  const bridge = createBridge(ctx, SETTINGS)
  const agent = { id: 'agent-f' }
  bridge.queue(agent, { reason: '', spillDir: tmpdir(), spill: false, session: makeSession('s-f', new Map()) })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await wait(200)
  assert.equal(ctx.listeners('agent/status'), 0)
})

await check('执行 /compact 时登记「自己人」身份，结束后撤销登记', async () => {
  resetExpectations()
  const dir = mkdtempSync(join(tmpdir(), 'bridge-expect-'))
  try {
    let during = null
    let after = null
    const session = makeSession('session-g', new Map())
    const ctx = makeCtx({
      async execute() {
        // 补录监听在事件到达时会消费这条登记；这里就地模拟它看到的状态。
        during = pendingExpectations()
        return { result: { kind: 'success', text: 'ok' } }
      },
    })
    const bridge = createBridge(ctx, SETTINGS)
    const agent = { id: 'agent-g' }
    bridge.queue(agent, { reason: '', spillDir: dir, spill: true, session })
    assert.equal(pendingExpectations(), 0, '排队期间不该提前登记（排队可能等十分钟，登记会过期）')
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(250)
    after = pendingExpectations()
    assert.equal(during, 1, '执行 /compact 前必须登记，否则补录监听会把它当外部折叠再写一遍')
    assert.equal(after, 0, '执行完必须撤销登记，否则之后真实的外部折叠会被误判成自己人')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${checks} checks passed`)
