#requires -Version 5.1
<#
.SYNOPSIS
  把 dsh-tool-compact（agent 自主压缩上下文工具）注册进 / 移除出某个 DSH profile。

.DESCRIPTION
  注册时做四件事，全部幂等，可重复运行：
    1. 检查插件本体完整
    2. 备份 profile 的 package.json -> package.json.bak
    3. 在 dependencies 与 dsh.profile.bundles 里登记本插件（按文本定点插入，不重写整份 JSON）
    4. 在 profile 目录跑一次 pnpm install 重建 node_modules 里的符号链接

  为什么第 3 步不做 JSON 往返：Windows PowerShell 5.1 的 Get-Content 默认按 ANSI 代码页
  读取没有 BOM 的文件，`Get-Content -Raw | ConvertFrom-Json | ConvertTo-Json | 写回` 会把
  profile 里已有的中文路径（例如 file:.../DSH工作区/插件/....tgz）写成乱码，pnpm 随后报
  ENOENT。本脚本改为显式按 UTF-8 读取 + 定点插入，写完再解析一次并检查 U+FFFD 做校验。

  本脚本只碰 DSH_HOME 下的 profile 文件，不碰 DSH 安装目录。
  改完需要重启 DSH 才会加载（host 侧插件在启动时解析）。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -ProfileName headless
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Tarball .\dist\dsh-tool-compact-0.1.1.tgz
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [string]$ProfileName = 'desktop',
  [string]$DshHome = '',
  [switch]$SkipInstall,
  [switch]$Uninstall,
  # 走 tgz 标准路线：给出 .tgz 路径（相对本目录或绝对），依赖写成 file:<绝对路径>。
  # 不给则用 link:<本目录>（开发用，改代码重启即生效）。
  [string]$Tarball = ''
)

$ErrorActionPreference = 'Stop'

$pkgName   = 'dsh-tool-compact'
$pluginDir = $PSScriptRoot

if (-not $DshHome) {
  if ($env:DSH_HOME) { $DshHome = $env:DSH_HOME }
  else { $DshHome = Join-Path $HOME '.dsh' }
}

$profileDir   = Join-Path $DshHome (Join-Path 'profiles' $ProfileName)
$manifestPath = Join-Path $profileDir 'package.json'
$utf8NoBom    = New-Object System.Text.UTF8Encoding($false)

# 依赖写法取决于模式：tgz → file:<绝对路径>；否则 link:<本目录>
$tarballPath = ''
if ($Tarball -ne '') {
  $tarballPath = if ([System.IO.Path]::IsPathRooted($Tarball)) { $Tarball } else { Join-Path $pluginDir $Tarball }
  if (-not (Test-Path $tarballPath)) { throw "找不到 tgz：$tarballPath（先跑 npm pack --pack-destination dist）" }
  $tarballPath = (Resolve-Path $tarballPath).Path
  $linkSpec = 'file:' + ($tarballPath -replace '\\', '/')
} else {
  $linkSpec = 'link:' + ($pluginDir -replace '\\', '/')
}
$modeLabel = if ($Tarball -ne '') { "tgz ($tarballPath)" } else { "link ($pluginDir)" }

function Write-Step($n, $text) { Write-Host ("[{0}/4] {1}" -f $n, $text) }

function Read-ManifestText($path) {
  return [System.IO.File]::ReadAllText($path, (New-Object System.Text.UTF8Encoding($false)))
}

# 在 JSON 的某个对象/数组**末尾**追加一行，只改 body 区段，不重排已有内容。
# 失败（找不到该块）返回 $null。
function Append-ToBlock([string]$source, [string]$openPattern, [string]$closeChar, [string]$indent, [string]$entry) {
  $pattern = $openPattern + '(?<body>[\s\S]*?)(?<tail>\s*)' + [regex]::Escape($closeChar)
  $m = [regex]::Match($source, $pattern)
  if (-not $m.Success) { return $null }
  $bodyGroup = $m.Groups['body']
  $body = $bodyGroup.Value.TrimEnd()
  if ($body.Trim().Length -eq 0) {
    $newBody = "`n$indent$entry"
  } else {
    $sep = if ($body.EndsWith(',')) { '' } else { ',' }
    $newBody = $body + $sep + "`n$indent$entry"
  }
  return $source.Substring(0, $bodyGroup.Index) + $newBody + $source.Substring($bodyGroup.Index + $bodyGroup.Length)
}

