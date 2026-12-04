#requires -Version 5.1
<#
.SYNOPSIS
  Register or remove dsh-tool-usage (the context_usage tool) in a DSH profile.

.DESCRIPTION
  Four idempotent steps:
    1. Verify the plugin files exist.
    2. Back up the profile package.json -> package.json.bak.
    3. Register the dependency and the dsh.profile.bundles entry (text-level edits,
       never a JSON round-trip).
    4. Run pnpm install in the profile to rebuild node_modules (junction fallback).

  Text-level edits on purpose: Windows PowerShell 5.1 reads BOM-less files as ANSI,
  and a Get-Content | ConvertFrom-Json | ConvertTo-Json round-trip corrupts non-ASCII
  paths already present in a profile (pnpm then fails with ENOENT). This script also
  stays ASCII-only so it parses under any code page.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -ProfileName headless
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Tarball .\dist\dsh-tool-usage-0.1.2.tgz
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [string]$ProfileName = 'desktop',
  [string]$DshHome = '',
  [switch]$SkipInstall,
  [switch]$Uninstall,
  # Standard tgz route: path to the packed tarball; dependency becomes file:<absolute>.
  # Omit it to use link:<this directory> (development mode).
  [string]$Tarball = ''
)

$ErrorActionPreference = 'Stop'

$pkgName   = 'dsh-tool-usage'
$pluginDir = $PSScriptRoot

if (-not $DshHome) {
  if ($env:DSH_HOME) { $DshHome = $env:DSH_HOME }
  else { $DshHome = Join-Path $HOME '.dsh' }
}

$profileDir   = Join-Path $DshHome (Join-Path 'profiles' $ProfileName)
$manifestPath = Join-Path $profileDir 'package.json'
$utf8NoBom    = New-Object System.Text.UTF8Encoding($false)

