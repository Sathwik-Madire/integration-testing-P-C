<#
.SYNOPSIS
    One-step setup for Orkest-AI Studio and Python tooling on Windows.
.PARAMETER All
    Also install Camunda 7->8 migration and Pega conversion service dependencies.
.PARAMETER Migrate
    Also install Camunda 7->8 migration Python dependencies.
.PARAMETER Pega
    Also install Pega conversion service dependencies.
#>
[CmdletBinding()]
param(
    [switch]$All,
    [switch]$Migrate,
    [switch]$Pega
)

$ErrorActionPreference = 'Stop'
$StudioDir = Join-Path $PSScriptRoot 'apps\studio'
$Npm = if (Get-Command npm.cmd -ErrorAction SilentlyContinue) { 'npm.cmd' } else { 'npm' }

$setupArgs = @()
if ($All) { $setupArgs += '--all' }
else {
    if ($Migrate) { $setupArgs += '--migrate' }
    if ($Pega) { $setupArgs += '--pega' }
}

Push-Location $StudioDir
try {
    Write-Host 'Installing Orkest-AI Studio dependencies...' -ForegroundColor Cyan
    & $Npm install
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host 'Setting up Python virtual environment and tools...' -ForegroundColor Cyan
    if ($setupArgs.Count -gt 0) {
        & $Npm run setup -- @setupArgs
    } else {
        & $Npm run setup
    }
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
