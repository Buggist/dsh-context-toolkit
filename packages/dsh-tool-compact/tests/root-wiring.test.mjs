/**
 * 0.4 形状上下文的接线测试：`ctx.root` 的 getter 会抛错（Cordis 4.3，DSH 0.4），
 * 根上下文只能从 `Symbol.for('cordis.root')` 取。命令桥和外部折叠监听都必须把事件
 * 挂到 symbol 指向的根上，而不是挂在插件 ctx 上（收不到别的 agent 的事件），
 * 也不能去读 `ctx.root`（一读就抛）。
 *
 * 运行：node tests/root-wiring.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridge } from '../lib/bridge.js'
import { createExternalFoldWatcher } from '../lib/external.js'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'root-wiring-logs-'))
const ROOT = Symbol.for('cordis.root')
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

let checks = 0
const check = async (name, fn) => { await fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

/**
 * 造一个 0.4 形状的上下文：读 ctx.root 抛错，根事件总线挂在 symbol 上。
 * @param services - get() 返回的服务表。
 * @returns `{ ctx, root, pluginHandlers }`。
 */
function modernCtx(services) {
  const rootHandlers = new Map()
  const pluginHandlers = new Map()
  const makeOn = (store) => (event, fn) => {
    const list = store.get(event) || []
    list.push(fn)
    store.set(event, list)
    return () => store.set(event, (store.get(event) || []).filter(existing => existing !== fn))
  }
  const root = {
    on: makeOn(rootHandlers),
    emit(event, ...args) { for (const fn of [...(rootHandlers.get(event) || [])]) fn(...args) },
    listeners(event) { return (rootHandlers.get(event) || []).length },
  }
  const ctx = {
    logger: { info() {} },
    get: name => services[name],
    on: makeOn(pluginHandlers),
    pluginListeners(event) { return (pluginHandlers.get(event) || []).length },
  }
  Object.defineProperty(ctx, ROOT, { value: root, enumerable: false })
  Object.defineProperty(ctx, 'root', {
    get() { throw new Error('cannot get property "root" without inject') },
  })
  return { ctx, root }
}

const stateDir = mkdtempSync(join(tmpdir(), 'root-wiring-state-'))
const spillDir = join(stateDir, 'spill')
process.on('exit', () => { try { rmSync(stateDir, { recursive: true, force: true }) } catch { /* 忽略 */ } })

await check('外部折叠监听挂在 symbol 根上，且不读 ctx.root', async () => {
  const { ctx, root } = modernCtx({})
  const dispose = createExternalFoldWatcher(ctx, {
    spill: true, spillDir, memoryDir: '', archiveExternalFolds: true, backfillExternalFolds: false,
  })
  assert.equal(root.listeners('session/event'), 1, '应挂在根事件的 session/event 上')
  assert.equal(ctx.pluginListeners('session/event'), 0, '不应挂在插件自己的 ctx 上')
  dispose()
  assert.equal(root.listeners('session/event'), 0)
})

await check('命令桥用 symbol 根等 agent 空闲并执行 /compact', async () => {
  const calls = []
  const commands = {
    async execute(agent, line) {
      calls.push({ agent, line })
      return { commandId: 'c1', result: { kind: 'success', text: 'ok' } }
    },
  }
  const { ctx, root } = modernCtx({ commands })
  const bridge = createBridge(ctx, {
    bridge: 'auto', bridgeRetries: 0, bridgeTimeoutMs: 5000, spill: true, spillDir, wake: false,
  })
  const agent = { id: 'agent-m' }
  const session = { id: 'session-m', eventAt: () => undefined }
  const accepted = bridge.queue(agent, { reason: 'root wiring', spillDir, spill: false, session })
  assert.equal(accepted.accepted, true)
  assert.equal(root.listeners('agent/status'), 1, '应挂在根事件的 agent/status 上')
  root.emit('agent/status', { agent, status: 'running' })
  assert.equal(calls.length, 0)
  root.emit('agent/status', { agent, status: 'idle' })
  await wait(200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].line, '/compact')
  assert.equal(root.listeners('agent/status'), 0, '执行完要摘监听')
})

console.log(`\n${checks} checks passed`)
