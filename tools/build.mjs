/**
 * 打包组合包：把两个子插件装进 node_modules（npm 的 bundledDependencies 机制），再打根包。
 *
 * 关键教训（2026-12-02 实测）：**不要**用 `dependencies: {"x": "file:./dists/x.tgz"}` 的写法。
 * pnpm 会把这种相对路径按「安装者（profile）目录」解析，而不是按解包后的包目录，
 * 于是 `pnpm install` 直接 ENOENT 找不到 `dists/x.tgz`。
 * 正确做法与 azure 组合包一致：子包放进 `node_modules/<name>/`，根 package.json 用
 * **普通版本号** + `bundledDependencies` 声明——tgz 里自带 node_modules，安装时不需要网络。
 *
 * 用法：node tools/build.mjs
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const modulesDir = join(root, 'node_modules')
const distsDir = join(root, 'dists')
const outDir = join(root, 'dist')
const scratch = join(root, '.scratch-pack')

/**
 * 两个子插件的源目录：优先本仓库的 `packages/<名字>/`（发布快照，克隆下来就能打包），
 * 找不到再退回并列的工作区目录（开发时的布局）。
 */
const CHILDREN = ['dsh-tool-compact', 'dsh-tool-usage'].map((name) => {
  const vendored = resolve(root, 'packages', name)
  const dir = existsSync(join(vendored, 'package.json')) ? vendored : resolve(root, '..', name)
  return { package: name, dir }
})

/** 跑一条命令，失败就抛（并带上输出）。 */
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', shell: false })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 失败（${result.status}）\n${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
}

/**
 * 找 npm 的 JS 入口（npm-cli.js）。
 *
 * 为什么不用 `npm.cmd`：Node 22+ 在 Windows 上拒绝 spawn `.cmd`（EINVAL，
 * CVE-2024-27980 的修复），除非开 `shell: true`，而 shell 会让带空格/中文的路径
 * 再走一遍 cmd 的引号规则。
 */
function findNpmCli() {
  const candidates = []
  if (process.env.npm_execpath && process.env.npm_execpath.endsWith('.js')) candidates.push(process.env.npm_execpath)
  const nodeDir = dirname(process.execPath)
  candidates.push(
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  )
  for (const dir of (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    if (dir.trim() === '') continue
    candidates.push(
      join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(dir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    )
  }
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return ''
}

function npm(args, cwd) {
  const cli = findNpmCli()
  if (cli) return run(process.execPath, [cli, ...args], cwd)
  if (process.platform !== 'win32') return run('npm', args, cwd)
  throw new Error('找不到 npm-cli.js；请在 PATH 上装一个带 npm 的 node 后重试。')
}

/**
 * 找 tar 可执行文件。
 *
 * PATH 上的第一个 `tar` 不一定是 Windows 自带的那个：装了 Git for Windows 时
 * `Git\usr\bin\tar.exe`（GNU tar 的 MSYS 版）常排在前面，它把 `C:\…` 当成**远程主机名**
 * （报 `Cannot connect to C: resolve failed`），于是绝对路径解包全部失败。
 * 所以 Windows 上优先用 System32 里的 bsdtar（认盘符），找不到才退回 PATH。
 * @returns tar 的命令名或绝对路径。
 */
function findTar() {
  if (process.platform === 'win32') {
    const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    if (existsSync(system)) return system
  }
  return 'tar'
}

const TAR = findTar()

/** 解 tarball 到目标目录（tar 在 Windows 10+ 自带）。 */
function untar(tarball, destination) {
  mkdirSync(destination, { recursive: true })
  run(TAR, ['-xzf', tarball, '-C', destination], dirname(tarball))
}

mkdirSync(outDir, { recursive: true })
mkdirSync(modulesDir, { recursive: true })
mkdirSync(distsDir, { recursive: true })
if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true })
mkdirSync(scratch, { recursive: true })

