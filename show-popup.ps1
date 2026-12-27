param(
	[Parameter(Mandatory = $false)][string]$Title = 'DSH 提醒',
	[Parameter(Mandatory = $false)][string]$Body = '',
	[Parameter(Mandatory = $false)][int]$Seconds = 8,
	[Parameter(Mandatory = $false)][switch]$NoSound,
	[Parameter(Mandatory = $false)][string]$ActivateScript = '',
	[Parameter(Mandatory = $false)][string]$Anchor = '',
	[Parameter(Mandatory = $false)][int]$Width = 380,
	[Parameter(Mandatory = $false)][int]$Margin = 18
)

# 确定性提醒弹窗：屏幕角落的置顶小卡片，不抢焦点，点击切回应用，到时自动关闭。
#
# 位置：默认右下角（通知区左侧，避开屏幕边缘）。想换角落改同目录下的
# popup-config.json 即可（anchor 取 top-right / top-left / bottom-right / bottom-left）。
#
# 为什么需要它：Windows 会抑制「当前前台应用」发来的通知横幅——用户在应用里看界面时
# 系统通知只静默进操作中心，于是表现为「有时有提醒、有时没有」（2026-10-18 实测）。
# 本弹窗不依赖系统通知策略：只要进程活着就一定画出来，并自带提示音。
#
# 不抢焦点：用 WS_EX_NOACTIVATE + ShowWithoutActivation，你正在别的窗口打字不会被打断。

$ErrorActionPreference = 'Continue'

# 提示音：优先用系统「提醒」音的 wav，找不到再退回一声标准提示音。
function Play-Alert {
	if ($NoSound) { return }
	try {
		$wav = Join-Path $env:SystemRoot 'Media\Windows Notify Calendar.wav'
		if (Test-Path -LiteralPath $wav) {
			$player = New-Object System.Media.SoundPlayer $wav
			$player.Play()
			return
		}
	} catch {}
	try { [System.Media.SystemSounds]::Asterisk.Play() } catch {}
}

Play-Alert

try {
	Add-Type -AssemblyName System.Windows.Forms
	Add-Type -AssemblyName System.Drawing
} catch {
	Write-Output ('popup failed: assemblies unavailable: ' + $_.Exception.Message)
	exit 1
}

# 不抢焦点的窗体：ShowWithoutActivation + WS_EX_NOACTIVATE。
if (-not ('DshPopupForm' -as [type])) {
	Add-Type -TypeDefinition @'
using System;
using System.Windows.Forms;

public class DshPopupForm : Form
{
    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
            return cp;
        }
    }
}
'@ -ReferencedAssemblies System.Windows.Forms, System.Drawing
}

$screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea

# 位置配置：~/.dsh/DSH-Alerts/popup-config.json 可覆盖默认值（不存在就用默认）。
# 字段：anchor（top-right / top-left / bottom-right / bottom-left）、width、margin、seconds。
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$configPath = Join-Path (Join-Path $env:USERPROFILE '.dsh') 'DSH-Alerts\popup-config.json'
if (Test-Path -LiteralPath $configPath) {
	try {
		$cfg = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
		if ($cfg.anchor) { $Anchor = [string]$cfg.anchor }
		if ($cfg.width) { $Width = [int]$cfg.width }
		if ($cfg.margin) { $Margin = [int]$cfg.margin }
		if ($cfg.seconds) { $Seconds = [int]$cfg.seconds }
	} catch {}
}
if ($Anchor -eq '') { $Anchor = 'bottom-right' }

$height = 150
# 用 pid 错开，避免两条同时到达时完全重叠。
$offset = ([System.Diagnostics.Process]::GetCurrentProcess().Id % 3) * ($height + 12)

