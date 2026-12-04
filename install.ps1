#requires -Version 5.1
<#
.SYNOPSIS
  Install or remove dsh-context-toolkit (the context-management bundle) in a DSH profile.

.DESCRIPTION
  Five idempotent steps:
    1. Prove the plugin files exist and pick the bundle tarball.
    2. Back up the profile package.json / pnpm-lock.yaml.
    3. Edit the profile manifest with node (tools/register.mjs) — text/JSON is handled by
       node because Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI and would corrupt
       the non-ASCII tarball paths already present in a profile.
       On install it also drops the legacy single-plugin entries
       (dsh-tool-compact / dsh-tool-usage): those two now ship *inside* this bundle.
    4. Run pnpm install in the profile so node_modules is rebuilt (the children are nested
       tarballs under dists/, so a plain junction is NOT enough — pnpm has to expand them).
    5. Print the restart hint.

  This script only touches files under DSH_HOME. It never writes into the DSH install dir.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -ProfileName headless
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Tarball .\dist\dsh-context-toolkit-1.0.0.tgz
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [string]$ProfileName = 'desktop',
  [string]$DshHome = '',
  [string]$Tarball = '',
  [switch]$Uninstall,
  [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'
$pluginDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$pkgName = 'dsh-context-toolkit'

function Write-Step([int]$n, [string]$text) {
  Write-Host ''
  Write-Host "[$n/5] $text" -ForegroundColor Cyan
}

Write-Host "dsh-context-toolkit installer" -ForegroundColor Green
Write-Host "  library : $pluginDir"

# ── 1. 找 DSH_HOME、profile、node、tgz ────────────────────────────────────
Write-Step 1 'resolve paths'
if ($DshHome -ne '') { }
elseif ($env:DSH_HOME) { $DshHome = $env:DSH_HOME }
else { $DshHome = Join-Path $HOME '.dsh' }
$profileDir = Join-Path $DshHome (Join-Path 'profiles' $ProfileName)
$registerScript = Join-Path $pluginDir 'tools\register.mjs'

if (-not (Test-Path $profileDir)) {
  throw "找不到 profile 目录：$profileDir`n      先启动一次 DSH（它会创建 profile），再回来跑这个脚本。"
}
if (-not (Test-Path $registerScript)) { throw "找不到 $registerScript" }

# node：优先 DSH 自带运行时（它一定有），其次 PATH
$node = $null
$runtimeRoots = @((Join-Path $DshHome 'dsh-runtimes'), (Join-Path $HOME '.dsh\dsh-runtimes')) | Select-Object -Unique
foreach ($root in $runtimeRoots) {
  if ($node) { break }
  if (-not (Test-Path $root)) { continue }
  foreach ($rt in (Get-ChildItem $root -Directory -ErrorAction SilentlyContinue)) {
    $candidate = Join-Path $rt.FullName 'dependencies\node\bin\node.exe'
    if (Test-Path $candidate) { $node = $candidate; break }
  }
}
if (-not $node) {
  $onPath = Get-Command node -ErrorAction SilentlyContinue
  if ($onPath) { $node = $onPath.Source }
}
if (-not $node) { throw '找不到 node（DSH 运行时目录里没有，PATH 上也没有）。先启动一次 DSH。' }
Write-Host "      DSH_HOME : $DshHome"
Write-Host "      profile  : $ProfileName"
Write-Host "      node     : $node"

$tarballPath = ''
if (-not $Uninstall) {
  if ($Tarball -ne '') {
    $tarballPath = if (Test-Path $Tarball) { (Resolve-Path $Tarball).Path } else { $Tarball }
  } else {
    $latest = Get-ChildItem (Join-Path $pluginDir 'dist') -Filter "$pkgName-*.tgz" -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending | Select-Object -First 1
    if ($latest) { $tarballPath = $latest.FullName }
  }
  if ($tarballPath -eq '' -or -not (Test-Path $tarballPath)) {
    throw "找不到组合包 tgz。先跑 .\build.ps1 打包，或用 -Tarball 指定路径。"
  }
  Write-Host "      tarball  : $tarballPath"
}

# ── 2. 备份 ───────────────────────────────────────────────────────────────
Write-Step 2 'back up the profile manifest'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
foreach ($name in @('package.json', 'pnpm-lock.yaml')) {
  $src = Join-Path $profileDir $name
  if (Test-Path $src) {
    $dst = "$src.bak-toolkit-$stamp"
    Copy-Item $src $dst -Force
    Write-Host "      $name -> $(Split-Path $dst -Leaf)"
  }
}

# ── 3. 改 manifest（node 代劳）────────────────────────────────────────────
Write-Step 3 'register in the profile manifest'
$modeLabel = if ($Uninstall) { 'uninstall' } else { 'install' }
$registerArgs = @($registerScript, '--profile', $profileDir, '--mode', $modeLabel)
if (-not $Uninstall) { $registerArgs += @('--tarball', $tarballPath) }
& $node @registerArgs
if ($LASTEXITCODE -ne 0) { throw "register.mjs 退出码 $LASTEXITCODE" }

# ── 4. pnpm install ───────────────────────────────────────────────────────
Write-Step 4 'rebuild node_modules (pnpm)'
if ($SkipInstall) {
  Write-Host '      skipped (-SkipInstall)'
} else {
  $pnpm = $null
  foreach ($root in $runtimeRoots) {
    if ($pnpm) { break }
    if (-not (Test-Path $root)) { continue }
    foreach ($rt in (Get-ChildItem $root -Directory -ErrorAction SilentlyContinue)) {
      $candidate = Join-Path $rt.FullName 'dependencies\pnpm\bin\pnpm.mjs'
      if (Test-Path $candidate) { $pnpm = $candidate; break }
    }
  }
  Push-Location $profileDir
  try {
    if ($pnpm) {
      Write-Host "      using bundled runtime: $pnpm"
      & $node $pnpm install --reporter=append-only
    } elseif (Get-Command pnpm -ErrorAction SilentlyContinue) {
      Write-Host '      no bundled runtime, using pnpm from PATH'
      & pnpm install
    } else {
      Write-Warning '找不到 pnpm；组合包的子插件是内嵌 tgz，必须由 pnpm 展开。'
      Write-Warning "请手动在 $profileDir 下执行 pnpm install。"
    }
    if ($LASTEXITCODE -ne 0) { Write-Warning "pnpm install 退出码 $LASTEXITCODE" }
  } finally {
    Pop-Location
  }
  $installed = Join-Path $profileDir "node_modules\$pkgName"
  if (-not $Uninstall) {
    if (Test-Path $installed) { Write-Host "      installed: $installed" }
    else { Write-Warning "node_modules 里没有 $pkgName，pnpm 可能失败了；看上面的输出。" }
  }
}

# ── 5. 收尾 ───────────────────────────────────────────────────────────────
Write-Step 5 'next step'
if ($Uninstall) {
  Write-Host '      已移除组合包。重启 DSH 后 compact_context / context_usage 会消失。' -ForegroundColor Yellow
} else {
  Write-Host '      装好了。**重启 DSH** 之后两个工具才会出现：' -ForegroundColor Yellow
  Write-Host '        · compact_context —— 让 agent 自己压缩上下文（带折叠层档案）'
  Write-Host '        · context_usage   —— 三段水位：320K 观察线 / 420K 报警线'
  Write-Host ''
  Write-Host '      验证（重启后，在任意会话里）：'
  Write-Host '        1) 让 agent 调 context_usage：能报出"上下文 N tokens / 窗口 …"即生效'
  Write-Host '        2) 让 agent 调 compact_context（dry_run=true）：只算不压，返回"预演…"即生效'
}
