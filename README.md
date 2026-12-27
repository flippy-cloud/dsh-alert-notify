# dsh-alert-notify

提问与完成提醒，给 DeepSeek Harness 的 Windows 桌面用户：当代理向你提问、一轮回答结束或工作流跑完时，用系统通知横幅、提示音、任务栏未读红点和页内提醒条把你叫回来，点通知可直接切回应用。

> 英文简介：Question and completion reminders for DeepSeek Harness on Windows — system toast banners, sound, taskbar unread badge, in-page reminder bar and a history drawer. Click a toast to return to the app.

## 功能

- **提问提醒**：代理向你提问时提醒。
- **完成提醒**：一轮回答结束时提醒；工作流整体跑完也提醒。
- **多任务合并**：未读按会话计数，短时间内的多次完成合并成一条通知，避免并发任务刷屏；子代理完成不打扰。
- **多种提醒方式**：Windows 系统通知横幅、提示音、任务栏未读红点、页内提醒条，以及右侧的提醒历史抽屉。
- **回到前台自动清未读**：红点保留时长、最长保留时间都可调。
- **点击切回应用**：点系统通知会把 DeepSeek Harness 主窗口叫回前台。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| 操作系统 | Windows 10 / 11（依赖 Windows PowerShell 5.1 的系统通知与任务栏 API） |
| DeepSeek Harness | `>=0.4.0-rc.1 <0.5.0-0`（已在 0.4.0-rc.1 上验证） |
| Node.js | `>=22` |

## 安装

在 DSH 插件市场搜索 `dsh-alert-notify`，或使用命令行：

```bash
dsh plugin add @alen-he/dsh-alert-notify
```

装好后重启 DeepSeek Harness（或在插件管理器里启用）。也可以直接从 GitHub 安装：

```bash
dsh plugin add github:flippy-cloud/dsh-alert-notify
```

## 设置

打开 DeepSeek Harness 的 设置 → 插件 → 提问与完成提醒，可实时调整（即时生效，无需重启）：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关：关掉后不再提醒 |
| `notifyOnComplete` | `true` | 一轮回答结束时提醒 |
| `notifyOnQuestion` | `true` | 代理向你提问时提醒 |
| `toast` | `true` | 系统通知横幅 |
| `sound` | `true` | 提示音 |
| `badge` | `true` | 任务栏红点（未读角标） |
| `badgeMinSeconds` | `2` | 回到前台后红点至少保留几秒（0–120） |
| `coalesceSeconds` | `3` | 多次完成合并成一条通知的窗口秒数（0–30） |
| `badgeMaxMinutes` | `720` | 一直不回应用时红点最多留多久，单位分钟（5–1440） |
| `pollSeconds` | `2` | 检查是否回到前台的间隔秒数（1–10） |
| `notifyOnWorkflowEnd` | `true` | 工作流整体跑完也提醒 |
| `soundName` | `Reminder` | Windows 系统提示音：`Reminder` / `Default` / `IM` / `Mail` / `无` |

运行期还有一个轻量配置文件 `~/.dsh/DSH-Alerts/popup-config.json`（由插件自动创建），记录弹窗／横幅／提示音的同步状态和弹窗位置（`anchor`、`width`、`margin`、`seconds`）。它放在用户目录而不是安装目录，所以 npm 的只读包目录和插件升级都不会影响你的设置。

## 隐私与数据

- 所有提醒都在本机完成，**插件不发起任何网络请求**（源码内无 `fetch`、`XMLHttpRequest`、`WebSocket` 或 `Invoke-WebRequest`）。
- 提醒历史与页内偏好存在 DeepSeek Harness 页面的 `localStorage`（`dsh-alert-notify:prefs`、`dsh-alert-notify:history`），不离开本机。
- 为了生成 Windows 通知与任务栏图标，脚本会在当前用户的开始菜单程序目录创建/更新一个通知快捷方式，并在当前用户的注册表下登记应用标识；卸载插件后这些系统项不影响其他程序。

## 已知限制

- 仅支持 Windows；非 Windows 平台无法弹出系统通知和任务栏角标。
- 子代理的完成不提醒，只提醒你能直接看到的会话。
- 维护说明：调试用的日志和启动标记写到系统临时目录（可用环境变量 `DSH_ALERT_LOG`、`DSH_ALERT_MARKER` 改写，仅供排查问题）。

## 开发与许可

- 许可证：MIT，见 [LICENSE](LICENSE)。
- 更新记录：[CHANGELOG.md](CHANGELOG.md)。
- 仓库：<https://github.com/flippy-cloud/dsh-alert-notify>。
