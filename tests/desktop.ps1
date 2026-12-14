# Run with Windows PowerShell against a test build. No UI launch or real process actions.
param([Parameter(Mandatory)][string]$PanelExe)
$ErrorActionPreference = 'Stop'
function Check($condition, $message) { if (!$condition) { throw $message } }

function Test-ProcessScope {
    . (Join-Path $PSScriptRoot '../lib/agy-process.ps1')
    $path = 'C:\Test\Antigravity.exe'
    function Fake($id, $session, $location) {
        $record = [pscustomobject]@{ Id = $id; SessionId = $session; Path = $location; StartTime = [DateTime]::UtcNow
            HasExited = $false; MainWindowHandle = [IntPtr]1; Handle = [IntPtr]2; Closed = $false; Killed = $false }
        $record | Add-Member ScriptMethod CloseMainWindow { $this.Closed = $true }
        $record | Add-Member ScriptMethod WaitForExit { return $false }
        $record | Add-Member ScriptMethod Kill { $this.Killed = $true }
        return $record
    }
    $records = @((Fake 1 7 $path), (Fake 2 8 $path), (Fake 3 7 'C:\Other\Antigravity.exe'), (Fake 4 7 $path))
    function Get-Process {
        [CmdletBinding()]param([string]$Name, [int]$Id)
        if ($Name) { return $records }
        return $records | Where-Object Id -eq $Id
    }
    $targets = @(Get-AgyTargets $path 7)
    Check ($targets.Count -eq 2) 'Unexpected target set'
    $records[3].StartTime = $records[3].StartTime.AddSeconds(10)
    $records += Fake 5 7 $path
    Stop-AgyTargets $targets
    Check ($records[0].Closed -and $records[0].Killed) 'Original identity was not handled'
    Check (@($records | Where-Object { $_.Closed -or $_.Killed }).Count -eq 1) 'Non-target affected'
}
Test-ProcessScope

Add-Type -AssemblyName System.Windows.Forms
$assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $PanelExe).Path))
$type = $assembly.GetType('ControlPanel', $true)
$flags = [Reflection.BindingFlags]'Instance,NonPublic,Public'
$panel = [Runtime.Serialization.FormatterServices]::GetUninitializedObject($type)
[GC]::SuppressFinalize($panel)
$combo = [Windows.Forms.ComboBox]::new()
$runtime = Join-Path ([IO.Path]::GetTempPath()) ('sanrelay-ui-' + [Guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($runtime)
$log = Join-Path $runtime 'server.log'
$pref = Join-Path $runtime 'tailscale-8765.json'
try {
    $type.GetField('runtime', $flags).SetValue($panel, $runtime)
    $type.GetField('adapters', $flags).SetValue($panel, $combo)
    [IO.File]::WriteAllText($log, "sanRelay http://192.168.1.23:8765`nsanRelay http://127.0.0.1:8765`nready")
    $type.GetMethod('ReadServiceLog', $flags).Invoke($panel, $null)
    $preferred = $type.GetField('lastAddress', $flags).GetValue($panel)
    Check ($preferred.ToString() -eq '127.0.0.1') 'Old log header selected'
    foreach ($address in @('127.0.0.1', '192.0.2.99')) {
        $type.GetMethod('RefreshAdapters', $flags).Invoke($panel, @([Net.IPAddress]::Parse($address)))
        $selected = $type.GetMethod('SelectedAddress', $flags).Invoke($panel, $null)
        Check ($selected.ToString() -eq '127.0.0.1') 'Missing or local-only adapter widened to LAN'
    }
    $web = [Activator]::CreateInstance($type.GetNestedType('WebSnapshot', 'NonPublic'))
    $web.lastAddress = '10.1.1.1'
    $getAddress = $type.GetMethod('PreferredAddress', $flags)
    Check ($getAddress.Invoke($panel, @($web)).ToString() -eq $web.lastAddress) 'Stopped preference lost'
    $node = Get-Process -Name node -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($node) {
        $web.pid = $web.gatewayPid = $node.Id
        $web.enabled = $web.ready = $true
        $web.address = '127.0.0.1'
        Check ($getAddress.Invoke($panel, @($web)).ToString() -eq $web.address) 'Live web state not preferred'
        $tail = [Activator]::CreateInstance($type.GetNestedType('TailState', 'NonPublic'))
        $tail.backendPid = $tail.pid = $node.Id
        $tail.enabled = $false
        $tail.revision = 'current'
        $confirmed = $type.GetMethod('TailConfirmed', [Reflection.BindingFlags]'Static,NonPublic')
        Check ($confirmed.Invoke($null, @($web, $tail, $false, 'current'))) 'Matching snapshot not accepted'
        Check (!$confirmed.Invoke($null, @($web, $tail, $false, 'old'))) 'Stale preference accepted'
        Check (!$confirmed.Invoke($null, @($web, $tail, $true, 'current'))) 'Mismatched state accepted'
        $tail.pid = 0
        Check (!$confirmed.Invoke($null, @($web, $tail, $false, 'current'))) 'Stale gateway accepted'
    }
    foreach ($value in @('{"enabled":false}', '{"enabled":"true"}', '{', '{"enabled":true}')) {
        [IO.File]::WriteAllText($pref, $value)
        $enabled = $type.GetMethod('TailEnabled', $flags).Invoke($panel, [object[]]@($null))
        Check ($enabled -eq ($value -eq '{"enabled":true}')) 'Preference was not read as a boolean'
    }
    Write-Output 'PASS: process scope, adapter restoration, Tailscale preferences and snapshot identity'
} finally {
    $combo.Dispose()
    [IO.File]::Delete($log)
    [IO.File]::Delete($pref)
    [IO.Directory]::Delete($runtime)
}
