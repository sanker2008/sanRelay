param([string]$Executable, [switch]$Stop)

# Snapshot the original instances once. New processes, including a recycled PID,
# are never added to the set that may be stopped.
function Get-AgyTargets([string]$Path, [int]$Session) {
    foreach ($item in Get-Process -Name Antigravity -ErrorAction SilentlyContinue) {
        if ($item.SessionId -ne $Session -or $item.Path -ne $Path) { continue }
        [pscustomobject]@{ Id = $item.Id; Path = $Path; Session = $Session; Started = $item.StartTime.Ticks }
    }
}

function Get-AgyInstance($Record) {
    $item = Get-Process -Id $Record.Id -ErrorAction SilentlyContinue
    if (!$item) { return }
    try {
        # Hold the handle while checking identity and acting on this process object.
        $null = $item.Handle
        if (!$item.HasExited -and $item.Id -eq $Record.Id -and $item.SessionId -eq $Record.Session -and
            $item.Path -eq $Record.Path -and $item.StartTime.Ticks -eq $Record.Started) { return $item }
    } catch { return }
}

function Stop-AgyTargets($Targets) {
    foreach ($record in $Targets) {
        $item = Get-AgyInstance $record
        if ($item -and $item.MainWindowHandle -ne [IntPtr]::Zero) { $null = $item.CloseMainWindow() }
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(8)
    foreach ($record in $Targets) {
        $item = Get-AgyInstance $record
        if (!$item) { continue }
        $remaining = [Math]::Max(0, [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds)
        if ($item.WaitForExit($remaining)) { continue }
        $item = Get-AgyInstance $record
        if ($item) {
            try { $item.Kill(); $null = $item.WaitForExit(1000) }
            catch { if (!$item.HasExited) { throw } }
        }
    }
}

if ($MyInvocation.InvocationName -eq '.') { return }
$ErrorActionPreference = 'Stop'
if (![IO.Path]::IsPathRooted($Executable) -or [IO.Path]::GetFileName($Executable) -ne 'Antigravity.exe') { exit 2 }
$target = [IO.Path]::GetFullPath($Executable)
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$targets = @(Get-AgyTargets $target $session)
if ($Stop -and $targets.Count) {
    Stop-AgyTargets $targets
    $targets = @(Get-AgyTargets $target $session)
}
if ($targets.Count) { exit 10 }
exit 0
