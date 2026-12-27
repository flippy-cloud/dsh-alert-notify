<#
Native Windows toast notification (Action Center), self-registering.

Why the registration step exists: Windows only accepts a toast whose AppUserModelID
belongs to a registered application. Calling CreateToastNotifier with an id that has
no Start-menu shortcut makes Show() return without error while the system drops the
notification (verified: nothing lands in wpndatabase.db). Creating a Start-menu
shortcut that carries the AppUserModelID is the documented way to register it.

Usage:
  powershell -NoProfile -ExecutionPolicy Bypass -File show-toast.ps1 -Title "..." -Body "..." [-AppId <aumid>]

This file is deliberately ASCII-only: Windows PowerShell 5.1 decodes a .ps1 without a
BOM as ANSI (GBK here), which would corrupt non-ASCII text. Chinese text travels through
the command line instead, which is Unicode.
#>
param(
	[Parameter(Mandatory = $false)][string]$Title = '',
	[Parameter(Mandatory = $false)][string]$Body = '',
	[Parameter(Mandatory = $false)][switch]$Diag,
	[Parameter(Mandatory = $false)][switch]$ForegroundOnly,
	[Parameter(Mandatory = $false)][switch]$BannerIfMinimized,
	[Parameter(Mandatory = $false)][switch]$EnforceMinimizedGate,
	[Parameter(Mandatory = $false)][string]$Sound = 'ms-winsoundevent:Notification.Reminder',
	[Parameter(Mandatory = $false)][switch]$NoPopup,
	[Parameter(Mandatory = $false)][switch]$ForcePopup,
	[Parameter(Mandatory = $false)][int]$PopupSeconds = 8,
	[Parameter(Mandatory = $false)][string]$AppId = 'DeepSeek.Harness.Alerts.v2'
)

$ErrorActionPreference = 'Stop'

function Escape-Xml([string]$value) {
	if ($null -eq $value) { return '' }
	return $value.Replace('&', '&amp;').Replace('<', '&lt;').Replace('>', '&gt;').Replace('"', '&quot;').Replace("'", '&apos;')
}

# Register the AppUserModelID once by creating its Start-menu shortcut.
function Ensure-Registration([string]$aumid) {
	try {
		$programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
		if (-not (Test-Path -LiteralPath $programs)) { return }
		$link = Join-Path $programs ($aumid + '.lnk')
		if (Test-Path -LiteralPath $link) { return }
		$shell = New-Object -ComObject WScript.Shell
		$shortcut = $shell.CreateShortcut($link)
		$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
		$shortcut.Arguments = '-NoProfile -WindowStyle Hidden -Command "exit"'
		$shortcut.WorkingDirectory = Join-Path $env:SystemRoot 'System32'
		$shortcut.Description = 'Registers the DeepSeek Harness toast identity.'
		$shortcut.Save()
		Write-Output ('registered: ' + $link)
	} catch {
		Write-Output ('registration skipped: ' + $_.Exception.Message)
	}
}

# Register the AUMID identity in the registry.
# Windows only treats the id as a real application - and only then shows a banner -
# when Software\Classes\AppUserModelId\<aumid> exists with a display name and icon.
# Without it the toast is created (and lands in the database) but no banner appears.
function Ensure-Identity([string]$aumid, [string]$iconPath, [string]$displayName) {
	try {
		$key = 'HKCU:\Software\Classes\AppUserModelId\' + $aumid
		if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }

		# 显示名固定写为纯 ASCII（'DSH Alerts'），每次幂等覆盖。
		# 理由：这是通知头部的应用名，Windows 从本注册表值读取；而通过 PowerShell 命令行
		# 传中文会被 5.1 按 GBK 解码成乱码写进去，头部就一直显示乱码。
		# 通知的标题与正文没有这个问题（走 UTF-8 的 XML），中文照常显示。
		New-ItemProperty -Path $key -Name 'DisplayName' -Value $displayName -PropertyType String -Force | Out-Null

		if ((Test-Path -LiteralPath $iconPath) -and -not (Get-ItemProperty -Path $key -Name 'IconUri' -ErrorAction SilentlyContinue)) {
			New-ItemProperty -Path $key -Name 'IconUri' -Value $iconPath -PropertyType String -Force | Out-Null
		}
		if (-not (Get-ItemProperty -Path $key -Name 'ShowInSettings' -ErrorAction SilentlyContinue)) {
			New-ItemProperty -Path $key -Name 'ShowInSettings' -Value 1 -PropertyType DWord -Force | Out-Null
		}
	} catch {
		Write-Output ('identity registration skipped: ' + $_.Exception.Message)
	}
}

Ensure-Registration $AppId
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
# 默认名保持 ASCII，避免命令行编码把中文写坏；中文名由 Python 工具写。
Ensure-Identity $AppId (Join-Path $scriptDir 'dsh-icon.png') 'DSH Alerts'

