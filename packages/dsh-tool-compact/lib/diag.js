/**
 * 诊断日志：桌面/Web 里 `ctx.logger` 输出看不到，所以关键路径自己再写一份文件。
 *
 * 为什么单独成模块：命令行桥（`/compact` 排队）和外部折叠补录（`external.js`）
 * 都要写同一个日志文件，两处各抄一份必然写歪（字段顺序、时间格式、编码）。
 *
 * @module dsh-tool-compact/diag
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** 日志文件名（落在 `$DSH_HOME/logs/`）。 */
export const LOG_FILE = 'tool-compact-bridge.log'

/**
 * 日志文件路径：`$DSH_HOME/logs/<LOG_FILE>`，没有 DSH_HOME 就落到当前目录下。
 * @returns 绝对或相对路径。
 */
export function logPath() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : '.'
  return join(home, 'logs', LOG_FILE)
}

/**
 * 造一个日志函数：同时投给 `ctx.logger` 和文件，任何一路失败都不影响主流程。
 * @param ctx - 插件上下文（可能没有 logger）。
 * @param prefix - 行首标签，默认 `tool-compact bridge`。
 * @returns `(message) => void`。
 */
export function createLogger(ctx, prefix = 'tool-compact bridge') {
  return (message) => {
    try {
      if (ctx && ctx.logger && typeof ctx.logger.info === 'function') ctx.logger.info(`${prefix}: ${message}`)
    } catch {
      // 忽略：logger 不该拖垮压缩
    }
    try {
      const path = logPath()
      mkdirSync(join(path, '..'), { recursive: true })
      appendFileSync(path, `${new Date().toISOString()} ${message}\n`, 'utf8')
    } catch {
      // 忽略：写不了日志不该拖垮压缩
    }
  }
}
