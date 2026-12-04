/**
 * 组合包的 profile 登记器：把 `dsh-context-toolkit` 写进某个 DSH profile。
 *
 * 为什么用 node 而不是 PowerShell 直接改 JSON：profile 的 package.json 里常有中文路径，
 * PowerShell 5.1 会按 ANSI 读 UTF-8，`ConvertTo-Json` 一往返就把路径写成乱码（踩过）。
 * node 读写 UTF-8 是确定的，所以"改 JSON"这一步交给它，安装脚本只负责找路径和跑 pnpm。
 *
 * 用法：
 *   node tools/register.mjs --profile <dir> --tarball <abs> [--mode install|uninstall]
 *
 * 行为（幂等）：
 *   install   → dependencies["dsh-context-toolkit"] = "file:<tarball>"，
 *               dsh.profile.bundles 里加上它，**并清掉旧的单装条目**
 *               （dsh-tool-compact / dsh-tool-usage 现在由组合包提供，
 *                 留着会和子包重名冲突，两个同名包各插一行 Loader，工具会注册两遍）
 *   uninstall → 移除组合包及其 bundles 行（不动其它插件）
 *
 * 退出码：0 成功；2 参数/文件问题（脚本会把原因打到 stderr）。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PKG = 'dsh-context-toolkit'
const LEGACY = ['dsh-tool-compact', 'dsh-tool-usage']

/** 解析命令行：只认 `--k v` 形式。 */
function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[key.slice(2)] = true
    else { out[key.slice(2)] = next; i += 1 }
  }
  return out
}

/** 文件路径 → profile 里记的 `file:` 写法（统一正斜杠）。 */
function toFileSpec(path) {
  return `file:${path.replace(/\\/g, '/')}`
}

/** 读 JSON（容忍 BOM）。 */
function readJson(path) {
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(raw)
}

const args = parseArgs(process.argv.slice(2))
const mode = args.mode === 'uninstall' ? 'uninstall' : 'install'
const profileDir = typeof args.profile === 'string' ? args.profile : ''
const tarball = typeof args.tarball === 'string' ? args.tarball : ''

if (profileDir.length === 0) {
  console.error('缺少 --profile <profile 目录>')
  process.exit(2)
}
if (mode === 'install' && tarball.length === 0) {
  console.error('缺少 --tarball <组合包 tgz 的绝对路径>')
  process.exit(2)
}
if (mode === 'install' && !existsSync(tarball)) {
  console.error(`找不到 tgz：${tarball}`)
  process.exit(2)
}

const manifestPath = join(profileDir, 'package.json')
if (!existsSync(manifestPath)) {
  console.error(`找不到 ${manifestPath}：目标 profile 还没被 DSH 创建过（先启动一次 DSH）。`)
  process.exit(2)
}

const { json } = { json: readJson(manifestPath) }
const removed = []

json.dsh = json.dsh && typeof json.dsh === 'object' ? json.dsh : {}
json.dsh.profile = json.dsh.profile && typeof json.dsh.profile === 'object' ? json.dsh.profile : {}
const bundles = Array.isArray(json.dsh.profile.bundles) ? json.dsh.profile.bundles : []
json.dependencies = json.dependencies && typeof json.dependencies === 'object' ? json.dependencies : {}

if (mode === 'install') {
  json.dependencies[PKG] = toFileSpec(tarball)
  // 旧的两个单装条目必须清掉：同一个包名既能被组合包依赖、又被 profile 直接依赖时，
  // node_modules 里会出现两份，Loader 会把两个子包各插一行、工具注册两次。
  for (const name of LEGACY) {
    if (Object.prototype.hasOwnProperty.call(json.dependencies, name)) {
      delete json.dependencies[name]
      removed.push(`dependencies.${name}`)
    }
  }
  const kept = bundles.filter((name) => {
    if (LEGACY.includes(name)) { removed.push(`dsh.profile.bundles 里的 ${name}`); return false }
    return true
  })
  if (!kept.includes(PKG)) kept.push(PKG)
  json.dsh.profile.bundles = kept
} else {
  delete json.dependencies[PKG]
  json.dsh.profile.bundles = bundles.filter((name) => name !== PKG)
}

writeFileSync(manifestPath, `${JSON.stringify(json, null, 2)}\n`, 'utf8')

console.log(JSON.stringify({
  mode,
  manifestPath,
  package: PKG,
  bundles: json.dsh.profile.bundles,
  legacyRemoved: removed,
  hasToolkit: Object.prototype.hasOwnProperty.call(json.dependencies, PKG),
}, null, 2))