# 前台抑制（用户 2026-10-16 选定的策略 B）：
# 应用正在前台时，系统本来就不会弹横幅（只会静默进操作中心），发出去等于白发；
# 所以这里直接跳过，让宿主只留任务栏角标；等用户切走时角标仍在，回来自然看到。
if (-not ('FgGate' -as [type])) {
	Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FgGate
{
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    public static int ForegroundProcessId()
    {
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero) { return 0; }
        uint owner;
        GetWindowThreadProcessId(hwnd, out owner);
        return (int)owner;
    }
}
'@
}

# 判定「应用是否在前台」：枚举含标题的可见窗口，取它们所属的进程号。
# 不用 Get-Process -Name：进程名带空格时全等比较会失败（实测 appPids 为空）。
function Get-AppProcessIds {
	$ids = New-Object System.Collections.Generic.List[int]
	foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
		try {
			if ($p.MainWindowHandle -ne 0 -and $p.MainWindowTitle -like '*DeepSeek Harness*') {
				$ids.Add($p.Id)
			}
		} catch {}
	}
	return ,$ids
}

# -ForegroundOnly：只回答「应用是否在前台」，不发通知。宿主用它决定是否值得发。
if ($ForegroundOnly) {
	$fg = [FgGate]::ForegroundProcessId()
	$appIds = Get-AppProcessIds
	$isFg = ($appIds -contains $fg)
	if ($Diag) { Write-Output ('diag: fgPid=' + $fg + ' appPids=' + ($appIds -join ',') + ' foreground=' + $isFg) }
	if ($isFg) { Write-Output 'foreground' } else { Write-Output 'background' }
	exit 0
}
# 窗口是否最小化：Win32 的确定性判据（不依赖前台窗口是谁）。
if (-not ('MinGate' -as [type])) {
	Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MinGate
{
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
    public static bool IsMinimized(IntPtr hwnd) { return hwnd != IntPtr.Zero && IsIconic(hwnd); }
}
'@
}

# 找出应用主窗口句柄（按标题枚举可见窗口，避免进程名比较的坑）。
function Get-AppWindows {
	$list = New-Object System.Collections.Generic.List[object]
	foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
		try {
			if ($p.MainWindowHandle -ne 0 -and $p.MainWindowTitle -like '*DeepSeek Harness*') { $list.Add($p) }
		} catch {}
	}
	return ,$list
}

# 最小化门槛（默认关闭）。
#
# 历史：2026-10-16 用户选过「策略 B：只在窗口最小化时弹横幅」，实现成 -BannerIfMinimized。
# 2026-10-18 用户反馈「只有红点、没有弹窗+声音」——原因正是窗口没有最小化（放在桌面上），
# 横幅与声音被这条门槛一并挡掉。因此门槛改为**需要 EnforceMinimizedGate 显式开启**：
# 只传 -BannerIfMinimized 不再抑制，通知照常弹出；确实想要安静模式时再叠加那个开关。
if ($BannerIfMinimized -and $EnforceMinimizedGate) {
	$wins = Get-AppWindows
	$minimized = $false
	foreach ($w in $wins) { if ([MinGate]::IsMinimized($w.MainWindowHandle)) { $minimized = $true } }
	if ($Diag) { Write-Output ('diag: windows=' + $wins.Count + ' minimized=' + $minimized + '（门槛已启用）') }
	if (-not $minimized) { Write-Output 'suppressed: app not minimized'; exit 0 }
} elseif ($Diag) {
	Write-Output 'diag: 最小化门槛未启用，通知照常发送'
}

# 点通知切回应用（用户 2026-10-16 要求：点右下角通知要能自动切进 DSH 界面）。
#
# Windows 通知的点击目标：activationType="protocol" + launch=<可启动目标>。
# 这里用一个**开始菜单快捷方式**作为启动目标：它指向 activate-app.ps1（还原并置前窗口），
# 实测点击后窗口会被还原到前台。快捷方式每次幂等重建，不用单独安装步骤。
function Ensure-ActivateShortcut([string]$scriptDir) {
	try {
		$programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
		if (-not (Test-Path -LiteralPath $programs)) { return '' }
		$link = Join-Path $programs 'DSH Alerts Activate.lnk'
		$activate = Join-Path $scriptDir 'activate-app.ps1'
		if (-not (Test-Path -LiteralPath $activate)) { return '' }
		$shell = New-Object -ComObject WScript.Shell
		$shortcut = $shell.CreateShortcut($link)
		$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
		$shortcut.Arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $activate + '"'
		$shortcut.WorkingDirectory = Join-Path $env:SystemRoot 'System32'
		$shortcut.Description = '激活 DeepSeek Harness 窗口'
		$shortcut.WindowStyle = 7
		$shortcut.Save()
		return ('file:///' + ($link -replace '\\', '/') -replace ' ', '%20')
	} catch {
		Write-Output ('activate shortcut skipped: ' + $_.Exception.Message)
		return ''
	}
}