const rootManifestPath = join(root, 'package.json')
const rootManifest = JSON.parse(readFileSync(rootManifestPath, 'utf8').replace(/^\uFEFF/, ''))

// 先读所有子包的版本：build-info.json 要一次性写全（组合包 + 两个子包），
// 这样插件运行时能报出"这一套是什么"，而不只是"我自己是哪版"。
const manifests = new Map()
for (const child of CHILDREN) {
  const manifestPath = join(child.dir, 'package.json')
  if (!existsSync(manifestPath)) throw new Error(`找不到子插件目录：${child.dir}`)
  manifests.set(child.package, JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')))
}
const versionOf = name => manifests.get(name)?.version ?? ''
/** 一次构建只有一个时间戳：两个子包各写各的，会让"构建于"看起来像两次发布。 */
const builtAt = new Date().toISOString()

const versions = []
for (const child of CHILDREN) {
  const manifest = manifests.get(child.package)
  const childDist = join(child.dir, 'dist')
  mkdirSync(childDist, { recursive: true })
  const packed = join(childDist, `${manifest.name}-${manifest.version}.tgz`)
  if (existsSync(packed)) rmSync(packed)

  // 打包前塞一份 build-info.json（它在 package.json 的 files 里，所以会进 tgz）；
  // 打完立刻删掉，源码目录保持干净（fossil / git 都不该看见它）。
  const infoPath = join(child.dir, 'lib', 'build-info.json')
  writeFileSync(infoPath, `${JSON.stringify({
    toolkit: rootManifest.version,
    compact: versionOf('dsh-tool-compact'),
    usage: versionOf('dsh-tool-usage'),
    builtAt,
  }, null, 2)}\n`, 'utf8')
  try {
    npm(['pack', '--pack-destination', childDist], child.dir)
  } finally {
    rmSync(infoPath, { force: true })
  }
  if (!existsSync(packed)) throw new Error(`npm pack 没产出 ${packed}`)

  // 装进 node_modules/<name>：bundledDependencies 靠的就是这个目录。
  const target = join(modulesDir, manifest.name)
  if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  const staging = join(scratch, manifest.name)
  untar(packed, staging)
  cpSync(join(staging, 'package'), target, { recursive: true })

  // dists/ 只是留一份人可读的副本 + 版本账本（不打进 tgz）。
  cpSync(packed, join(distsDir, `${manifest.name}.tgz`))
  versions.push({ name: manifest.name, version: manifest.version })
  console.log(`  · ${manifest.name}@${manifest.version} -> node_modules/${manifest.name}`)
}

// 根 package.json 的依赖与 bundledDependencies 跟着子包版本走
rootManifest.dependencies = {}
for (const v of versions) rootManifest.dependencies[v.name] = v.version
rootManifest.bundledDependencies = versions.map(v => v.name)
writeFileSync(rootManifestPath, `${JSON.stringify(rootManifest, null, 2)}\n`, 'utf8')

writeFileSync(
  join(distsDir, 'VERSIONS.md'),
  [
    '# 内嵌子插件版本',
    '',
    '这两个子插件由 `node tools/build.mjs` 从各自仓库现打，然后装进本包的 `node_modules/<名字>/`，',
    '并按 npm 的 `bundledDependencies` 机制打进组合包 tgz——所以安装时**不需要网络**，也不需要单独分发。',
    '',
    '| 子插件 | 版本 |',
    '|---|---|',
    ...versions.map(v => `| ${v.name} | **${v.version}** |`),
    '',
    `生成时间：${new Date().toISOString()}`,
    '',
  ].join('\n'),
  'utf8',
)

for (const name of readdirSync(outDir)) {
  if (name.startsWith('dsh-context-toolkit-') && name.endsWith('.tgz')) rmSync(join(outDir, name))
}
npm(['pack', '--pack-destination', outDir], root)
rmSync(scratch, { recursive: true, force: true })
console.log(`\n组合包：dist/dsh-context-toolkit-${rootManifest.version}.tgz`)
