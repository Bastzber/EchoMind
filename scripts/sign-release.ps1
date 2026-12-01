<#
  sign-release.ps1 —— 一键给「当前开发目录」的程序签名并校验

  用法（发布前跑一次，先关掉 EchoMind 与后端）：
    powershell -ExecutionPolicy Bypass -File scripts\sign-release.ps1

  默认签：
    dist-v11-build\win-unpacked\EchoMind.exe
    dist-v11-build\win-unpacked\resources\backend\soundbot-backend\soundbot-backend.exe
  加 -Root <目录> 可以签别的安装目录。
#>
param(
  [string]$Root = 'dist-v11-build\win-unpacked'
)

$ErrorActionPreference = 'Stop'
$here = Split-Path $PSScriptRoot -Parent
if (-not [System.IO.Path]::IsPathRooted($Root)) { $Root = Join-Path $here $Root }

function Say([string]$t, [string]$c = 'Gray') { Write-Host $t -ForegroundColor $c }

$targets = @(
  (Join-Path $Root 'EchoMind.exe'),
  (Join-Path $Root 'resources\backend\soundbot-backend\soundbot-backend.exe')
) | Where-Object { Test-Path $_ }

if (-not $targets.Count) { Say "没找到要签名的文件（Root=$Root）" 'Red'; exit 1 }

foreach ($t in $targets) {
  & (Join-Path $PSScriptRoot 'selfsign.ps1') -Sign $t | Out-Null
}

Say ''
Say '--- 校验 ---' 'Cyan'
$bad = 0
foreach ($t in $targets) {
  $s = Get-AuthenticodeSignature -FilePath $t
  if ($s.Status -eq 'Valid') {
    Say ("[OK]   {0,-26} {1}" -f (Split-Path $t -Leaf), $s.SignerCertificate.Subject) 'Green'
  } else {
    $bad++
    Say ("[FAIL] {0,-26} {1}" -f (Split-Path $t -Leaf), $s.Status) 'Red'
  }
}
if ($bad) { exit 1 }
Say '全部已签名。' 'Green'
