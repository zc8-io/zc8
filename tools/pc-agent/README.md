# zc8 PC agent

Tells Smart Buildings (`/{org}/buildings`, apps/docs/src/content/docs/engineering/decisions.md D42) two things about one lab
or classroom PC:

- **in use**: someone is signed in and the screen isn't locked. Sent every 5 minutes. With no
  report for 15 minutes the PC shows as offline and "in use" as unknown.
- **installed software**: what "Apps & features" lists on Windows, the desktop applications on
  Linux, `/Applications` on macOS. Sent only when the list changes, or once a day.

It sends no user names, files, browsing or anything else. It only talks to
`POST /api/buildings/agent/report` with the PC's own token (`zpc1_...`), which can do nothing but
report for that one PC.

## Get a token

In Smart Buildings, open the room, then **Computers**, then the PC, then **Agent token**. The token
is shown once. Issuing a new one revokes the old one.

## Windows (scheduled task, SYSTEM, every 5 minutes)

Run in an elevated PowerShell:

```powershell
New-Item -ItemType Directory -Force C:\ProgramData\zc8 | Out-Null
Copy-Item .\zc8-pc-agent.ps1 C:\ProgramData\zc8\
Set-Content C:\ProgramData\zc8\pc-agent.token 'zpc1_...'      # the token from the app
icacls C:\ProgramData\zc8 /inheritance:r /grant:r SYSTEM:F Administrators:F | Out-Null

$a = New-ScheduledTaskAction -Execute powershell.exe -Argument '-NoProfile -ExecutionPolicy Bypass -File C:\ProgramData\zc8\zc8-pc-agent.ps1 -Api https://zc8.example.com'
$t = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
Register-ScheduledTask zc8-pc-agent -Action $a -Trigger $t -User SYSTEM -RunLevel Highest -Force
```

For a whole lab, push the same script with a GPO or your imaging tool, and give each PC its own token
file.

## Linux / macOS (root, every 5 minutes)

```sh
sudo install -d -m 700 /etc/zc8
sudo install -m 755 zc8-pc-agent.py /usr/local/bin/
echo 'zpc1_...' | sudo tee /etc/zc8/pc-agent.token >/dev/null && sudo chmod 600 /etc/zc8/pc-agent.token
echo '*/5 * * * * root /usr/local/bin/zc8-pc-agent.py --api https://zc8.example.com' | sudo tee /etc/cron.d/zc8-pc-agent
```

On macOS, use a LaunchDaemon with `StartInterval` 300 instead of cron.

## Report format

```json
{ "inUse": true, "hostname": "LAB-H101-07", "os": "Windows 11 Pro",
  "software": [{ "name": "MATLAB R2024a", "version": "24.1", "publisher": "MathWorks" }] }
```

`software` is optional. When it's sent, it replaces what the agent reported before. Software that
managers typed by hand in the app stays.
