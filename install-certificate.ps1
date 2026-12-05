<#
Trusts the Orkest-AI certificate authority (the ca.pem of the shared Keycloak / OpenBao server) on this computer.
Needs an elevated PowerShell (Run as Administrator).
Run:  powershell -ExecutionPolicy Bypass -File .\install-certificate.ps1 -CertPath C:\path\to\ca.pem
Only ever trust a ca.pem that your administrator gave you.
#>
param([Parameter(Mandatory = $true)][string]$CertPath)
$ErrorActionPreference = 'Stop'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Run this in PowerShell as Administrator.' }
if (-not (Test-Path $CertPath)) { throw "Certificate file not found: $CertPath" }

$CertPath = (Resolve-Path $CertPath).Path
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($CertPath)
Write-Host "Subject:    $($cert.Subject)`nThumbprint: $($cert.Thumbprint)`nExpires:    $($cert.NotAfter)"

# Windows trust store (browsers, curl, .NET) and Node.js (which ignores the Windows store).
Import-Certificate -FilePath $CertPath -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
[Environment]::SetEnvironmentVariable('NODE_EXTRA_CA_CERTS', $CertPath, 'Machine')

Write-Host "`nTrusted. Open a NEW terminal before running Studio so NODE_EXTRA_CA_CERTS applies."
Write-Host "Keep the file at $CertPath. Also set `"caFile`" in configuration\auth.json (and openbao.local.json) to that path."
