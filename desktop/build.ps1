$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
$output = Join-Path $project 'Codex Link.exe'
$icon = Join-Path $PSScriptRoot 'CodexLink.ico'
$mark = Join-Path $project 'web/codex-link.png'
$github = Join-Path $PSScriptRoot 'github-mark.png'
& $compiler /nologo /target:winexe /optimize+ /codepage:65001 "/out:$output" `
    "/win32manifest:$(Join-Path $PSScriptRoot 'app.manifest')" `
    "/win32icon:$icon" "/resource:$mark,CodexLink.Mark.png" "/resource:$github,GitHub.Mark.png" `
    /reference:System.Net.Http.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /reference:Microsoft.VisualBasic.dll `
    (Join-Path $PSScriptRoot 'CodexLink.cs') (Join-Path $PSScriptRoot 'RemotePages.cs')
exit $LASTEXITCODE
