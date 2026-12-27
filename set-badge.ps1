<#
Taskbar overlay badge for the DeepSeek Harness window.

Uses ITaskbarList3::SetOverlayIcon - the same Windows mechanism a taskbar badge uses.
The icon is drawn in memory with GDI+ and applied to the app's own taskbar button;
it is cleared again by passing a null icon.

Usage:
  powershell -NoProfile -ExecutionPolicy Bypass -File set-badge.ps1 -Count 3
  powershell -NoProfile -ExecutionPolicy Bypass -File set-badge.ps1 -Clear

ASCII only on purpose: Windows PowerShell 5.1 decodes a .ps1 without a BOM as ANSI.
#>
param(
	[Parameter(Mandatory = $false)][int]$Count = 0,
	[Parameter(Mandatory = $false)][switch]$Clear,
	[Parameter(Mandatory = $false)][switch]$Check,
	[Parameter(Mandatory = $false)][switch]$ClearWhenForeground,
	[Parameter(Mandatory = $false)][switch]$Diag,
	[Parameter(Mandatory = $false)][string]$OutFile = '',
	[Parameter(Mandatory = $false)][string]$WindowTitleContains = 'DeepSeek Harness',
	[Parameter(Mandatory = $false)][string]$ProcessName = 'DeepSeek Harness'
)

$ErrorActionPreference = 'Stop'

# 优先加载预编译好的 DLL：每次 Add-Type 重新编译 C# 约 4.5 秒，探测每 1~2 秒一次
# 会互相拖垮（2026-10-20 实测探测频繁超时被杀）。DLL 不存在时才退回源码编译。
$helperDll = Join-Path $env:TEMP 'dsh-taskbar-helper-v2.dll'
if (-not ('DshTaskbar' -as [type]) -and (Test-Path -LiteralPath $helperDll)) {
	try { Add-Type -Path $helperDll } catch {}
}

if (-not ('DshTaskbar' -as [type])) {
	Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class DshTaskbar
{
    [ComImport]
    [Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ITaskbarList3
    {
        void HrInit();
        void AddTab(IntPtr hwnd);
        void DeleteTab(IntPtr hwnd);
        void ActivateTab(IntPtr hwnd);
        void SetActiveAlt(IntPtr hwnd);
        void MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fFullscreen);
        void SetProgressValue(IntPtr hwnd, ulong ullCompleted, ulong ullTotal);
        void SetProgressState(IntPtr hwnd, int tbpFlags);
        void RegisterTab(IntPtr hwndTab, IntPtr hwndMDI);
        void UnregisterTab(IntPtr hwndTab);
        void SetTabOrder(IntPtr hwndTab, IntPtr hwndInsertBefore);
        void SetTabActive(IntPtr hwndTab, IntPtr hwndMDI, uint dwReserved);
        void ThumbBarAddButtons(IntPtr hwnd, uint cButtons, IntPtr pButtons);
        void ThumbBarUpdateButtons(IntPtr hwnd, uint cButtons, IntPtr pButtons);
        void ThumbBarSetImageList(IntPtr hwnd, IntPtr himl);
        void SetOverlayIcon(IntPtr hwnd, IntPtr hIcon, [MarshalAs(UnmanagedType.LPWStr)] string pszDescription);
        void SetThumbnailTooltip(IntPtr hwnd, [MarshalAs(UnmanagedType.LPWStr)] string pszTip);
        void SetThumbnailClip(IntPtr hwnd, IntPtr prcClip);
    }

    [ComImport]
    [Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
    private class TaskbarList
    {
    }

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr hIcon);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    public static void SetOverlay(IntPtr hwnd, IntPtr hIcon, string description)
    {
        ITaskbarList3 list = (ITaskbarList3)new TaskbarList();
        list.HrInit();
        list.SetOverlayIcon(hwnd, hIcon, description);
    }

    public static void ReleaseIcon(IntPtr hIcon)
    {
        if (hIcon != IntPtr.Zero)
        {
            DestroyIcon(hIcon);
        }
    }

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    /** 窗口是否最小化。 */
    public static bool IsMinimized(IntPtr hwnd)
    {
        return hwnd != IntPtr.Zero && IsIconic(hwnd);
    }

    /** 窗口是否处于可见（未隐藏）状态；被别的窗口盖住仍算可见。 */
    public static bool IsShown(IntPtr hwnd)
    {
        return hwnd != IntPtr.Zero && IsWindowVisible(hwnd);
    }

    /** True when the given process currently owns the foreground window (covers every window of it). */
    /** PID of the window that currently has the foreground (0 when none). */
    public static int ForegroundProcessId()
    {
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero)
        {
            return 0;
        }
        uint owner;
        GetWindowThreadProcessId(hwnd, out owner);
        return (int)owner;
    }

    public static bool IsProcessForeground(int processId)
    {
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero)
        {
            return false;
        }
        uint owner;
        GetWindowThreadProcessId(hwnd, out owner);
        return owner == (uint)processId;
    }
}
'@
}

