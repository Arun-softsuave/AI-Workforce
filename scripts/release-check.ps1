# AI Workforce – release check (2.2, F2). Builds the zip from the committed code, installs it into an EMPTY folder with
# an EMPTY plugin home (like a new developer's computer), runs every test there, and only then writes the zip.
#   powershell -ExecutionPolicy Bypass -File scripts\release-check.ps1 [-Out <output folder>]
param([string]$Out = "")
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if (-not $Out) { $Out = Join-Path $root "release" }
$work = Join-Path ([System.IO.Path]::GetTempPath()) ("aiw-release-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force $work | Out-Null
Write-Host "1/5 Packing the committed code (git archive HEAD)..."
git -C $root archive --format=zip --prefix=ai-workforce/ -o (Join-Path $work "ai-workforce.zip") HEAD
if ($LASTEXITCODE -ne 0) { throw "git archive failed" }
Write-Host "2/5 Unpacking into an empty folder: $work"
Expand-Archive -Path (Join-Path $work "ai-workforce.zip") -DestinationPath $work
Write-Host "3/5 Installing and building like a new computer (npm ci, tsc)..."
Push-Location (Join-Path $work "ai-workforce\service")
npm ci --no-audit --no-fund | Out-Null; if ($LASTEXITCODE -ne 0) { Pop-Location; throw "npm ci failed" }
npm run build | Out-Null; if ($LASTEXITCODE -ne 0) { Pop-Location; throw "build failed" }
Write-Host "4/5 Running every test with an empty plugin home..."
$env:AIW_HOME = Join-Path $work "home"
New-Item -ItemType Directory -Force $env:AIW_HOME | Out-Null
node --test --test-reporter=dot "dist/test/*.test.js" "dist/test/situations/*.test.js"
$code = $LASTEXITCODE
Remove-Item Env:AIW_HOME
Pop-Location
if ($code -ne 0) { throw "Tests failed in the clean install – no zip written (folder kept: $work)" }
Write-Host "5/5 Green - writing the zip"
New-Item -ItemType Directory -Force $Out | Out-Null
Copy-Item (Join-Path $work "ai-workforce.zip") (Join-Path $Out "ai-workforce.zip") -Force
$sh = Join-Path $root "START-HERE.md"
if (Test-Path $sh) { Copy-Item $sh (Join-Path $Out "START-HERE.md") -Force }
Write-Host "Done: $Out\ai-workforce.zip (tested in $work)"
