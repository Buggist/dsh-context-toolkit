/**
 * 插件的小状态文件：**排队中的压缩** 与 **唤醒失败**。
 *
 * 为什么需要落盘：
 *   · 排队是内存里的 Map，进程一重启就凭空消失——而 agent 会以为"下一轮历史就小了"，
 *     带着错误的认知继续干活（比没压更糟）；
 *   · 唤醒失败原来只写一行日志，用户和 agent 都看不到，agent 会"以为自己会被叫醒"。
 *
 * 文件放在 spill 目录下（`<spillDir>/state.json`）：那里已经是插件的数据区、
 * 与 cwd 无关，也不会写进用户的项目目录。
 *
 * 并发假设：单进程、单 Loader。读-改-写之间没有锁，够用；跨进程同时写会以后者为准。
 *
 * @module dsh-tool-compact/state
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 状态文件里的 schema 版本。 */
export const STATE_VERSION = 1

/** 空状态（每次返回新对象，避免调用方互相污染）。 */
export function emptyState() {
  return {
    kind: 'dsh-tool-compact/state',
    version: STATE_VERSION,
    /** 已排队、尚未执行的压缩：`{ sessionId, at, reason, memoryPath }`。 */
    entries: [],
    /** 进程中断时留下的未完成项：`{ sessionId, at, reason, memoryPath }`。 */
    orphans: [],
    /** 最近一次唤醒失败：`{ at, sessionId, reason, memoryPath }` 或 null。 */
    wakeFailure: null,
  }
}

/**
 * 状态文件路径。
 * @param dir - 插件数据目录（通常是 spill 目录）。
 * @returns 绝对路径。
 */
export function statePath(dir) {
  return join(dir, 'state.json')
}

/**
 * 读状态；文件不存在或损坏时返回空状态（永不抛）。
 * @param dir - 插件数据目录。
 * @returns 规整后的状态对象。
 */
export function readState(dir) {
  const base = emptyState()
  try {
    const parsed = JSON.parse(readFileSync(statePath(dir), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return base
    return {
      ...base,
      entries: Array.isArray(parsed.entries) ? parsed.entries.filter(isEntry) : [],
      orphans: Array.isArray(parsed.orphans) ? parsed.orphans.filter(isEntry) : [],
      wakeFailure: isEntry(parsed.wakeFailure) ? parsed.wakeFailure : null,
    }
  } catch {
    return base
  }
}

/**
 * 写状态（先写临时文件再改名，避免半截 JSON）。
 * @param dir - 插件数据目录。
 * @param state - 完整状态对象。
 * @returns 是否写成功。
 */
export function writeState(dir, state) {
  try {
    mkdirSync(dir, { recursive: true })
    const path = statePath(dir)
    const temp = `${path}.tmp`
    writeFileSync(temp, `${JSON.stringify({ ...state, version: STATE_VERSION }, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
    return true
  } catch {
    return false
  }
}

/** 一条记录至少要能认出是哪个会话。 */
function isEntry(value) {
  return value !== null && typeof value === 'object' && typeof value.sessionId === 'string'
}

/**
 * 登记一条排队项。
 * @param dir - 插件数据目录。
 * @param entry - `{ sessionId, reason, memoryPath }`。
 * @returns 是否写成功。
 */
export function addEntry(dir, entry) {
  const state = readState(dir)
  const sessionId = String(entry.sessionId ?? '')
  state.entries.push({
    sessionId,
    at: new Date().toISOString(),
    reason: String(entry.reason ?? ''),
    memoryPath: String(entry.memoryPath ?? ''),
  })
  // 同一会话的新一次排队，说明上一次的中断提示与唤醒失败都已过期。
  state.orphans = state.orphans.filter(item => item.sessionId !== sessionId)
  if (state.wakeFailure !== null && state.wakeFailure.sessionId === sessionId) state.wakeFailure = null
  return writeState(dir, state)
}

/**
 * 移除一条排队项（执行完、失败、超时都算）。
 * @param dir - 插件数据目录。
 * @param sessionId - 会话 id。
 * @returns 是否写成功。
 */
export function removeEntry(dir, sessionId) {
  const state = readState(dir)
  const before = state.entries.length
  state.entries = state.entries.filter(item => item.sessionId !== String(sessionId ?? ''))
  if (state.entries.length === before) return true
  return writeState(dir, state)
}

/**
 * 把没执行完的排队项转成 orphan，供下次启动时提醒。
 * @param dir - 插件数据目录。
 * @param sessionId - 会话 id。
 * @param why - 一句话原因（写进日志/提示）。
 * @returns 是否写成功。
 */
export function parkEntry(dir, sessionId, why) {
  const state = readState(dir)
  const found = state.entries.filter(item => item.sessionId === String(sessionId ?? ''))
  if (found.length === 0) return true
  state.entries = state.entries.filter(item => item.sessionId !== String(sessionId ?? ''))
  for (const item of found) state.orphans.push({ ...item, reason: item.reason || String(why ?? '') })
  // 只留最近 5 条，避免无限增长。
  state.orphans = state.orphans.slice(-5)
  return writeState(dir, state)
}

/**
 * 记录一次唤醒失败。
 * @param dir - 插件数据目录。
 * @param failure - `{ sessionId, reason, memoryPath }`。
 * @returns 是否写成功。
 */
export function recordWakeFailure(dir, failure) {
  const state = readState(dir)
  state.wakeFailure = {
    sessionId: String(failure.sessionId ?? ''),
    at: new Date().toISOString(),
    reason: String(failure.reason ?? ''),
    memoryPath: String(failure.memoryPath ?? ''),
  }
  return writeState(dir, state)
}

/**
 * 清掉唤醒失败标记（下一次唤醒成功、或同一会话再次排队时调用）。
 * @param dir - 插件数据目录。
 * @param sessionId - 只清这个会话的；省略则清全部。
 * @returns 是否写成功。
 */
export function clearWakeFailure(dir, sessionId) {
  const state = readState(dir)
  if (state.wakeFailure === null) return true
  if (sessionId !== undefined && state.wakeFailure.sessionId !== String(sessionId)) return true
  state.wakeFailure = null
  return writeState(dir, state)
}

/**
 * 判断一条记录是否还"新鲜"。
 * @param at - ISO 时间字符串。
 * @param hours - 有效小时数。
 * @returns 是否在窗口内且可解析。
 */
export function isFresh(at, hours) {
  const time = Date.parse(String(at ?? ''))
  if (!Number.isFinite(time)) return false
  const age = Date.now() - time
  return age >= 0 && age <= hours * 3600 * 1000
}
