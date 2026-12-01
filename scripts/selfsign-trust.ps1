<#
  selfsign-trust.ps1 —— 把自签名证书装进「受信任的根 + 受信任的发布者」

  作用：装完之后，本机双击签过名的 EchoMind.exe 不再显示「未知发布者」。
  范围：默认只装到当前用户（不需要管理员）；-Machine 需要管理员，装到全机器。
  注意：自签名没有 SmartScreen 信誉，全新机器仍会有「Windows 已保护你的电脑」，
       点「更多信息 → 仍要运行」即可；签过名 + 装过证书的机器则干净。
#>
param(
  [string]$CerPath = 'E:\AI音效管理器\echomind-selfsign\echomind-selfsign.cer',
  [switch]$Machine
)

$ErrorActionPreference = 'Stop'
function Say([string]$t, [string]$c = 'Gray') { Write-Host $t -ForegroundColor $c }

if (-not (Test-Path $CerPath)) { Say "找不到证书：$CerPath" 'Red'; exit 1 }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$scope = if ($Machine -and $isAdmin) { 'LocalMachine' } else { 'CurrentUser' }
if ($Machine -and -not $isAdmin) { Say '没管理员权限，改装到当前用户。' 'Yellow' }

foreach ($store in @('Root', 'TrustedPublisher')) {
  $target = "Cert:\$scope\$store"
  try {
    Import-Certificate -FilePath $CerPath -CertStoreLocation $target | Out-Null
    Say "[OK] 已导入 $target" 'Green'
  } catch {
    Say "[ERR] 导入 $target 失败：$($_.Exception.Message)" 'Red'
  }
}

$cert = Get-PfxCertificate -FilePath (Join-Path (Split-Path $CerPath) 'echomind-selfsign.pfx') -ErrorAction SilentlyContinue
Say ''
Say "装好了（范围：$scope）。现在双击签过名的 EchoMind.exe 应显示发布者为 EchoMind。" 'Cyan'
