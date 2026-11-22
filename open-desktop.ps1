param(
    [ValidateRange(1024, 65535)][int]$Port = 8765,
    [switch]$Restart,
    [string]$Address = 'auto'
)

$ErrorActionPreference = 'Stop'
$runtime = Join-Path $PSScriptRoot '.runtime'
$launchRecord = Join-Path $runtime "desktop-launch-$Port.json"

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

function Get-DesktopRoot($Process, $ById) {
    $parent = $ById[[int]$Process.ParentProcessId]
    while ($parent -and $parent.CreationDate -le $Process.CreationDate) {
        $Process = $parent
        $parent = $ById[[int]$Process.ParentProcessId]
    }
    $Process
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

function Get-SharedDesktopRoot($Running, $Connection, $ById) {
    $roots = @{}
    if ($Connection) {
        $relayPort = ([Uri]$Connection.url).Port
        # Electron can own the WebSocket in a network utility child.
        $peers = Get-NetTCPConnection -LocalAddress '127.0.0.1' -RemoteAddress '127.0.0.1' -RemotePort $relayPort -State Established -ErrorAction SilentlyContinue
        foreach ($peer in $peers) {
            $peerProcess = $ById[[int]$peer.OwningProcess]
            if (-not $peerProcess) { continue }
            $root = Get-DesktopRoot $peerProcess $ById
            $roots[[int]$root.ProcessId] = $root
        }
    }
    $lastLaunch = Read-DesktopState 'desktop-launch'
    if ($lastLaunch -and $lastLaunch.pid -is [ValueType] -and $lastLaunch.pid -gt 0) {
        $candidate = $ById[[int]$lastLaunch.pid]
        if ($candidate) {
            $process = Get-CurrentDesktopProcess $candidate
            if ($process -and [string]$process.StartTime.ToUniversalTime().Ticks -eq $lastLaunch.started) {
                $root = Get-DesktopRoot $candidate $ById
                $roots[[int]$root.ProcessId] = $root
            }
        }
    }
    if ($roots.Count -ne 1) { return }
    $shared = $roots.Values | Select-Object -First 1
    foreach ($process in $Running) {
        if ((Get-DesktopRoot $process $ById).ProcessId -ne $shared.ProcessId) { return }
    }
    $shared
}

function Stop-SharedDesktop($Root, $Running) {
    $main = Get-CurrentDesktopProcess $Root
    if ($main -and $main.CloseMainWindow()) { $null = $main.WaitForExit(3000) }
    foreach ($record in @($Root) + @($Running | Where-Object ProcessId -ne $Root.ProcessId)) {
        $process = Get-CurrentDesktopProcess $record
        if ($process) {
            Stop-Process -InputObject $process -ErrorAction Stop
            if (-not $process.WaitForExit(3000)) { throw 'Shared Codex did not exit.' }
        }
    }
}

$package = Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1
if (-not $package) { exit 23 }
$desktop = Join-Path $package.InstallLocation 'app/ChatGPT.exe'
if (-not (Test-Path -LiteralPath $desktop -PathType Leaf)) { exit 23 }
$packageApps = Join-Path (Split-Path -Parent $package.InstallLocation) 'OpenAI.Codex_*\app\ChatGPT.exe'
$connection = Get-SharedConnection
if (-not $Restart) {
    if (-not $connection) { exit 20 }
    if ($connection.desktop -gt 0) { exit 22 }
}
$running = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object {
    $_.ExecutablePath -eq $desktop -or $_.ExecutablePath -like $packageApps
})
if ($running.Count) {
    if (-not $Restart) { exit 21 }
    $byId = @{}
    foreach ($process in $running) { $byId[[int]$process.ProcessId] = $process }
    $shared = Get-SharedDesktopRoot $running $connection $byId
    if (-not $shared) { exit 21 }
    try { Stop-SharedDesktop $shared $running }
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
$env:NO_PROXY = (@($env:NO_PROXY, '127.0.0.1', 'localhost') | Where-Object { $_ }) -join ','
$launch = New-Object Diagnostics.ProcessStartInfo($desktop)
$launch.UseShellExecute = $false
$launch.WorkingDirectory = $PSScriptRoot
$process = [Diagnostics.Process]::Start($launch)
try {
    try {
        @{ pid = $process.Id; started = [string]$process.StartTime.ToUniversalTime().Ticks } |
            ConvertTo-Json -Compress | Set-Content -LiteralPath $launchRecord -Encoding Ascii
    } catch { [Console]::Error.WriteLine($_.Exception.Message) }
    if ($Restart) {
        $deadline = [DateTime]::UtcNow.AddSeconds(25)
        do {
            $current = Read-DesktopState 'desktop'
            if ($current.pid -eq $connection.pid -and $current.desktop -gt 0) { exit 0 }
            if ($process.HasExited) { break }
            Start-Sleep -Milliseconds 200
        } while ([DateTime]::UtcNow -lt $deadline)
        exit 25
    }
} finally {
    $process.Dispose()
}
