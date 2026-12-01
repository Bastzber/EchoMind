<#
  selfsign.ps1 —— 自签名代码签名（无需购买证书，无需 Windows SDK）

  用法：
    # 1) 首次：建证书（PFX 默认落在 E:\AI音效管理器\echomind-selfsign，不进仓库）
    powershell -ExecutionPolicy Bypass -File scripts\selfsign.ps1 -Init

    # 2) 签名：给 exe 签名并校验
    powershell -ExecutionPolicy Bypass -File scripts\selfsign.ps1 -Sign dist-v11-build\win-unpacked\EchoMind.exe

  说明：
    - 用 New-SelfSignedCertificate 生成 CodeSigning 证书（EKU 1.3.6.1.5.5.7.3.3）
    - 用 Set-AuthenticodeSignature 签名（系统自带，不依赖 signtool）
    - 自签名只解决「文件没被篡改 + 有发布者名」，SmartScreen 仍会警告，
      除非目标机器把你的证书装进「受信任的根 + 受信任的发布者」（见 selfsign-trust.ps1）
#>
param(
  [switch]$Init,
  [string[]]$Sign,
  [string]$OutDir = 'E:\AI音效管理器\echomind-selfsign',
  [string]$Subject = 'CN=EchoMind Self-Signed, O=EchoMind, C=CN'
)

$ErrorActionPreference = 'Stop'
$pfxPath = Join-Path $OutDir 'echomind-selfsign.pfx'
$cerPath = Join-Path $OutDir 'echomind-selfsign.cer'
$pwdPath = Join-Path $OutDir 'echomind-selfsign.password.txt'

function Say([string]$t, [string]$c = 'Gray') { Write-Host $t -ForegroundColor $c }

if ($Init) {
  New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
  if (Test-Path $pfxPath) {
    Say "证书已存在：$pfxPath（要换新证书先删它）" 'Yellow'
  } else {
    $cert = New-SelfSignedCertificate `
      -Type CodeSigningCert `
      -Subject $Subject `
      -KeyUsage DigitalSignature `
      -KeyAlgorithm RSA -KeyLength 3072 `
      -HashAlgorithm SHA256 `
      -CertStoreLocation 'Cert:\CurrentUser\My' `
      -NotAfter (Get-Date).AddYears(5)
    # 随机口令（PFX 必须带密码；口令文件与证书放一起，不进仓库）
    $plain = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ })
    $secure = ConvertTo-SecureString -String $plain -AsPlainText -Force
    Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $secure | Out-Null
    Export-Certificate -Cert $cert -FilePath $cerPath | Out-Null
    Set-Content -Path $pwdPath -Value $plain -Encoding ASCII
    Say "[OK] 已生成自签名证书" 'Green'
    Say "     PFX : $pfxPath" 
    Say "     CER : $cerPath"
    Say "     口令: $pwdPath"
    Say "     指纹: $($cert.Thumbprint)"
  }
}

if (-not (Test-Path $pfxPath)) {
  Say "找不到 PFX：$pfxPath。先跑 -Init。" 'Red'
  exit 1
}
$plainPwd = (Get-Content $pwdPath -Raw).Trim()
$securePwd = ConvertTo-SecureString -String $plainPwd -AsPlainText -Force

$targets = @()
if ($Sign) { $targets = $Sign }
if (-not $targets.Count) { Say '没有要签名的文件（用 -Sign 传路径）' 'Yellow'; exit 0 }

# 关键：Get-PfxCertificate 面对带密码的 PFX 会**弹密码框**，
# 在非交互进程里就是卡死（表现是「签名跑到超时就没了」）。
# 所以先带口令导入到当前用户的个人存储，再拿这份证书去签。
$cert = Import-PfxCertificate -FilePath $pfxPath -CertStoreLocation 'Cert:\CurrentUser\My' -Password $securePwd -Exportable:$false
Say ("用证书签名：{0}  指纹 {1}" -f $cert.Subject, $cert.Thumbprint) 'Cyan'

foreach ($target in $targets) {
  $full = [System.IO.Path]::GetFullPath($target)
  if (-not (Test-Path $full)) { Say "跳过（不存在）: $full" 'Yellow'; continue }
  try {
    # 不加 -TimestampServer：自签名证书的时间戳没价值，而时间戳要走公网，
    # 国内网络下经常卡几十秒直到超时（表现就是「签名没反应」）。
    $sig = Set-AuthenticodeSignature -FilePath $full -Certificate $cert -HashAlgorithm SHA256
    $check = Get-AuthenticodeSignature -FilePath $full
    if ($check.Status -eq 'Valid') {
      Say ("[OK] 已签名 {0}  ({1})" -f (Split-Path $full -Leaf), $check.SignerCertificate.Subject) 'Green'
    } else {
      Say ("[WARN] {0} 状态={1}：{2}" -f (Split-Path $full -Leaf), $check.Status, $check.StatusMessage) 'Yellow'
    }
  } catch {
    Say ("[ERR] 签名失败 {0}: {1}" -f $full, $_.Exception.Message) 'Red'
  }
}

Say ''
Say '提醒：自签名证书要装进目标机器的「受信任的根 + 受信任的发布者」才不弹未知发布者：' 'DarkGray'
Say "  powershell -ExecutionPolicy Bypass -File scripts\selfsign-trust.ps1" 'DarkGray'