switch ($Anchor) {
	'top-left' {
		$x = $screen.Left + $Margin
		$y = $screen.Top + $Margin + $offset
	}
	'bottom-right' {
		$x = $screen.Right - $Width - $Margin
		$y = $screen.Bottom - $height - $Margin - $offset
	}
	'bottom-left' {
		$x = $screen.Left + $Margin
		$y = $screen.Bottom - $height - $Margin - $offset
	}
	default {
		# top-right：右上角，避开任务栏时钟与系统托盘。
		$x = $screen.Right - $Width - $Margin
		$y = $screen.Top + $Margin + $offset
	}
}

$form = New-Object DshPopupForm
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Bounds = New-Object System.Drawing.Rectangle($x, $y, $Width, $height)
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = [System.Drawing.Color]::FromArgb(31, 41, 51)

$accent = New-Object System.Windows.Forms.Panel
$accent.Bounds = New-Object System.Drawing.Rectangle(0, 0, 6, $height)
$accent.BackColor = [System.Drawing.Color]::FromArgb(228, 87, 46)
$form.Controls.Add($accent)

$titleLabel = New-Object System.Windows.Forms.Label
$titleLabel.Text = $Title
$titleLabel.ForeColor = [System.Drawing.Color]::White
$titleLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 11, [System.Drawing.FontStyle]::Bold)
$titleLabel.Bounds = New-Object System.Drawing.Rectangle(18, 14, ($Width - 40), 26)
$titleLabel.AutoEllipsis = $true
$form.Controls.Add($titleLabel)

$bodyLabel = New-Object System.Windows.Forms.Label
$bodyLabel.Text = $Body
$bodyLabel.ForeColor = [System.Drawing.Color]::FromArgb(226, 232, 240)
$bodyLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
$bodyLabel.Bounds = New-Object System.Drawing.Rectangle(18, 44, ($Width - 36), 62)
$form.Controls.Add($bodyLabel)

$hintLabel = New-Object System.Windows.Forms.Label
$hintLabel.Text = '点击这条切回 DeepSeek Harness（自动关闭）'
$hintLabel.ForeColor = [System.Drawing.Color]::FromArgb(148, 163, 184)
$hintLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 8)
$hintLabel.Bounds = New-Object System.Drawing.Rectangle(18, 112, ($Width - 96), 20)
$form.Controls.Add($hintLabel)

# 「历史」按钮：不用去开始菜单，弹窗上直接进历史窗口（用户 2026-10-18 要求）。
# 放在右下角，避免与提示文字抢位置；点它只开历史，不触发「切回应用」。
$historyButton = New-Object System.Windows.Forms.Button
$historyButton.Text = '历史'
$historyButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$historyButton.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(90, 110, 130)
$historyButton.BackColor = [System.Drawing.Color]::FromArgb(45, 58, 70)
$historyButton.ForeColor = [System.Drawing.Color]::FromArgb(226, 232, 240)
$historyButton.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 8.5)
$historyButton.Bounds = New-Object System.Drawing.Rectangle(($Width - 70), 106, 54, 26)
$historyButton.Add_Click({
	try {
		$history = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'reminder-history.ps1'
		if (Test-Path -LiteralPath $history) {
			Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
				-ArgumentList ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $history + '"') `
				-WindowStyle Hidden
		}
	} catch {}
	$form.Close()
})
$form.Controls.Add($historyButton)

# 点击任意位置：切回应用并关闭弹窗。
$onClick = {
	try {
		if ($ActivateScript -ne '' -and (Test-Path -LiteralPath $ActivateScript)) {
			Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
				-ArgumentList ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $ActivateScript + '"') `
				-WindowStyle Hidden
		}
	} catch {}
	$form.Close()
}
$form.Add_Click($onClick)
$titleLabel.Add_Click($onClick)
$bodyLabel.Add_Click($onClick)
$hintLabel.Add_Click($onClick)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = [Math]::Max(2000, $Seconds * 1000)
$timer.Add_Tick({ $timer.Stop(); $form.Close() })
$form.Add_Shown({ $timer.Start() })

[System.Windows.Forms.Application]::Run($form)
exit 0
