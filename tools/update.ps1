# DFG Focus Guard - updater (Windows)
#
# A sideloaded extension never updates itself. This script compares the version
# installed on this machine with the latest GitHub Release, downloads the new
# zip if needed, replaces the extension folder and keeps a backup.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File tools\update.ps1
#   powershell -ExecutionPolicy Bypass -File tools\update.ps1 -CheckOnly
#   powershell -ExecutionPolicy Bypass -File tools\update.ps1 -Dest "D:\path\to\guard-ext"
#
# After it finishes: open chrome://extensions and click the reload icon on the
# extension (or restart Chrome / Firefox).
param(
  [string]$Repo = 'selenium-jbh/dfg-focus-guard',
  [string]$Dest = (Join-Path $env:LOCALAPPDATA 'DFG\guard-ext'),
  [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

function Say($msg) { Write-Host $msg }

Say '== DFG Focus Guard updater =='

$manifestPath = Join-Path $Dest 'manifest.json'
if (-not (Test-Path $manifestPath)) {
  Say ("not found: " + $manifestPath)
  Say 'if you installed the extension in another folder, pass -Dest <folder>'
  exit 2
}

$local = (Get-Content $manifestPath -Raw | ConvertFrom-Json).version
Say ("installed : v" + $local)

try {
  $rel = Invoke-RestMethod -Uri ("https://api.github.com/repos/" + $Repo + "/releases/latest") `
    -Headers @{ 'User-Agent' = 'dfg-updater' } -TimeoutSec 30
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

$now = (Get-Content (Join-Path $Dest 'manifest.json') -Raw | ConvertFrom-Json).version
Say ("updated   : v" + $local + " -> v" + $now)
Say ("backup    : " + $bak)
Say 'next: chrome://extensions -> reload the extension (or restart the browser)'