$verb = if ($Uninstall) { '卸载' } else { '安装' }
Write-Host "dsh-tool-compact $verb 脚本"
Write-Host "  DSH_HOME   : $DshHome"
Write-Host "  profile    : $ProfileName"
Write-Host "  安装模式   : $modeLabel"
Write-Host ""

if (-not $Uninstall) {
  Write-Step 1 '检查插件本体'
  if ($Tarball -ne '') {
    Write-Host "      tgz 已确认存在"
  } else {
    foreach ($f in @('package.json', 'cordis.patch.yml', 'lib\index.js', 'lib\plan.js', 'lib\spill.js', 'lib\bridge.js', 'lib\memory.js', 'lib\wake.js', 'lib\state.js')) {
      if (-not (Test-Path (Join-Path $pluginDir $f))) { throw "找不到 $pluginDir\$f —— 插件文件不完整。" }
    }
    Write-Host "      OK"
  }
} else {
  Write-Step 1 '跳过插件本体检查（卸载模式）'
}

Write-Step 2 '检查 profile'
if (-not (Test-Path $manifestPath)) {
  throw "找不到 $manifestPath —— 请先启动一次 DSH（让它创建 $ProfileName profile），再运行本脚本。"
}
Copy-Item $manifestPath ($manifestPath + '.bak') -Force
Write-Host "      已备份 package.json -> package.json.bak"

Write-Step 3 $(if ($Uninstall) { '移除依赖与组合包' } else { '登记依赖与组合包' })

$text = Read-ManifestText $manifestPath
$quoteName = [regex]::Escape('"' + $pkgName + '"')
$changed = $false

if ($Uninstall) {
  $lines = $text -split "`n"
  $kept = @($lines | Where-Object { $_ -notmatch $quoteName })
  if ($kept.Count -ne $lines.Count) {
    $text = ($kept -join "`n")
    # 删掉的若是最后一项，前一项会多出一个尾逗号；顺手修掉 JSON 的尾逗号。
    $text = [regex]::Replace($text, ',\s*(\r?\n\s*[}\]])', '$1')
    $changed = $true
    Write-Host "      - 已移除 $pkgName 的依赖行与组合包行"
  } else {
    Write-Host "      = 本就不含 $pkgName"
  }
} else {
  $depSpec = '"' + $pkgName + '": "' + $linkSpec + '"'
  $bundleEntry = '"' + $pkgName + '"'

  if ($text -match $quoteName) {
    # 已登记：只在链接指向变了的时候改写那一行。
    $current = [regex]::Match($text, '"' + [regex]::Escape($pkgName) + '"\s*:\s*"([^"]*)"')
    if ($current.Success -and $current.Groups[1].Value -ne $linkSpec) {
      $text = $text.Replace($current.Groups[1].Value, $linkSpec)
      $changed = $true
      Write-Host "      ~ dependencies.$pkgName 更新为 $linkSpec"
    } else {
      Write-Host "      = dependencies.$pkgName 已就位"
    }
  } else {
    # 追加到对象/数组末尾，且**每次都在当前文本上重新匹配**——这样两次插入互不影响索引。
    $text = Append-ToBlock $text '"dependencies"\s*:\s*\{' '}' '    ' $depSpec
    if ($null -eq $text) { throw "profile 的 package.json 里没有 dependencies 对象，无法登记。" }
    $text = Append-ToBlock $text '"bundles"\s*:\s*\[' ']' '        ' $bundleEntry
    if ($null -eq $text) { throw "profile 的 package.json 里没有 dsh.profile.bundles 数组，无法登记。" }
    $changed = $true
    Write-Host "      + dependencies.$pkgName = $linkSpec"
    Write-Host "      + dsh.profile.bundles 追加 $pkgName"
  }
}