function Find-AppWindow {
	$candidates = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 }
	$byProcess = $candidates | Where-Object { $_.ProcessName -eq $ProcessName } | Select-Object -First 1
	if ($null -ne $byProcess) { return $byProcess }
	$byTitle = $candidates | Where-Object { $_.MainWindowTitle -like ('*' + $WindowTitleContains + '*') } | Select-Object -First 1
	if ($null -ne $byTitle) { return $byTitle }
	return $null
}

function New-BadgeIcon([int]$number) {
	Add-Type -AssemblyName System.Drawing
	$size = 32
	$bitmap = New-Object System.Drawing.Bitmap($size, $size)
	$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
	$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
	$graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
	$graphics.Clear([System.Drawing.Color]::Transparent)

	$red = [System.Drawing.Color]::FromArgb(255, 214, 38, 46)
	$brush = New-Object System.Drawing.SolidBrush($red)
	$graphics.FillEllipse($brush, 1, 1, $size - 2, $size - 2)

	if ($number -ge 1 -and $number -le 9) {
		$font = New-Object System.Drawing.Font('Segoe UI', 19, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
		$white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
		$format = New-Object System.Drawing.StringFormat
		$format.Alignment = [System.Drawing.StringAlignment]::Center
		$format.LineAlignment = [System.Drawing.StringAlignment]::Center
		$rect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
		$graphics.DrawString([string]$number, $font, $white, $rect, $format)
	}

	$graphics.Dispose()
	$handle = $bitmap.GetHicon()
	$bitmap.Dispose()
	return $handle
}

$window = Find-AppWindow
if ($null -eq $window) {
	Write-Output 'badge failed: app window not found'
	exit 2
}

# 判定「用户已经看到」只认一种情形：**本应用是前台窗口**。
#
# 2026-10-20 曾把「窗口还原且可见」也算作已看到（因为用户常把 DSH 摆在屏幕上、
# 前台却是别的东西）。2026-10-22 用户反馈这会造成新问题：「红点在我不点开界面的时候
# 也会消失，导致我不知道任务已经完成」——窗口在屏幕上不代表他看了。
# 因此回退为只认前台：只有他真正切回应用，角标才清。
if ($Check) {
	$state = 'background'
	$fgPid = [DshTaskbar]::ForegroundProcessId()
	$minimized = [DshTaskbar]::IsMinimized($window.MainWindowHandle)
	$visible = [DshTaskbar]::IsShown($window.MainWindowHandle)
	$isForeground = [DshTaskbar]::IsProcessForeground($window.Id)
	if ($isForeground) {
		$state = 'foreground'
	}
	if ($ClearWhenForeground -and $state -eq 'foreground') {
		# 清两次更保险：SetOverlayIcon 传空图标在个别情况下不会立刻抹掉角标，
		# 隔一小会儿再调一次，确保任务栏按钮恢复原状。
		[DshTaskbar]::SetOverlay($window.MainWindowHandle, [IntPtr]::Zero, '')
		Start-Sleep -Milliseconds 150
		[DshTaskbar]::SetOverlay($window.MainWindowHandle, [IntPtr]::Zero, '')
		$state = 'foreground-cleared'
	}
	if ($Diag) {
		Write-Output ('diag: app pid=' + $window.Id + ' foreground pid=' + $fgPid + ' minimized=' + $minimized + ' visible=' + $visible + ' state=' + $state)
	} elseif ($OutFile -ne '') {
		try {
			Set-Content -LiteralPath $OutFile -Value $state -Encoding ASCII -ErrorAction Stop
		} catch {
			Write-Output ('probe write failed: ' + $_.Exception.Message)
		}
	} else {
		Write-Output $state
	}
	exit 0
}

if ($Clear -or $Count -le 0) {
	# 清两次并留间隔：实测单次 SetOverlayIcon(空图标) 在窗口刚失焦/刚恢复时
	# 有时不生效，任务栏红点会挂着不走（2026-10-18 用户反馈「红点不会消失」）。
	[DshTaskbar]::SetOverlay($window.MainWindowHandle, [IntPtr]::Zero, '')
	Start-Sleep -Milliseconds 120
	[DshTaskbar]::SetOverlay($window.MainWindowHandle, [IntPtr]::Zero, '')
	if ($Diag) {
		Write-Output ('diag: clear hwnd=' + $window.MainWindowHandle + ' pid=' + $window.Id + '（已清两次）')
	}
	$message = 'badge cleared on pid ' + $window.Id
	Write-Output $message
	exit 0
}

$icon = New-BadgeIcon $Count
[DshTaskbar]::SetOverlay($window.MainWindowHandle, $icon, 'task finished')
[DshTaskbar]::ReleaseIcon($icon)
$message = 'badge set on pid ' + $window.Id + ' count ' + $Count
Write-Output $message
exit 0
