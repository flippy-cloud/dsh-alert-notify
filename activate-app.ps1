param(
	[Parameter(Mandatory = $false)][string]$WindowTitleContains = 'DeepSeek Harness',
	[Parameter(Mandatory = $false)][switch]$Minimize
)

# 把 DeepSeek Harness 窗口恢复并切到前台（供通知点击时调用），或最小化（测试用）。
#
# 为什么需要它：Windows 通知点一下要能切回应用，得有一个可被调用的入口。
# 本脚本就是这个入口：找到应用主窗口 → 最小化则还原 → 置前 → 必要时借用前台线程权限。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File activate-app.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File activate-app.ps1 -Minimize

$ErrorActionPreference = 'Continue'

if (-not ('ActGate' -as [type])) {
	Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class ActGate
{
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

    /** 最小化时还原，然后尽力把窗口提到前台。 */
    public static string Activate(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) { return "no-window"; }
        bool minimized = IsIconic(hwnd);
        if (minimized) { ShowWindow(hwnd, 9); }
        ShowWindow(hwnd, 5);
        BringWindowToTop(hwnd);

        IntPtr fg = GetForegroundWindow();
        uint fgPid;
        uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
        uint self = GetCurrentThreadId();
        bool attached = false;
        if (fgThread != self)
        {
            attached = AttachThreadInput(self, fgThread, true);
        }
        bool ok = SetForegroundWindow(hwnd);
        if (attached) { AttachThreadInput(self, fgThread, false); }

        SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
        SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
        return (minimized ? "restored" : "raised") + (ok ? "" : " (SetForegroundWindow refused)");
    }

    /** 最小化窗口（测试用）。 */
    public static void Minimize(IntPtr hwnd)
    {
        if (hwnd != IntPtr.Zero) { ShowWindow(hwnd, 6); }
    }
}
'@
}

$target = $null
foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
	try {
		if ($p.MainWindowHandle -ne 0 -and $p.MainWindowTitle -like ('*' + $WindowTitleContains + '*')) {
			$target = $p
			break
		}
	} catch {}
}

if ($null -eq $target) {
	Write-Output 'activate failed: app window not found'
	exit 2
}

if ($Minimize) {
	[ActGate]::Minimize($target.MainWindowHandle)
	Write-Output ('minimized pid ' + $target.Id)
	exit 0
}

$result = [ActGate]::Activate($target.MainWindowHandle)
Write-Output ('activate: ' + $result + ' (pid ' + $target.Id + ')')
exit 0
