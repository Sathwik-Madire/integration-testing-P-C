<#
.SYNOPSIS
    Build and start Orkest-AI Studio (and optionally the Pega-to-Camunda service) on Windows.
.DESCRIPTION
    Run with no switches in a normal PowerShell window and it asks what to start (Studio, the Pega-to-Camunda Python service,
    the secret store) and starts only what you pick. Any switch below skips the question. In a script or pipe (no keyboard) with no
    switch it starts Studio only.
.PARAMETER Studio
    Start Studio only (no question asked).
.PARAMETER Secrets
    Start the OpenBao secret store first (it asks for your unlock keys). Combine with -Studio, -Pega or -PegaOnly to start those after it.
.PARAMETER Dev
    Start Studio in development HMR mode (server + Vite dev server) instead of production mode.
.PARAMETER Pega
    Also start the Pega-to-Camunda conversion service (http://127.0.0.1:8765) alongside Studio.
.PARAMETER PegaOnly
    Start only the Pega-to-Camunda conversion service.
.PARAMETER All
    Ensure all dependencies are installed (including migration and Pega) and start both Pega-to-Camunda and Studio.
#>
[CmdletBinding()]
param(
    [switch]$Studio,
    [switch]$Secrets,
    [switch]$Dev,
    [switch]$Pega,
    [switch]$PegaOnly,
    [switch]$All
)

$ErrorActionPreference = 'Stop'
$RepoRoot = $PSScriptRoot
$StudioDir = Join-Path $RepoRoot 'apps\studio'
$RootVenv = Join-Path $RepoRoot '.venv'
$PegaVenv = Join-Path $RepoRoot 'services\pega-to-camunda\.venv'
$PortsFile = Join-Path $RepoRoot 'configuration\ports.json'
$Ports = if (Test-Path $PortsFile) { Get-Content $PortsFile -Raw | ConvertFrom-Json } else { $null }
$PegaPort = if ($env:PEGA_SERVICE_PORT) { [int]$env:PEGA_SERVICE_PORT } elseif ($Ports -and $Ports.pegaService) { [int]$Ports.pegaService } else { 8765 }
$OpenBaoPort = if ($Ports -and $Ports.openbao) { [int]$Ports.openbao } else { 8200 }
$Npm = if (Get-Command npm.cmd -ErrorAction SilentlyContinue) { 'npm.cmd' } else { 'npm' }

function Test-PortOpen([string]$HostName, [int]$Port) {
    $tcp = New-Object System.Net.Sockets.TcpClient
    try {
        $tcp.Connect($HostName, $Port)
        return $true
    } catch {
        return $false
    } finally {
        $tcp.Dispose()
    }
}

function Stop-PortListener([int]$Port) {
    Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique |
        ForEach-Object {
            if ($_ -gt 0) {
                Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue
            }
        }
}

# Ask what to start when no switch was given and a person is at the keyboard; start only what they pick.
$wantStudio = $true
$explicit = $Studio -or $Secrets -or $Dev -or $Pega -or $PegaOnly -or $All
if (-not $explicit -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
    Write-Host ''
    Write-Host 'What do you want to start?' -ForegroundColor Cyan
    Write-Host "  1) Studio                              (http://127.0.0.1:4100)"
    Write-Host "  2) Pega-to-Camunda service (Python)    (http://127.0.0.1:$PegaPort)"
    Write-Host '  3) Secret store (OpenBao)              (asks for your unlock keys)'
    Write-Host '  A) Everything above'
    $answer = Read-Host 'Numbers separated by commas, for example 1,2 (Enter = 1)'
    if ([string]::IsNullOrWhiteSpace($answer)) { $answer = '1' }
    $picked = @($answer -split '[,\s]+' | Where-Object { $_ } | ForEach-Object { $_.Trim().ToUpper() })
    $unknown = @($picked | Where-Object { $_ -notin @('1', '2', '3', 'A') })
    if ($unknown.Count -gt 0) {
        Write-Host "Not understood: $($unknown -join ', '). Choose from 1, 2, 3 or A." -ForegroundColor Red
        exit 1
    }
    $everything = $picked -contains 'A'
    $wantStudio = $everything -or ($picked -contains '1')
    $Pega = $everything -or ($picked -contains '2')
    $Secrets = $everything -or ($picked -contains '3')
    if ($Pega -and -not $wantStudio) { $PegaOnly = $true; $Pega = $false }
} else {
    # -PegaOnly means no Studio; -Secrets on its own means only the secret store.
    if ($PegaOnly -or ($Secrets -and -not ($Studio -or $Dev -or $Pega -or $All))) { $wantStudio = $false }
}

if ($All) {
    $Pega = $true
}

if ($Secrets) {
    if (-not (Test-Path (Join-Path $StudioDir 'node_modules'))) {
        Write-Host 'Studio dependencies are not installed yet. Running .\setup.ps1 first...' -ForegroundColor Yellow
        & (Join-Path $RepoRoot 'setup.ps1')
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    Write-Host 'Starting the secret store (OpenBao). Have your unlock keys ready...' -ForegroundColor Cyan
    Push-Location $StudioDir
    try {
        & $Npm run secrets:start
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
    if (-not $wantStudio -and -not $Pega -and -not $PegaOnly) { exit 0 }
}

if ($All) {
    if (-not (Test-Path (Join-Path $StudioDir 'node_modules')) -or -not (Test-Path $RootVenv) -or -not (Test-Path $PegaVenv)) {
        Write-Host 'Ensuring all dependencies (Studio, Python, migration, Pega) are installed...' -ForegroundColor Cyan
        & (Join-Path $RepoRoot 'setup.ps1') -All
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
}

if ($wantStudio -and -not (Test-Path (Join-Path $StudioDir 'node_modules'))) {
    Write-Host 'Studio dependencies are not installed yet. Running .\setup.ps1 first...' -ForegroundColor Yellow
    & (Join-Path $RepoRoot 'setup.ps1')
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if (($Pega -or $PegaOnly) -and -not (Test-Path $PegaVenv)) {
    Write-Host 'Pega service dependencies are not installed yet. Running .\setup.ps1 -Pega...' -ForegroundColor Yellow
    & (Join-Path $RepoRoot 'setup.ps1') -Pega
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if ($PegaOnly) {
    if (Test-PortOpen '127.0.0.1' $PegaPort) {
        Write-Host "Stopping stale process on port $PegaPort..." -ForegroundColor DarkGray
        Stop-PortListener -Port $PegaPort
        Start-Sleep -Milliseconds 300
    }
    Write-Host "Starting Pega-to-Camunda service (http://127.0.0.1:$PegaPort)..." -ForegroundColor Cyan
    Push-Location $StudioDir
    try {
        & $Npm run pega:serve
        exit $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

$pegaProc = $null
function Stop-ProcessTree([int]$ParentId) {
    Get-CimInstance Win32_Process -Filter "ParentProcessId = $ParentId" -ErrorAction SilentlyContinue | ForEach-Object {
        Stop-ProcessTree -ParentId $_.ProcessId
    }
    Stop-Process -Id $ParentId -Force -ErrorAction SilentlyContinue
}

Push-Location $StudioDir
try {
    if ($Pega) {
        if (Test-PortOpen '127.0.0.1' $PegaPort) {
            Write-Host "Stopping stale process on port $PegaPort..." -ForegroundColor DarkGray
            Stop-PortListener -Port $PegaPort
            Start-Sleep -Milliseconds 300
        }
        Write-Host "Starting Pega-to-Camunda service (http://127.0.0.1:$PegaPort)..." -ForegroundColor Cyan
        $pegaProc = Start-Process -FilePath $Npm -WorkingDirectory $StudioDir -ArgumentList @('run', 'pega:serve') -PassThru
        $deadline = (Get-Date).AddSeconds(20)
        $ready = $false
        while ((Get-Date) -lt $deadline) {
            if ($pegaProc.HasExited) {
                throw 'Pega-to-Camunda service exited before becoming ready. Check its window for details.'
            }
            if (Test-PortOpen '127.0.0.1' $PegaPort) {
                $ready = $true
                break
            }
            Start-Sleep -Milliseconds 300
        }
        if (-not $ready) {
            Write-Warning "Timed out waiting for Pega-to-Camunda on 127.0.0.1:$PegaPort; starting Studio anyway."
        }
    }

    if ($Dev) {
        & $Npm run dev:hmr
    } else {
        & $Npm start
    }
    exit $LASTEXITCODE
} finally {
    Pop-Location
    if ($pegaProc -and -not $pegaProc.HasExited) {
        Write-Host 'Stopping Pega-to-Camunda service...' -ForegroundColor DarkGray
        Stop-ProcessTree -ParentId $pegaProc.Id
    }
}
