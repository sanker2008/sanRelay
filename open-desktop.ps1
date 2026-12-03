param(
    [ValidateRange(1024, 65535)][int]$Port = 8765,
    [switch]$Restart,
    [switch]$WaitForDesktop,
    [string]$Address = 'auto'
)

$ErrorActionPreference = 'Stop'
$runtime = Join-Path $PSScriptRoot '.runtime'
$currentSession = (Get-Process -Id $PID).SessionId

function Read-DesktopState([string]$Name) {
    try {
        Get-Content -LiteralPath (Join-Path $runtime "$Name-$Port.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch { $null }
}

function Get-SharedConnection {
    $state = Read-DesktopState 'desktop'
    if ($state.url -notmatch '^ws://127\.0\.0\.1:(\d{4,5})/connect/[a-f0-9]{48}$') { return }
    $relayPort = [int]$Matches[1]
    $owner = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $relayPort -State Listen -ErrorAction SilentlyContinue |
        Where-Object OwningProcess -eq $state.pid | Select-Object -First 1
    if ($owner) { $state }
}

function Get-CurrentDesktopProcess($Record) {
    $process = Get-Process -Id $Record.ProcessId -ErrorAction SilentlyContinue
    try {
        if ($process -and $process.Path -eq $Record.ExecutablePath -and
            [Math]::Abs(($process.StartTime - $Record.CreationDate).TotalMilliseconds) -lt 5) {
            $process
        }
    } catch { }
}

function Get-CodexDesktopProcesses {
    Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe' AND SessionId=$currentSession" | Where-Object {
        $_.ExecutablePath -eq $desktop -or $_.ExecutablePath -like $packageApps
    }
}

function Stop-CodexDesktop($Running) {
    foreach ($record in $Running) {
        $process = Get-CurrentDesktopProcess $record
        if ($process -and $process.MainWindowHandle -ne [IntPtr]::Zero) { $null = $process.CloseMainWindow() }
    }
    $grace = [DateTime]::UtcNow.AddSeconds(4)
    $deadline = $grace.AddSeconds(6)
    do {
        $remaining = @(Get-CodexDesktopProcesses)
        if (!$remaining.Count) { return }
        if ([DateTime]::UtcNow -ge $grace) {
            foreach ($record in $remaining) {
                $process = Get-CurrentDesktopProcess $record
                if ($process) {
                    try { $process.Kill() } catch { if (!$process.HasExited) { throw } }
                }
            }
        }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    if (@(Get-CodexDesktopProcesses).Count) { throw 'Codex desktop did not exit.' }
}
$package = Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1
if (-not $package) { exit 23 }
$desktop = Join-Path $package.InstallLocation 'app/ChatGPT.exe'
if (-not (Test-Path -LiteralPath $desktop -PathType Leaf)) { exit 23 }
$alias = Join-Path $env:LOCALAPPDATA ('Microsoft\WindowsApps\' + $package.PackageFamilyName + '\chatgpt-desktop.exe')
$desktopLauncher = if (Test-Path -LiteralPath $alias -PathType Leaf) { $alias } else { $desktop }
$packageApps = Join-Path (Split-Path -Parent $package.InstallLocation) ("OpenAI.Codex_*__" + $package.PublisherId + "\app\ChatGPT.exe")
$connection = Get-SharedConnection
if (-not $Restart) {
    if (-not $connection) { exit 20 }
    if ($connection.desktop -gt 0) { exit 22 }
}
$running = @(Get-CodexDesktopProcesses)
if ($running.Count) {
    if (-not $Restart) { exit 21 }
    try { Stop-CodexDesktop $running }
    catch {
        [Console]::Error.WriteLine($_.Exception.Message)
        exit 24
    }
}

if ($Restart) {
    $previous = (Read-DesktopState 'web').pid
    try {
        & (Join-Path $PSScriptRoot 'start.ps1') -Port $Port -Address $Address -Background -RestartSharedBackend
    } catch {
        [Console]::Error.WriteLine($_.Exception.Message)
        exit 26
    }
    $connection = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(25)
    do {
        $web = Read-DesktopState 'web'
        if ($web.ready -and $web.pid -ne $previous) {
            $candidate = Get-SharedConnection
            if ($candidate -and $candidate.pid -eq $web.pid) { $connection = $candidate; break }
        }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $connection) { exit 20 }
}

$env:CODEX_APP_SERVER_WS_URL = $connection.url
$env:CODEX_APP_SERVER_FORCE_CLI = '0'
# The external backend predates the desktop's browser-access host. This enables
# Codex's per-thread cua_repl environment handoff; on Windows it does not start
# a local daemon, and the explicit WebSocket URL remains the transport.
$env:CODEX_APP_SERVER_USE_LOCAL_DAEMON = '1'
$env:NO_PROXY = (@($env:NO_PROXY, '127.0.0.1', 'localhost') | Where-Object { $_ }) -join ','
$launch = New-Object Diagnostics.ProcessStartInfo($desktopLauncher)
$launch.UseShellExecute = $false
$launch.WorkingDirectory = $PSScriptRoot
try { $process = [Diagnostics.Process]::Start($launch) }
catch {
    [Console]::Error.WriteLine('Could not start the Codex desktop application: ' + $_.Exception.GetBaseException().Message)
    exit 27
}
try {
    if ($Restart -or $WaitForDesktop) {
        $deadline = [DateTime]::UtcNow.AddSeconds(25)
        do {
            $current = Read-DesktopState 'desktop'
            if ($current.pid -eq $connection.pid -and $current.desktop -gt 0) { exit 0 }
            Start-Sleep -Milliseconds 200
        } while ([DateTime]::UtcNow -lt $deadline)
        exit 25
    }
} finally {
    $process.Dispose()
}