try {
	[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
	[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
	[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null

	$safeTitle = Escape-Xml $Title
	$safeBody = Escape-Xml $Body
	$launch = Ensure-ActivateShortcut $scriptDir
	if ($Diag) { Write-Output ('diag: launch=' + $launch) }
	$launchAttr = Escape-Xml $launch
	# 提示音（用户 2026-10-16 选定 Reminder；想换可传 -Sound）：
	#   系统音：ms-winsoundevent:Notification.Default / .Reminder / .IM / .Mail / .SMS / .Alarm ...
	#   自定义：直接给 .wav 文件路径（给 .mp3 的路径同样写进 XML，能否播放取决于系统解码）
	#   静音：-Sound 'silent'（不写 audio 标签）
	$safeSound = Escape-Xml $Sound
	# 弹窗默认关闭（用户 2026-10-18 决定：改用系统通知，不再自建弹窗）。
	# 只有 popup-config.json 里 "popup": true 或显式 -ForcePopup 时才走自建弹窗。
	$usePopup = $false
	# 系统通知横幅开关（用户 2026-10-25：观察到「有弹窗但没有红点」，要求关掉弹窗只留红点）。
	# popup-config.json 里 "toast": false 即不再弹 Windows 横幅，仅保留任务栏角标与页内提醒条。
	$useToast = $true
	if ($ForcePopup) { $usePopup = $true }
	if ($NoPopup) { $usePopup = $false }
	if (-not $ForcePopup -and -not $NoPopup) {
		$cfgPath = Join-Path (Join-Path $env:USERPROFILE '.dsh') 'DSH-Alerts\popup-config.json'
		if (Test-Path -LiteralPath $cfgPath) {
			try {
				$cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
				if ($cfg.popup -eq $true) { $usePopup = $true }
				if ($cfg.toast -eq $false) { $useToast = $false }
				if ($cfg.sound -eq $false) { $Sound = 'silent' }
			} catch {}
		}
	}
	if (-not $useToast) {
		if ($Diag) { Write-Output 'diag: 系统通知横幅已按配置关闭（toast=false），仅角标与页内提醒条生效' }
		Write-Output 'toast disabled by config'
		exit 0
	}
	$audioTag = ''
	$effectiveSound = $Sound
	# 弹窗启用时声音交给弹窗播放，系统通知静音留档，避免响两次；
	# 弹窗关闭时系统通知自带提示音（用户要的「系统通知 + 声音」）。
	if ($usePopup) { $effectiveSound = 'silent' }
	if ($effectiveSound -ne 'silent' -and $effectiveSound -ne '') {
		$audioTag = '  <audio src="' + (Escape-Xml $effectiveSound) + '" />'
	}
	if ($Diag) { Write-Output ('diag: sound=' + $safeSound + '（实际使用 ' + $effectiveSound + '，弹窗=' + $usePopup + '）') }
	$xml = @"
<toast activationType="protocol" launch="$launchAttr">
  <visual>
    <binding template="ToastGeneric">
      <text>$safeTitle</text>
      <text>$safeBody</text>
    </binding>
  </visual>
$audioTag
</toast>
"@

	$doc = New-Object Windows.Data.Xml.Dom.XmlDocument
	$doc.LoadXml($xml)
	$toast = New-Object Windows.UI.Notifications.ToastNotification $doc
	[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AppId).Show($toast)
	Write-Output ('toast sent with app id ' + $AppId)

	# 提醒历史：每条通知都落盘一份，错过时能事后查（用户 2026-10-18 要求）。
	# 一行一条 JSON，便于查看器解析，也便于你直接用文本工具翻。
	try {
		$historyDir = Join-Path $env:LOCALAPPDATA 'DSH-Alerts'
		if (-not (Test-Path -LiteralPath $historyDir)) { New-Item -ItemType Directory -Path $historyDir -Force | Out-Null }
		$historyFile = Join-Path $historyDir 'reminder-history.jsonl'
		$record = [pscustomobject]@{
			time = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
			title = $Title
			body = $Body
		}
		($record | ConvertTo-Json -Compress) | Add-Content -LiteralPath $historyFile -Encoding UTF8
		Write-Output ('history appended: ' + $historyFile)
	} catch {
		Write-Output ('history append failed: ' + $_.Exception.Message)
	}

	# 确定性弹窗（可选）：默认关闭，只有配置或 -ForcePopup 打开时才用。
	# 用户 2026-10-18 决定回到系统通知，因此这里默认不启动。
	if ($usePopup) {
		$popup = Join-Path $scriptDir 'show-popup.ps1'
		$activate = Join-Path $scriptDir 'activate-app.ps1'
		if (Test-Path -LiteralPath $popup) {
			try {
				$argList = @(
					'-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
					'-File', ('"' + $popup + '"'),
					'-Title', ('"' + ($Title -replace '"', '') + '"'),
					'-Body', ('"' + ($Body -replace '"', '') + '"'),
					'-Seconds', [string]$PopupSeconds,
					'-ActivateScript', ('"' + $activate + '"')
				) -join ' '
				Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
					-ArgumentList $argList -WindowStyle Hidden | Out-Null
				Write-Output 'popup launched'
			} catch {
				Write-Output ('popup launch failed: ' + $_.Exception.Message)
			}
		} else {
			Write-Output ('popup script missing: ' + $popup)
		}
	}
	exit 0
} catch {
	Write-Output ('toast failed: ' + $_.Exception.Message)
	exit 1
}
