# zc8 PC agent for Windows (Smart Buildings, apps/docs/src/content/docs/engineering/decisions.md D42).
#
# Every run (a scheduled task every 5 minutes, as SYSTEM) tells zc8 whether someone is using this PC
# and, when the installed programs changed (or once a day), the list of them. It sends no user
# names, files or anything else. Install: tools/pc-agent/README.md.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File zc8-pc-agent.ps1 -Api https://zc8.example.com
#   (the token is read from C:\ProgramData\zc8\pc-agent.token, or -Token zpc1_...)
param(
  [Parameter(Mandatory = $true)][string]$Api,
  [string]$Token = "",
  [string]$StateDir = "$env:ProgramData\zc8"
)
$ErrorActionPreference = "Stop"
if (-not $Token) { $Token = (Get-Content -Raw "$StateDir\pc-agent.token").Trim() }

# In use = a user is signed in at the console and the screen isn't locked (LogonUI runs while
# locked). Doesn't depend on the Windows language, unlike parsing `query user`.
$console = (Get-CimInstance Win32_ComputerSystem).UserName
$locked = [bool](Get-Process LogonUI -ErrorAction SilentlyContinue)
$inUse = [bool]$console -and -not $locked

# Installed programs, as "Apps & features" lists them (no updates or system components).
$keys = @(
  "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
  "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
)
$software = Get-ItemProperty $keys -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -and $_.SystemComponent -ne 1 -and -not $_.ParentKeyName -and $_.ReleaseType -notin @("Update", "Hotfix", "Security Update") } |
  Sort-Object DisplayName -Unique |
  ForEach-Object { @{ name = "$($_.DisplayName)".Trim(); version = "$($_.DisplayVersion)".Trim(); publisher = "$($_.Publisher)".Trim() } }

$body = @{ inUse = $inUse; hostname = $env:COMPUTERNAME; os = (Get-CimInstance Win32_OperatingSystem).Caption }

# Send the list only when it changed, or once a day.
New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
$stamp = "$StateDir\pc-agent.software"
$json = ($software | ConvertTo-Json -Compress -Depth 3)
$hash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes("$json"))).Replace("-", "")
$prev = if (Test-Path $stamp) { Get-Item $stamp } else { $null }
if (-not $prev -or (Get-Content -Raw $stamp).Trim() -ne $hash -or $prev.LastWriteTime -lt (Get-Date).AddDays(-1)) {
  $body.software = @($software)
}

Invoke-RestMethod -Method Post -Uri "$($Api.TrimEnd('/'))/api/buildings/agent/report" `
  -Headers @{ Authorization = "Bearer $Token" } -ContentType "application/json; charset=utf-8" `
  -Body ([Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress -Depth 4))) | Out-Null
if ($body.software) { Set-Content -Path $stamp -Value $hash }