$tarballPath = ''
if ($Tarball -ne '') {
  $tarballPath = if ([System.IO.Path]::IsPathRooted($Tarball)) { $Tarball } else { Join-Path $pluginDir $Tarball }
  if (-not (Test-Path $tarballPath)) { throw "Tarball not found: $tarballPath (run npm pack --pack-destination dist first)" }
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

# Append one entry to the end of a JSON object/array body without reflowing anything else.
# Returns $null when the block cannot be found.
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

$verb = if ($Uninstall) { 'uninstall' } else { 'install' }
Write-Host "dsh-tool-usage $verb"
Write-Host "  DSH_HOME : $DshHome"
Write-Host "  profile  : $ProfileName"
Write-Host "  mode     : $modeLabel"
Write-Host ""

if (-not $Uninstall) {
  Write-Step 1 'verify plugin files'
  if ($Tarball -ne '') {
    Write-Host "      tarball present"
  } else {
    foreach ($f in @('package.json', 'cordis.patch.yml', 'lib\index.js', 'lib\bands.js')) {
      if (-not (Test-Path (Join-Path $pluginDir $f))) { throw "Missing $pluginDir\$f" }
    }
    Write-Host "      OK"
  }
} else {
  Write-Step 1 'skip file check (uninstall)'
}

Write-Step 2 'check profile'
if (-not (Test-Path $manifestPath)) {
  throw "Missing $manifestPath - start DSH once so it creates the '$ProfileName' profile."
}
Copy-Item $manifestPath ($manifestPath + '.bak') -Force
Write-Host "      backed up package.json -> package.json.bak"

Write-Step 3 $(if ($Uninstall) { 'remove dependency and bundle entry' } else { 'register dependency and bundle entry' })

$text = Read-ManifestText $manifestPath
$quoteName = [regex]::Escape('"' + $pkgName + '"')
$changed = $false

if ($Uninstall) {
  $lines = $text -split "`n"
  $kept = @($lines | Where-Object { $_ -notmatch $quoteName })
  if ($kept.Count -ne $lines.Count) {
    $text = ($kept -join "`n")
    $text = [regex]::Replace($text, ',\s*(\r?\n\s*[}\]])', '$1')
    $changed = $true
    Write-Host "      - removed $pkgName from dependencies and bundles"
  } else {
    Write-Host "      = $pkgName not present"
  }
} else {
  $depSpec = '"' + $pkgName + '": "' + $linkSpec + '"'
  $bundleEntry = '"' + $pkgName + '"'

  if ($text -match $quoteName) {
    $current = [regex]::Match($text, '"' + [regex]::Escape($pkgName) + '"\s*:\s*"([^"]*)"')
    if ($current.Success -and $current.Groups[1].Value -ne $linkSpec) {
      $text = $text.Replace($current.Groups[1].Value, $linkSpec)
      $changed = $true
      Write-Host "      ~ dependencies.$pkgName -> $linkSpec"
    } else {
      Write-Host "      = dependencies.$pkgName already present"
    }
  } else {
    $text = Append-ToBlock $text '"dependencies"\s*:\s*\{' '}' '    ' $depSpec
    if ($null -eq $text) { throw "No dependencies object in the profile package.json" }
    $text = Append-ToBlock $text '"bundles"\s*:\s*\[' ']' '        ' $bundleEntry
    if ($null -eq $text) { throw "No dsh.profile.bundles array in the profile package.json" }
    $changed = $true
    Write-Host "      + dependencies.$pkgName = $linkSpec"
    Write-Host "      + dsh.profile.bundles += $pkgName"
  }
}

if ($changed) {
  [System.IO.File]::WriteAllText($manifestPath, $text, $utf8NoBom)
  $verify = Read-ManifestText $manifestPath
  try { $null = $verify | ConvertFrom-Json } catch { throw "package.json is not valid JSON after write: $($_.Exception.Message)" }
  if ([regex]::IsMatch($verify, '\uFFFD')) { throw "U+FFFD appeared after write - encoding was damaged; restore package.json.bak." }
  Write-Host "      wrote $manifestPath (UTF-8, verified)"
} else {
  Write-Host "      nothing to change"
}

Write-Step 4 'rebuild node_modules'
if ($SkipInstall) {
  Write-Host "      skipped (-SkipInstall)"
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
    Write-Host "      using bundled runtime: $pnpm"
    Push-Location $profileDir
    try {
      & $node $pnpm install --reporter=append-only
      if ($LASTEXITCODE -ne 0) { Write-Warning "pnpm install exited with $LASTEXITCODE" }
    } finally {
      Pop-Location
    }
  } else {
    $onPath = Get-Command pnpm -ErrorAction SilentlyContinue
    if ($onPath) {
      Write-Host "      no bundled runtime, using pnpm from PATH"
      Push-Location $profileDir
      try { & pnpm install } finally { Pop-Location }
    } else {
      Write-Warning "pnpm not found (bundled runtime not generated yet)."
    }
  }

  # pnpm can still fail; the plugin has no dependencies, so a junction is enough for the loader.
  if (-not (Test-Path $installed)) {
    if ($Uninstall) {
      Write-Host "      nothing to remove"
    } else {
      try {
        New-Item -ItemType Junction -Path $installed -Target $pluginDir -ErrorAction Stop | Out-Null
        Write-Host "      pnpm left no link; created a junction instead"
      } catch {
        Write-Warning "Cannot create $installed - run pnpm install in $profileDir manually."
      }
    }
  } elseif (-not $Uninstall) {
    Write-Host "      link ready: $installed"
  }
}

Write-Host ""
if ($Uninstall) {
  Write-Host "Done. Restart DSH and the plugin will no longer load."
  Write-Host "(If the link remains: remove $profileDir\node_modules\$pkgName)"
} elseif (Test-Path (Join-Path $profileDir "node_modules\$pkgName")) {
  Write-Host "Done: $(Join-Path $profileDir "node_modules\$pkgName")"
  Write-Host ""
  Write-Host "Next: restart DSH (or reload the profile) - after that:"
  Write-Host "  - the model gains the context_usage tool"
  Write-Host "  - every turn carries one line like: ctx ~12% of 1000K - 320K to act-line"
  Write-Host "  - the Plugins page shows a 'tool-usage' row you can disable anytime"
  Write-Host "If nothing appears, check the Plugins page and $DshHome\logs\startup-*.log"
} else {
  Write-Warning "Done, but $profileDir\node_modules\$pkgName still does not exist."
}
