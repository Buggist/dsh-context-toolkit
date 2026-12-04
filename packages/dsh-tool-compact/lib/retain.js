/**
 * 老层瘦身：把**最近若干层之外**的原文 `.jsonl` 压成 `.jsonl.gz`。
 *
 * 为什么只压 raw、不碰骨架：日常检索走的是骨架（一行一个事件、可安全 grep），
 * raw 只在按 `@k` 展开某一条时才用——低频、精确定位、一次取几行。这种访问模式
 * 完全扛得住"先解压再取行"的代价，而骨架保持明文，常用的那条路一点没变。
 *
 * 为什么必须"先校验、再删原件"：整个插件的核心承诺是「折叠不删除任何东西」。
 * 压缩只是换存储形式，不是删除。所以流程锁死为：
 *
 *   读原文件 → gzip 到 `.gz.tmp` → 解压回来比对字节 → 一致才改名为 `.gz` 并删原件
 *
 * 任何一步失败都保留原文件。宁可多占空间，也不能出现"压坏了、原件又没了"。
 *
 * @module dsh-tool-compact/retain
 */

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

/** 原文后缀（逻辑名，索引表里记的就是这个）。 */
export const RAW_EXT = '.jsonl'

/** 压缩后的后缀。 */
export const GZIP_EXT = '.jsonl.gz'

/** 小于这个字节数的层不值得压（gzip 头+尾的开销占比太高）。 */
export const MIN_COMPRESS_BYTES = 64 * 1024

/** 备份老层时默认保留最近几层的明文。 */
export const DEFAULT_KEEP_RAW = 3

/**
 * 列出目录里的原文档案（只认 `compact-*.jsonl`，不碰 `.md`、不碰 `.gz`）。
 * @param dir - 档案目录。
 * @returns 文件名数组，按名字升序（名字里带时间戳，升序即从旧到新）。
 */
export function listRawArchives(dir) {
  if (typeof dir !== 'string' || dir.length === 0 || !existsSync(dir)) return []
  return readdirSync(dir)
    .filter(name => name.startsWith('compact-') && name.endsWith(RAW_EXT))
    .sort()
}

/**
 * 挑出该压的那几层：留下最新 `keepRaw` 个，其余从旧到新压。
 * @param names - {@link listRawArchives} 的结果。
 * @param keepRaw - 保留明文的层数（0 表示全压，负数按 0 处理）。
 * @returns 要压的文件名数组。
 */
export function pickCompressible(names, keepRaw) {
  if (!Array.isArray(names) || names.length === 0) return []
  const keep = Number.isFinite(keepRaw) ? Math.max(0, Math.floor(keepRaw)) : DEFAULT_KEEP_RAW
  const sortable = [...names].sort()
  return keep === 0 ? sortable : sortable.slice(0, Math.max(0, sortable.length - keep))
}

/** 逻辑名（`.jsonl`）→ 压缩名（`.jsonl.gz`）。 */
export function gzipNameOf(name) {
  return `${name}${'.gz'}`
}

/** 压缩名 → 逻辑名；不是压缩名就原样返回。 */
export function logicalNameOf(name) {
  return name.endsWith(GZIP_EXT) ? name.slice(0, -'.gz'.length) : name
}

/**
 * 在目录里找到某层的原文（明文优先，压缩次之）。
 * @param dir - 档案目录。
 * @param nameOrLogical - 逻辑名（`x.jsonl`）或任意同层文件名。
 * @returns 实际存在的路径；都没有时返回空串。
 */
export function resolveRawPath(dir, nameOrLogical) {
  const logical = logicalNameOf(String(nameOrLogical ?? ''))
  if (logical.length === 0) return ''
  for (const candidate of [logical, gzipNameOf(logical)]) {
    const path = join(dir, candidate)
    if (existsSync(path)) return path
  }
  return ''
}

/**
 * 读一份档案的第一行（用于补索引），自动处理压缩。
 * @param dir - 档案目录。
 * @param name - 逻辑名或实际文件名。
 * @returns 首行文本；读不到时返回空串。
 */
export function readFirstLine(dir, name) {
  try {
    const path = resolveRawPath(dir, name)
    if (path.length === 0) return ''
    const buffer = readFileSync(path)
    const text = path.endsWith('.gz') ? gunzipSync(buffer).toString('utf8') : buffer.toString('utf8')
    return text.split('\n')[0]
  } catch {
    return ''
  }
}

/**
 * 压一层，带回校验。
 * @param dir - 档案目录。
 * @param name - 原文文件名（`compact-….jsonl`）。
 * @returns `{ ok, bytesBefore, bytesAfter, error? }`；失败时原文件一定还在。
 */
export function compressArchive(dir, name) {
  const source = join(dir, name)
  const target = join(dir, gzipNameOf(name))
  const temp = `${target}.tmp`
  let bytesBefore = 0
  try {
    if (!existsSync(source)) return { ok: false, bytesBefore: 0, bytesAfter: 0, error: '原件不存在' }
    if (existsSync(target)) return { ok: false, bytesBefore: 0, bytesAfter: 0, error: '压缩件已存在' }
    const original = readFileSync(source)
    bytesBefore = original.length
    if (bytesBefore < MIN_COMPRESS_BYTES) {
      return { ok: false, bytesBefore, bytesAfter: bytesBefore, error: '太小，不值得压' }
    }
    const compressed = gzipSync(original, { level: 9 })
    writeFileSync(temp, compressed)
    // 校验：解压回来必须与原文件**逐字节**相同，行数也必须一致。
    const restored = gunzipSync(readFileSync(temp))
    if (!restored.equals(original)) throw new Error('解压校验不通过（字节不一致）')
    const beforeLines = original.toString('utf8').split('\n').length
    const afterLines = restored.toString('utf8').split('\n').length
    if (beforeLines !== afterLines) throw new Error(`解压校验不通过（行数 ${beforeLines} vs ${afterLines}）`)
    renameSync(temp, target)
    // 只有改名成功之后才删原件：中间断电最多留下一个多余的原件或一个多余的 .gz。
    rmSync(source, { force: true })
    return { ok: true, bytesBefore, bytesAfter: compressed.length }
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* 清理失败不影响原件 */ }
    return { ok: false, bytesBefore, bytesAfter: bytesBefore, error: String(error && error.message ? error.message : error) }
  }
}

/**
 * 一次瘦身：留 `keepRaw` 层明文，把更老的压掉。
 * @param options - `{ dir, keepRaw, enabled }`。
 * @returns `{ compressed, failed, savedBytes }`（`compressed` 是压掉的文件名）。
 */
export function pruneArchives({ dir, keepRaw, enabled = true } = {}) {
  const empty = { compressed: [], failed: [], savedBytes: 0 }
  if (!enabled) return empty
  const names = listRawArchives(dir)
  const targets = pickCompressible(names, keepRaw)
  if (targets.length === 0) return empty
  const compressed = []
  const failed = []
  let savedBytes = 0
  for (const name of targets) {
    const result = compressArchive(dir, name)
    if (result.ok) {
      compressed.push(name)
      savedBytes += result.bytesBefore - result.bytesAfter
    } else if (result.error !== '太小，不值得压') {
      failed.push({ name, error: result.error })
    }
  }
  return { compressed, failed, savedBytes }
}
