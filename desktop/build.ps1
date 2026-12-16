param([switch]$WithGlass, [string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
if (-not $OutputDirectory) { $OutputDirectory = $project }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
if ($WithGlass) {
    $dotnet = if ($env:CODEXLINK_DOTNET) { $env:CODEXLINK_DOTNET } else { 'dotnet.exe' }
    & $dotnet publish (Join-Path $PSScriptRoot 'Glass/Glass.csproj') -c Release -r win-x64 -o (Join-Path $OutputDirectory 'glass')
    if ($LASTEXITCODE -ne 0) { throw 'Glass build failed.' }
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
$output = Join-Path $OutputDirectory 'Codex Link.exe'
$icon = Join-Path $PSScriptRoot 'CodexLink.ico'
$mark = Join-Path $project 'web/codex-link.png'
$github = Join-Path $PSScriptRoot 'github-mark.png'
$iconResources = foreach ($name in 'wifi', 'world', 'link', 'settings') {
    "/resource:$(Join-Path $PSScriptRoot "icons/$name.png"),CodexLink.Icons.$name.png"
}
& $compiler /nologo /target:winexe /optimize+ /codepage:65001 "/out:$output" `
    "/win32manifest:$(Join-Path $PSScriptRoot 'app.manifest')" `
    "/win32icon:$icon" "/resource:$mark,CodexLink.Mark.png" "/resource:$github,GitHub.Mark.png" @iconResources `
    "/resource:$(Join-Path $PSScriptRoot 'icons/LICENSE.txt'),CodexLink.Icons.LICENSE.txt" `
    /reference:System.Net.Http.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /reference:Microsoft.VisualBasic.dll `
    (Join-Path $PSScriptRoot 'CodexLink.cs') (Join-Path $PSScriptRoot 'RemotePages.cs') (Join-Path $PSScriptRoot 'GlassHost.cs')
exit $LASTEXITCODE
