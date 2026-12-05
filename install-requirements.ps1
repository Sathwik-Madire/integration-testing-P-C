<#
Installs everything Orkest-AI Studio needs to run on Windows: Git, Node.js (22.18+), Python 3.13, uv,
then the Studio packages, the Python .venv and a doctor check. Safe to run again. No admin needed.
Run from the repository root:  powershell -ExecutionPolicy Bypass -File .\install-requirements.ps1
#>
$ErrorActionPreference = 'Stop'
$repo = $PSScriptRoot

if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw 'winget was not found. Install "App Installer" from the Microsoft Store, then run this again.'
}

function Install-IfMissing($command, $id) {
    if (Get-Command $command -ErrorAction SilentlyContinue) { Write-Host "$command already installed."; return }
    Write-Host "Installing $id ..."
    winget install --id $id -e --silent --accept-package-agreements --accept-source-agreements
}

Install-IfMissing git    'Git.Git'
Install-IfMissing node   'OpenJS.NodeJS.LTS'
Install-IfMissing python 'Python.Python.3.13'
Install-IfMissing uv     'astral-sh.uv'

# Pick up the new PATH in this window.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')

$nodeVersion = [version](node --version).TrimStart('v')
if ($nodeVersion -lt [version]'22.18') { throw "Node $nodeVersion is older than 22.18. Run: winget upgrade OpenJS.NodeJS.LTS" }

Set-Location (Join-Path $repo 'apps\studio')
npm install
npm run setup
npm run doctor

Write-Host "`nDone. Install the certificate (install-certificate.ps1, as Administrator), then start Orkest-AI from the repository root with: .\start.ps1 (it asks what to start), or npm start for Studio only"
