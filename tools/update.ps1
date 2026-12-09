# DFG Focus Guard - updater (Windows)
#
# Sideloaded extensions never update themselves. This script compares the version
# installed on this machine with the latest GitHub Release, downloads the new zip
# if needed, replaces the extension folder and keeps a backup.
#
# NOTE: this file is intentionally ASCII-only. Windows PowerShell 5.1 decodes .ps1
# files without a BOM as ANSI, which corrupts non-ASCII text and can break parsing.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File tools\update.ps1
#   powershell -ExecutionPolicy Bypass -File tools\update.ps1 -CheckOnly
#   powershell -ExecutionPolicy Bypass -File tools\update.ps1 -Dest "D:\path\to\guard-ext"
#
# After it finishes: open chrome://extensions and click reload on the extension
# (or restart the browser).
param(
  [string]$Repo = 'selenium-jbh/dfg-focus-guard',
  [string]$Dest = (Join-Path $env:LOCALAPPDATA 'DFG\guard-ext'),
  [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

function Say($msg) { Write-Host $msg }

# Read manifest as UTF-8 and pull the version. Never use Get-Content here:
# PS 5.1 would decode UTF-8 as ANSI and mangle the Chinese name/description.
function Get-ManifestVersion([string]$path) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  $text = [IO.File]::ReadAllText($path, $enc)
  $m = [regex]::Match($text, '"version"\s*:\s*"([^"]+)"')
  if (-not $m.Success) { return $null }
  return $m.Groups[1].Value
}

Say '== DFG Focus Guard updater =='

$manifestPath = Join-Path $Dest 'manifest.json'
if (-not (Test-Path $manifestPath)) {
  Say ("not found: " + $manifestPath)
  Say 'if the extension lives elsewhere, pass -Dest <folder>'
  exit 2
}

$local = Get-ManifestVersion $manifestPath
if (-not $local) { Say ("cannot read version from " + $manifestPath); exit 2 }
Say ("installed : v" + $local)

try {
  $rel = Invoke-RestMethod -Uri ("https://api.github.com/repos/" + $Repo + "/releases/latest") -Headers @{ 'User-Agent' = 'dfg-updater' } -TimeoutSec 30
} catch {
  Say ("cannot reach GitHub: " + $_.Exception.Message)
  exit 3
}

$remote = ([string]$rel.tag_name).TrimStart('v', 'V')
Say ("latest    : " + $rel.tag_name)

if ([version]$remote -le [version]$local) {
  Say 'already up to date'
  exit 0
}
if ($CheckOnly) {
  Say 'update available; run again without -CheckOnly to install'
  exit 0
}

$asset = $rel.assets | Where-Object { $_.name -like '*chrome*.zip' } | Select-Object -First 1
if (-not $asset) { Say 'no chrome zip asset in this release'; exit 4 }

$tmp = Join-Path $env:TEMP ('dfg-update-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmp | Out-Null
$zip = Join-Path $tmp 'pkg.zip'

Say ("downloading " + $asset.name + " ...")
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip -UseBasicParsing
Expand-Archive -Path $zip -DestinationPath (Join-Path $tmp 'pkg') -Force

$bak = $Dest + '.bak'
if (Test-Path $bak) { Remove-Item $bak -Recurse -Force }
Copy-Item $Dest $bak -Recurse
Copy-Item (Join-Path $tmp 'pkg\*') $Dest -Recurse -Force
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue

$now = Get-ManifestVersion (Join-Path $Dest 'manifest.json')
Say ("updated   : v" + $local + " -> v" + $now)
Say ("backup    : " + $bak)
Say 'next: chrome://extensions -> reload the extension (or restart the browser)'