if ($changed) {
  [System.IO.File]::WriteAllText($manifestPath, $text, $utf8NoBom)
  # 写完立刻按 UTF-8 解析一次，确认既没写坏 JSON，也没写坏中文。
  $verify = Read-ManifestText $manifestPath
  try { $null = $verify | ConvertFrom-Json } catch { throw "写入后 package.json 无法解析：$($_.Exception.Message)" }
  if ([regex]::IsMatch($verify, '\uFFFD')) { throw "写入后出现了 U+FFFD 替换字符，说明编码被破坏，请用 package.json.bak 回滚。" }
  Write-Host "      已写入 $manifestPath（UTF-8 无 BOM，已校验）"
} else {
  Write-Host "      无需改动"
}

Write-Step 4 '重建 node_modules 链接'
if ($SkipInstall) {
  Write-Host "      已按 -SkipInstall 跳过"
} else {
  $node = $null
  $pnpm = $null
  $runtimeRoots = @((Join-Path $DshHome 'dsh-runtimes'), (Join-Path $HOME '.dsh\dsh-runtimes'))
  foreach ($root in ($runtimeRoots | Select-Object -Unique)) {
    if ($node -and $pnpm) { break }
    if (-not (Test-Path $root)) { continue }
    foreach ($rt in (Get-ChildItem $root -Directory -ErrorAction SilentlyContinue)) {
      $dep = Join-Path $rt.FullName 'dependencies'
      $n = Join-Path $dep 'node\bin\node.exe'
      $p = Join-Path $dep 'pnpm\bin\pnpm.mjs'
      if ((Test-Path $n) -and (Test-Path $p)) { $node = $n; $pnpm = $p; break }
    }
  }

  $installed = Join-Path $profileDir "node_modules\$pkgName"
  if ($node -and $pnpm) {
    Write-Host "      使用 DSH 自带运行时: $pnpm"
    Push-Location $profileDir
    try {
      & $node $pnpm install --reporter=append-only
      if ($LASTEXITCODE -ne 0) { Write-Warning "pnpm install 退出码 $LASTEXITCODE" }
    } finally {
      Pop-Location
    }
  } else {
    $onPath = Get-Command pnpm -ErrorAction SilentlyContinue
    if ($onPath) {
      Write-Host "      未找到 DSH 自带运行时，改用 PATH 上的 pnpm"
      Push-Location $profileDir
      try { & pnpm install } finally { Pop-Location }
    } else {
      Write-Warning "找不到 pnpm（DSH 运行时也还没生成）。"
    }
  }

  # pnpm 失败也还有救：插件没有依赖，一个目录联接就够 loader 解析到它。
  if (-not (Test-Path $installed)) {
    if ($Uninstall) {
      Write-Host "      无需删除（链接本就不存在）"
    } else {
      try {
        New-Item -ItemType Junction -Path $installed -Target $pluginDir -ErrorAction Stop | Out-Null
        Write-Host "      pnpm 没建成链接，已改用目录联接（Junction）兜底"
      } catch {
        Write-Warning "无法建立 $installed —— 请手动在 $profileDir 下执行 pnpm install。"
      }
    }
  } elseif (-not $Uninstall) {
    Write-Host "      链接已就位：$installed"
  }
}

Write-Host ""
if ($Uninstall) {
  Write-Host "完成。重启 DSH 后本插件不再加载。"
  Write-Host "（node_modules 里的链接若还在，可手动删除：$profileDir\node_modules\$pkgName）"
} elseif (Test-Path (Join-Path $profileDir "node_modules\$pkgName")) {
  Write-Host "完成：$(Join-Path $profileDir "node_modules\$pkgName")"
  Write-Host ""
  Write-Host "下一步：重启 DSH。加载后——"
  Write-Host "  · 模型侧多出 compact_context 工具（可自主压缩较早历史）"
  Write-Host "  · 【插件】页出现「自主上下文压缩（compact_context）」一行，可随时关闭"
  Write-Host "  · 折叠区间的存档默认落在 $DshHome\context-spill\"
  Write-Host "若没出现，请看侧栏【插件】页里 tool-compact 的状态，或"
  Write-Host "  $DshHome\logs\startup-*.log 里的加载错误。"
} else {
  Write-Warning "完成，但 $profileDir\node_modules\$pkgName 仍不存在。"
}
