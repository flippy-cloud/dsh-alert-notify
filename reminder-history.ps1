param(
	[Parameter(Mandatory = $false)][switch]$Console,
	[Parameter(Mandatory = $false)][int]$Limit = 0
)

# 提醒历史查看器：把错过的那条提醒找回来（用户 2026-10-18 要求）。
#
# 数据来源：%LOCALAPPDATA%\DSH-Alerts\reminder-history.jsonl
# 每条通知发送时都会追加一行（时间 / 标题 / 正文），因此即使弹窗一闪而过、或者当时不在电脑前，
# 也能在这里查到原文。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File reminder-history.ps1          # 打开图形窗口
#   powershell -NoProfile -ExecutionPolicy Bypass -File reminder-history.ps1 -Console # 在控制台打印

$ErrorActionPreference = 'Continue'

$historyDir = Join-Path $env:LOCALAPPDATA 'DSH-Alerts'
$historyFile = Join-Path $historyDir 'reminder-history.jsonl'
$activateScript = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'activate-app.ps1'

function Read-History {
	$items = New-Object System.Collections.Generic.List[object]
	if (-not (Test-Path -LiteralPath $historyFile)) { return ,$items }
	try {
		foreach ($line in [System.IO.File]::ReadAllLines($historyFile, [System.Text.Encoding]::UTF8)) {
			if ([string]::IsNullOrWhiteSpace($line)) { continue }
			try {
				$obj = $line | ConvertFrom-Json
				$items.Add([pscustomobject]@{
					time = [string]$obj.time
					title = [string]$obj.title
					body = [string]$obj.body
				})
			} catch {}
		}
	} catch {}
	return ,$items
}

$all = Read-History
$items = @($all | Sort-Object time -Descending)
if ($Limit -gt 0) { $items = @($items | Select-Object -First $Limit) }

if ($Console -or $items.Count -eq 0 -and $Console) {
	Write-Output ('历史文件：' + $historyFile)
	Write-Output ('记录条数：' + $items.Count)
	Write-Output ''
	foreach ($item in $items) {
		Write-Output ($item.time + '  ' + $item.title)
		Write-Output ('    ' + $item.body)
	}
	if ($items.Count -eq 0) { Write-Output '（还没有任何提醒记录）' }
	exit 0
}

try {
	Add-Type -AssemblyName System.Windows.Forms
	Add-Type -AssemblyName System.Drawing
} catch {
	Write-Output ('history viewer failed: ' + $_.Exception.Message)
	exit 1
}

$form = New-Object System.Windows.Forms.Form
$form.Text = 'DSH 提醒历史'
$form.Width = 760
$form.Height = 480
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.BackColor = [System.Drawing.Color]::FromArgb(248, 250, 252)
try { $form.Icon = [System.Drawing.SystemIcons]::Information } catch {}

$list = New-Object System.Windows.Forms.ListView
$list.View = [System.Windows.Forms.View]::Details
$list.FullRowSelect = $true
$list.GridLines = $false
$list.Bounds = New-Object System.Drawing.Rectangle(12, 12, 720, 356)
$list.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9.5)
$list.Columns.Add('时间', 150) | Out-Null
$list.Columns.Add('标题', 180) | Out-Null
$list.Columns.Add('内容', 370) | Out-Null
foreach ($item in $items) {
	$row = New-Object System.Windows.Forms.ListViewItem($item.time)
	$row.SubItems.Add($item.title) | Out-Null
	$row.SubItems.Add($item.body) | Out-Null
	$list.Items.Add($row) | Out-Null
}
$form.Controls.Add($list)

$refresh = New-Object System.Windows.Forms.Button
$refresh.Text = '刷新'
$refresh.Bounds = New-Object System.Drawing.Rectangle(12, 380, 90, 30)
$refresh.Add_Click({
	$latest = @((Read-History) | Sort-Object time -Descending)
	$list.Items.Clear()
	foreach ($item in $latest) {
		$row = New-Object System.Windows.Forms.ListViewItem($item.time)
		$row.SubItems.Add($item.title) | Out-Null
		$row.SubItems.Add($item.body) | Out-Null
		$list.Items.Add($row) | Out-Null
	}
})
$form.Controls.Add($refresh)

$openApp = New-Object System.Windows.Forms.Button
$openApp.Text = '切回 DSH'
$openApp.Bounds = New-Object System.Drawing.Rectangle(112, 380, 100, 30)
$openApp.Add_Click({
	if (Test-Path -LiteralPath $activateScript) {
		Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
			-ArgumentList ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $activateScript + '"') `
			-WindowStyle Hidden
	}
})
$form.Controls.Add($openApp)

$openFile = New-Object System.Windows.Forms.Button
$openFile.Text = '打开历史文件'
$openFile.Bounds = New-Object System.Drawing.Rectangle(222, 380, 120, 30)
$openFile.Add_Click({
	if (Test-Path -LiteralPath $historyFile) { Start-Process notepad.exe $historyFile }
})
$form.Controls.Add($openFile)

$clear = New-Object System.Windows.Forms.Button
$clear.Text = '清空历史'
$clear.Bounds = New-Object System.Drawing.Rectangle(352, 380, 100, 30)
$clear.Add_Click({
	$confirm = [System.Windows.Forms.MessageBox]::Show('确定清空全部提醒历史？此操作不可恢复。', '确认清空', 'YesNo', 'Warning')
	if ($confirm -eq 'Yes') {
		try { if (Test-Path -LiteralPath $historyFile) { Remove-Item -LiteralPath $historyFile -Force } } catch {}
		$list.Items.Clear()
	}
})
$form.Controls.Add($clear)

$hint = New-Object System.Windows.Forms.Label
$hint.Text = '双击任意一条可切回 DSH；历史文件：' + $historyFile
$hint.ForeColor = [System.Drawing.Color]::FromArgb(100, 116, 139)
$hint.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 8.5)
$hint.Bounds = New-Object System.Drawing.Rectangle(464, 386, 268, 20)
$form.Controls.Add($hint)

$list.Add_DoubleClick({
	if (Test-Path -LiteralPath $activateScript) {
		Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
			-ArgumentList ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $activateScript + '"') `
			-WindowStyle Hidden
	}
})

[void]$form.ShowDialog()
exit 0
