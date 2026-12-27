param(
	[Parameter(Mandatory = $false)][switch]$Quiet
)

# DSH 提醒托盘图标：常驻通知区，点一下就出「提醒历史」，不用翻开始菜单。
#
# 为什么需要它：用户 2026-10-18 反馈「每次都要点开始菜单才能找还是有点繁琐」。
# 托盘图标是最短的路径：左键单击 → 历史窗口；右键 → 切回 DSH / 静音 / 退出。
#
# 单实例：用命名互斥体保证只跑一个，重复启动会静默退出。

$ErrorActionPreference = 'Continue'

# 单实例检查
$mutex = New-Object System.Threading.Mutex($false, 'Local\DshAlertNotifyTray')
$acquired = $false
try { $acquired = $mutex.WaitOne(0) } catch { $acquired = $false }
if (-not $acquired) {
	Write-Output 'tray already running'
	exit 0
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$historyScript = Join-Path $scriptDir 'reminder-history.ps1'
$activateScript = Join-Path $scriptDir 'activate-app.ps1'
$historyFile = Join-Path $env:LOCALAPPDATA 'DSH-Alerts\reminder-history.jsonl'
$configPath = Join-Path (Join-Path $env:USERPROFILE '.dsh') 'DSH-Alerts\popup-config.json'
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

try {
	Add-Type -AssemblyName System.Windows.Forms
	Add-Type -AssemblyName System.Drawing
} catch {
	Write-Output ('tray failed: ' + $_.Exception.Message)
	exit 1
}

function Start-Hidden([string]$filePath) {
	try {
		Start-Process -FilePath $psExe -ArgumentList ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $filePath + '"') -WindowStyle Hidden | Out-Null
	} catch {}
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$iconPath = Join-Path $scriptDir 'dsh-icon.png'
try {
	if (Test-Path -LiteralPath $iconPath) {
		# PNG 转成 Icon 需要位图；失败就用系统图标。
		$bmp = [System.Drawing.Bitmap]::FromFile($iconPath)
		$hicon = $bmp.GetHicon()
		$notify.Icon = [System.Drawing.Icon]::FromHandle($hicon)
		$bmp.Dispose()
	} else {
		$notify.Icon = [System.Drawing.SystemIcons]::Information
	}
} catch {
	$notify.Icon = [System.Drawing.SystemIcons]::Information
}

$notify.Text = 'DSH 提醒（点击查看历史）'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miHistory = $menu.Items.Add('查看提醒历史')
$miHistory.Add_Click({ Start-Hidden $historyScript })
$miActivate = $menu.Items.Add('切回 DeepSeek Harness')
$miActivate.Add_Click({ Start-Hidden $activateScript })
$miOpenFile = $menu.Items.Add('打开历史文件')
$miOpenFile.Add_Click({ if (Test-Path -LiteralPath $historyFile) { Start-Process notepad.exe $historyFile } })
$miQuiet = $menu.Items.Add('静音（不弹窗、不发声）')
$miQuiet.CheckOnClick = $true
if (Test-Path -LiteralPath $configPath) {
	try {
		$cfg = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
		if ($cfg.quiet) { $miQuiet.Checked = $true }
	} catch {}
}
$miQuiet.Add_Click({
	try {
		$cfg = @{ anchor = 'bottom-right'; width = 380; margin = 18; seconds = 8; quiet = [bool]$miQuiet.Checked }
		if (Test-Path -LiteralPath $configPath) {
			try {
				$current = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
				foreach ($p in $current.PSObject.Properties) { if ($p.Name -ne 'quiet') { $cfg[$p.Name] = $p.Value } }
			} catch {}
		}
		($cfg | ConvertTo-Json -Depth 3) | Set-Content -LiteralPath $configPath -Encoding UTF8
	} catch {}
})
$menu.Items.Add('-') | Out-Null
$miExit = $menu.Items.Add('退出托盘')
$miExit.Add_Click({
	$notify.Visible = $false
	$notify.Dispose()
	[System.Windows.Forms.Application]::Exit()
})
$notify.ContextMenuStrip = $menu

# 左键单击 → 历史窗口
$notify.Add_MouseClick({
	param($sender, $e)
	if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Start-Hidden $historyScript }
})

# 最近一条提醒做气泡提示（不打扰，只在托盘冒一下）
if (-not $Quiet) {
	try {
		if (Test-Path -LiteralPath $historyFile) {
			$last = Get-Content -LiteralPath $historyFile -Encoding UTF8 -Tail 1
			if ($last) {
				$obj = $last | ConvertFrom-Json
				$notify.BalloonTipTitle = [string]$obj.title
				$notify.BalloonTipText = [string]$obj.body
				$notify.ShowBalloonTip(3000)
			}
		}
	} catch {}
}

[System.Windows.Forms.Application]::Run()
$notify.Dispose()
