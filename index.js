import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';

/**
 * 提醒增强 · 宿主半边（全局）
 *
 * 作用范围：本插件挂在 Host 进程的根上下文上，是**进程级单例**——
 * 与“你在哪个对话、页面开着没有、哪个会话是当前会话”全都无关。
 * 任何会话跑完、任何代理提问，都会走到这里，因此天然是全局的。
 *
 * 多任务语义（本文件的核心）：
 *   1. 未读按**会话**计数：任务 A 完成后又完成 B，角标显示 2，而不是被覆盖或重复 +1；
 *   2. 短时间内的多次完成**合并成一条通知**（3 秒窗口），避免并发任务刷屏；
 *   3. 回到应用前台后一次性清空全部未读（角标归零、集合清空）；
 *   4. 子代理（subagent）完成不打扰，只提示你能看得到的会话。
 *
 * 通知策略（用户 2026-10-16 选定）：
 *   - 只有窗口**最小化**时才弹横幅，窗口在屏幕上一律不打扰，只留任务栏角标；
 *   - 点通知可切回应用（由 show-toast.ps1 的 launch 指向 activate-app.ps1）。
 */

const here = dirname(fileURLToPath(import.meta.url));
const toastScript = join(here, 'show-toast.ps1');
/** 运行期弹窗/横幅配置：放用户目录，npm 装的包目录可能只读，升级也会整包替换。 */
const popupConfigDir = join(homedir(), '.dsh', 'DSH-Alerts');
const popupConfigFile = join(popupConfigDir, 'popup-config.json');
const badgeScript = join(here, 'set-badge.ps1');

/**
 * 本机通知的应用标识。必须是已注册的 AppUserModelID，否则系统会静默丢弃通知。
 * show-toast.ps1 会自动建开始菜单快捷方式与注册表标识条目完成注册。
 */
const TOAST_APP_ID = 'DeepSeek.Harness.Alerts.v2';

/** 代码版本号：写进启动标记与日志，用来判断“正在跑的是不是最新这份代码”。 */
const CODE_VERSION = 'v35-2026-11-19-红点只在前台清';

/**
 * 不声明任何硬依赖：只监听事件，不需要服务对象，
 * 避免“服务不在就不激活”导致整个插件静默失效（2026-10-16 踩过）。
 */
export const inject = [];

/** 排查用的运行日志：宿主 stdout 看不到，就把关键动作与错误落到临时目录里。 */
const logFile = process.env.DSH_ALERT_LOG ?? join(tmpdir(), 'dsh-alert-notify-log.txt');

/** Windows PowerShell 的绝对路径（5.1，WinRT toast 与 GDI+ 都在它下面验过）。 */
const POWERSHELL_EXE = join(
	process.env.SystemRoot ?? 'C:\\Windows',
	'System32',
	'WindowsPowerShell',
	'v1.0',
	'powershell.exe',
);

/**
 * 追加一行运行日志（带时间戳）。失败也不抛，日志只是排查辅助。
 * @param line - 日志内容。
 */
function log(line) {
	try {
		appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
	} catch (error) {}
}

/**
 * 跑一个 PowerShell 辅助脚本。
 *
 * 关键（2026-10-16 实测）：**不要用 `detached: true`**。分离进程下 PowerShell
 * 既写不出结果文件，`SetOverlayIcon` 的清除动作也不生效；改为非分离 + `windowsHide`
 * + `stdio: ignore` 后两者都正常，且同样不弹窗、不阻塞。
 * @param ctx - 插件上下文（仅用于日志）。
 * @param script - 脚本绝对路径。
 * @param args - 传给脚本的参数。
 * @param timeoutMs - 超过该时间仍未退出就强杀。
 */
function runScript(ctx, script, args, timeoutMs = 15000) {
	try {
		if (!existsSync(script)) {
			log(`脚本缺失 ${script}`);
			ctx.logger?.warn?.(`提醒增强：找不到脚本 ${script}`);
			return;
		}
		const executable = existsSync(POWERSHELL_EXE) ? POWERSHELL_EXE : 'powershell';
		log(`spawn ${basename(script)} ${args.join(' ')}`);
		const child = spawn(
			executable,
			['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
			{ stdio: 'ignore', windowsHide: true },
		);
		const guard = setTimeout(() => {
			try {
				child.kill();
			} catch (error) {}
		}, timeoutMs);
		guard.unref?.();
		child.on('error', (error) => {
			clearTimeout(guard);
			log(`spawn 失败 ${String(error)}`);
			ctx.logger?.warn?.(`提醒增强：脚本启动失败（${script}）：${String(error)}`);
		});
		child.on('exit', (code) => {
			clearTimeout(guard);
			log(`退出码 ${code}（${basename(script)}）`);
		});
	} catch (error) {
		log(`调用异常 ${String(error)}`);
		ctx.logger?.warn?.(`提醒增强：脚本调用异常（${script}）：${String(error)}`);
	}
}

/**
 * 发一条本机通知（横幅 + 提示音）。
 *
 * 策略变更（用户 2026-10-18 明确）：**不再按“窗口是否最小化”抑制**。
 * 之前曾按策略 B 只在最小化时弹，结果用户把窗口放在桌面上、人却在看别的窗口时，
 * 横幅与声音被一并抑制，只剩任务栏红点——用户反馈“只有红点，没有弹窗+声音”。
 * 现在一律发送，确保不会漏。
 *
 * @param ctx - 插件上下文（仅用于日志）。
 * @param title - 通知标题。
 * @param body - 通知正文。
 */
function notify(ctx, title, body, options = {}) {
	log(`发通知：${title} | ${body}`);
	if (options.toast === false) {
		log('横幅已在设置里关闭，跳过系统通知');
		return;
	}
	const args = ['-Title', title, '-Body', body, '-AppId', TOAST_APP_ID];
	if (options.sound === false) {
		args.push('-Sound', '');
	} else {
		// 设置里是短名，换成 Windows 的系统音事件名。
		const SOUND_MAP = {
			Reminder: 'ms-winsoundevent:Notification.Reminder',
			Default: 'ms-winsoundevent:Notification.Default',
			IM: 'ms-winsoundevent:Notification.IM',
			Mail: 'ms-winsoundevent:Notification.Mail',
			无: '',
		};
		args.push('-Sound', SOUND_MAP[String(options.soundName ?? 'Reminder')] ?? SOUND_MAP.Reminder);
	}
	runScript(ctx, toastScript, args);
}

/** 把任意文本裁到指定长度，避免通知正文过长。 */
function clip(text, limit = 120) {
	const value = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
	if (value.length <= limit) return value;
	return value.slice(0, limit - 1) + '…';
}

/**
 * 用 schema 里的 default 补齐表单值里缺的字段。
 *
 * 为什么需要：settings 服务只返回**显式设置过**的字段，没设过的不出现，
 * 面板拿到就是 undefined，数字框会显示成 0（实测红点最短保留、合并窗口两项）。
 *
 * @param value - 表单当前值。
 * @param schema - 该表单的 JSON Schema。
 * @returns 补齐后的新对象（不改原对象）。
 */
export function pickSchemaDefaults(value, schema) {
	const out = { ...(value ?? {}) };
	const props = schema?.anyOf?.[0]?.properties ?? schema?.properties ?? {};
	for (const [key, def] of Object.entries(props)) {
		if (out[key] === undefined && def && def.default !== undefined) out[key] = def.default;
	}
	return out;
}

/** 从会话工作目录里取一个短名字，用于说明“哪个会话跑完了”。 */
function shortName(cwd) {
	if (typeof cwd !== 'string' || cwd === '') return '';
	const parts = cwd.split(/[\\/]/).filter((part) => part !== '');
	return parts.length === 0 ? '' : parts[parts.length - 1];
}

/**
 * 按会话 ID 向宿主服务要“真实目录”与“会话标题”。
 *
 * 为什么需要（2026-10-25 实测）：`api-session/added` 的 summary 在本机版本里不带 cwd，
 * 于是日志里工作区一律显示“未知”，横幅只能落到兜底文案。宿主另外提供了三个服务：
 * `ctx.sessions.get(id)` 拿 Session，`ctx.workingDirectory.get(session)` 拿生效目录，
 * `ctx.sessionTitle.get(session)` 拿标题。三者都用可选链 + try/catch 访问，
 * 服务缺失时退化为空值，不会影响插件激活（本插件不声明硬依赖）。
 *
 * @param ctx - 插件上下文。
 * @param sessionId - 会话 ID。
 * @returns `{ path, title }`，取不到的字段为空字符串。
 */
function sessionInfo(ctx, sessionId) {
	const out = { path: '', title: '' };
	if (typeof sessionId !== 'string' || sessionId === '') return out;
	try {
		const session = ctx?.sessions?.get?.(sessionId);
		if (session) {
			try {
				const dir = ctx?.workingDirectory?.get?.(session);
				if (typeof dir === 'string') out.path = dir;
			} catch (error) {}
			try {
				const snap = ctx?.sessionTitle?.get?.(session);
				const title = snap?.title ?? snap?.text ?? snap?.value ?? '';
				if (typeof title === 'string') out.title = title;
			} catch (error) {}
		}
	} catch (error) {}
	// 服务取不到时，退回磁盘缓存：投影缓存里同时有 cwd 与标题，最准。
	if (out.path === '' || out.title === '') {
		const cached = projectionOfSession(sessionId);
		if (out.path === '' && cached.path !== '') out.path = cached.path;
		if (out.title === '' && cached.title !== '') out.title = cached.title;
	}
	return out;
}

/** 会话投影缓存目录：`$DSH_HOME/storages/session_projcache/sessions`。 */
const PROJCACHE_ROOT = join(
	process.env.DSH_HOME ?? join(homedir(), '.dsh'),
	'storages',
	'session_projcache',
	'sessions',
);
/** 投影缓存按会话缓存：{ path, title, at }，避免每次通知都读盘。 */
const projectionCache = new Map();

/**
 * 从会话投影缓存里取 cwd 与标题（磁盘兜底，实测两个字段都在）。
 *
 * 文件：`<projcache>/<sessionId>.json`；`record.identity.cwd` 是工作区绝对路径，
 * `record.rows.title.val` 是会话标题。读取失败一律返回空值。
 *
 * @param sessionId - 会话 ID（带 `session-` 前缀）。
 * @returns `{ path, title }`。
 */
function projectionOfSession(sessionId) {
	const empty = { path: '', title: '' };
	try {
		if (typeof sessionId !== 'string' || sessionId === '') return empty;
		const hit = projectionCache.get(sessionId);
		const now = Date.now();
		if (hit && now - hit.at < 30000) return { path: hit.path, title: hit.title };
		const file = join(PROJCACHE_ROOT, `${sessionId}.json`);
		if (!existsSync(file)) return empty;
		const json = JSON.parse(readFileSync(file, 'utf8'));
		const cwd = json?.record?.identity?.cwd;
		const title = json?.record?.rows?.title?.val;
		const out = {
			path: typeof cwd === 'string' ? cwd : '',
			title: typeof title === 'string' ? title : '',
		};
		projectionCache.set(sessionId, { ...out, at: now });
		return out;
	} catch (error) {
		return empty;
	}
}

/** 会话目录根：`$DSH_HOME/sessions`（默认 `~/.dsh/sessions`）。 */
const SESSIONS_ROOT = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions');
/** 目录名缓存：48 个工作区目录逐个 existsSync 也不算慢，但没必要每次通知都扫。 */
let sessionDirCache = { at: 0, names: [] };

/**
 * 把 DSH 的工作区目录名反解回路径。
 *
 * 编码规则（2026-10-25 实测）：`--` + 路径（`\`、`:` 统一成 `-`，非 ASCII 用 `~XXXX`
 * 十六进制码位） + `--`。例如
 * `--C-Users-you-Documents-deepseek-harness-default-workspace--`
 * 对应 `C:\Users\you\Documents\deepseek-harness\default-workspace`。
 *
 * @param name - 目录名。
 * @returns 由路径分段组成的数组。
 */
function decodeSessionDirName(name) {
	const inner = String(name).replace(/^--/, '').replace(/--$/, '');
	return inner
		.split('-')
		.filter((part) => part !== '')
		.map((part) => part.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))));
}

/**
 * 由会话 ID 找到它所在的工作区目录（磁盘兜底，不依赖宿主服务）。
 *
 * 会话文件命名为 `<uuid>`（去掉 `session-` 前缀），落在 `<sessions>/<编码目录>/` 下。
 *
 * @param sessionId - 会话 ID，形如 `session-<uuid>`。
 * @returns 工作区路径；找不到返回空字符串。
 */
function workspaceDirOfSession(sessionId) {
	try {
		const id = String(sessionId).replace(/^session-/, '');
		if (id === '') return '';
		const now = Date.now();
		if (now - sessionDirCache.at > 60000) {
			const names = readdirSync(SESSIONS_ROOT, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name);
			sessionDirCache = { at: now, names };
		}
		for (const name of sessionDirCache.names) {
			// 文件名可能是 `<uuid>`，也可能带 `session-` 前缀，两种都试。
			if (!existsSync(join(SESSIONS_ROOT, name, id)) && !existsSync(join(SESSIONS_ROOT, name, String(sessionId)))) continue;
			const segments = decodeSessionDirName(name);
			if (segments.length === 0) continue;
			// 还原成 Windows 绝对路径：首段是盘符。
			const head = segments[0];
			const rest = segments.slice(1);
			return head.length === 1 ? `${head}:\\${rest.join('\\')}` : segments.join('\\');
		}
	} catch (error) {}
	return '';
}

/**
 * 汇总一次提问的文字。
 * 同时接受工具入参与提问事件两种形状（两者都是 `{ questions: [...] }`）。
 * @param source - 工具入参或提问事件。
 * @returns 用于通知正文的文本。
 */
function describeQuestion(source) {
	const questions = Array.isArray(source?.questions) ? source.questions : [];
	if (questions.length === 0) return '代理正在等你回答问题，请回到 DeepSeek Harness。';
	const first = questions[0] ?? {};
	const head = typeof first.header === 'string' && first.header !== '' ? first.header + '：' : '';
	const text = typeof first.question === 'string' ? first.question : '';
	const more = questions.length > 1 ? `（共 ${questions.length} 个问题）` : '';
	return clip(head + text + more);
}

/**
 * 汇总“哪些任务完成了”的正文。
 *
 * 用户 2026-10-25：横幅要明确写出是**哪个工作区**的任务完成了。
 * 现实约束：`api-session/added` 的 summary 在部分版本里不带 cwd，所以标签可能为空；
 * 此时退回用会话标题点名，绝不再落到“有任务已完成”这种没信息量的兜底句。
 *
 * @param entries - `[{ where, title }]`，where 是工作区名（可为空），title 是会话标题。
 * @returns 通知正文。
 */
function describeCompletion(entries) {
	const list = Array.isArray(entries)
		? entries.filter((entry) => entry && (entry.where !== '' || entry.title !== ''))
		: [];
	if (list.length === 0) return '有任务已完成，请回到 DeepSeek Harness 查看。';
	const one = (entry) => {
		const title = entry.title ? `（会话「${clip(entry.title, 26)}」）` : '';
		if (entry.where) return `工作区 ${entry.where} 的任务已完成${title}。`;
		return `会话「${clip(entry.title, 26)}」的任务已完成。`;
	};
	if (list.length === 1) return one(list[0]);
	const wheres = [...new Set(list.map((entry) => entry.where).filter((name) => name !== ''))];
	if (wheres.length >= 2) {
		const shown = wheres.length <= 4 ? wheres.join('、') : `${wheres.slice(0, 3).join('、')} 等`;
		return `${list.length} 个任务已完成，涉及 ${wheres.length} 个工作区：${shown}。`;
	}
	if (wheres.length === 1) return `${list.length} 个任务已完成（工作区 ${wheres[0]}）。`;
	return `${list.length} 个任务已完成。`;
}

// 供离线自测使用（宿主运行时用不到这些导出）。
export const __test = { notify, clip, shortName, describeQuestion, describeCompletion, sessionInfo, projectionOfSession, decodeSessionDirName, workspaceDirOfSession, pickSchemaDefaults, runScript };

/**
 * 设置面板：用户在“设置 → 插件 → 提问与完成提醒”里直接改。
 *
 * 带 .volatile() 的字段才会被 DSH 渲染成可编辑表单项，并且是以**活引用**的形式交给
 * apply——所以下面读值时统一走 `读设置()`，每次用到才取一次，改完设置立刻生效，
 * 不需要重启应用、也不需要重载插件。
 */
export const Config = z.object({
	enabled: z.boolean().default(true).description('总开关：关掉后本插件不再提醒').volatile(),
	notifyOnComplete: z.boolean().default(true).description('一轮回答结束时提醒').volatile(),
	notifyOnQuestion: z.boolean().default(true).description('代理向你提问时提醒').volatile(),
	toast: z.boolean().default(true).description('系统通知横幅').volatile(),
	sound: z.boolean().default(true).description('提示音').volatile(),
	badge: z.boolean().default(true).description('任务栏红点（未读角标）').volatile(),
	badgeMinSeconds: z.number().default(2).min(0).max(120).description('红点最短保留秒数（回前台后多久消失）').volatile(),
	coalesceSeconds: z.number().default(3).min(0).max(30).description('多次完成合并成一条通知的窗口秒数').volatile(),
	badgeMaxMinutes: z.number().default(720).min(5).max(1440).description('一直不回应用时，红点最多留多久（分钟）').volatile(),
	pollSeconds: z.number().default(2).min(1).max(10).description('检查是否回到前台的间隔（秒）').volatile(),
	notifyOnWorkflowEnd: z.boolean().default(true).description('工作流整体跑完也提醒').volatile(),
	soundName: z
		.union(['Reminder', 'Default', 'IM', 'Mail', '无'])
		.default('Reminder')
		.description('提示音（Windows 系统音）')
		.volatile(),
});

export function apply(ctx, config = {}) {
	log(`=== apply 开始，代码版本 ${CODE_VERSION} ===`);

	/** 取一个配置项：volatile 字段是活引用（有 get()），普通字段就是值。 */
	const cfgValue = (ref, fallback) => {
		try {
			if (ref && typeof ref.get === 'function') {
				const value = ref.get();
				return value === undefined ? fallback : value;
			}
			return ref === undefined ? fallback : ref;
		} catch (error) {
			return fallback;
		}
	};

	/** 当前生效的设置（每次调用都重读，改完设置立即生效）。 */
	const readSettings = () => {
		const num = (ref, fallback, min, max) => {
			const value = Number(cfgValue(ref, fallback));
			if (!Number.isFinite(value)) return fallback;
			return Math.min(max, Math.max(min, value));
		};
		return {
			enabled: cfgValue(config.enabled, true) !== false,
			notifyOnComplete: cfgValue(config.notifyOnComplete, true) !== false,
			notifyOnQuestion: cfgValue(config.notifyOnQuestion, true) !== false,
			toast: cfgValue(config.toast, true) !== false,
			sound: cfgValue(config.sound, true) !== false,
			badge: cfgValue(config.badge, true) !== false,
			badgeMinMs: Math.round(num(config.badgeMinSeconds, 2, 0, 120) * 1000),
			coalesceMs: Math.round(num(config.coalesceSeconds, 3, 0, 30) * 1000),
			badgeMaxMs: Math.round(num(config.badgeMaxMinutes, 720, 5, 1440) * 60000),
			pollMs: Math.round(num(config.pollSeconds, 2, 1, 10) * 1000),
			notifyOnWorkflowEnd: cfgValue(config.notifyOnWorkflowEnd, true) !== false,
			soundName: String(cfgValue(config.soundName, 'Reminder') ?? 'Reminder'),
		};
	};

	/**
	 * 把“横幅/提示音/弹窗”同步给 PowerShell 脚本。
	 * show-toast.ps1 每次通知都重读 popup-config.json，所以这里写完立即生效。
	 */
	const syncPopupConfig = () => {
		try {
			const settings = readSettings();
			const cfgFile = popupConfigFile;
			mkdirSync(popupConfigDir, { recursive: true });
			const base = existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : {};
			const next = { ...base, toast: settings.toast, sound: settings.sound };
			writeFileSync(cfgFile, JSON.stringify(next, null, 2) + '\n', 'utf8');
		} catch (error) {
			ctx.logger?.warn?.(`提醒增强：同步 popup-config.json 失败：${String(error)}`);
		}
	};
	syncPopupConfig();
	log(`设置：${JSON.stringify(readSettings())}`);

	// 启动标记：插件真的执行到这里时留一个带时间戳的文件（排查“插件有没有跑起来”）。
	const markerFile = process.env.DSH_ALERT_MARKER ?? join(tmpdir(), 'dsh-alert-notify-host-loaded.txt');
	try {
		writeFileSync(markerFile, `${new Date().toISOString()}\n${CODE_VERSION}\n${here}\n`, 'utf8');
	} catch (error) {
		ctx.logger?.warn?.(`提醒增强：写启动标记失败：${String(error)}`);
	}

	// 会话目录与运行状态：所有会话共用一份，与“当前是哪个对话”无关。
	const sessions = new Map();
	// 同一提问只通知一次。
	const seenQuestions = new Set();

	// —— 未读集合（多任务的关键）——
	// 一个会话一条未读；总角标数 = 未读条数。这样任务 A、B 先后完成时显示 2，
	// 而不是被覆盖成 1 或被重复累加。
	const unread = new Map();

	// —— 完成通知的合并窗口 ——
	// 短时间内的多次完成先攒着，窗口到点后用一条通知汇总，避免并发任务刷屏。
	const pendingCompletions = new Map();
	let flushTimer = null;
	// 合并窗口与最短保留都从设置里读（见 readSettings）。

	// 托盘图标已停用（用户 2026-10-18：改用系统通知，不再自建入口）。
	// 若日后想恢复，把 reminder-tray.ps1 重新设为开机自启即可。

	// —— 任务栏角标 ——
	//
	// 关键教训（2026-10-18，日志实证）：角标的“设”与“清”是两次独立进程调用，
	// 每次启动 PowerShell 约 1 秒。实测出现过“清除先返回、挂角标的进程后落地”，
	// 于是清完又被画回去；而宿主此时已认为未读为 0，探测停止，再没人清——
	// 表现就是“红点不会消失”。修法三条：
	//   1. 所有角标操作**串行**执行，同一时刻只有一个进程在动任务栏；
	//   2. 命令**执行时**才读取当前未读数，迟到的命令不会带着旧数字落地；
	//   3. 兜底巡检：未读为 0 却最近挂过角标时，每 10 秒补一次清除。
	let badgeShownAt = 0;
	let badgeTimer = null;
	let probeRunning = false;
	// 上一次真正探测前台的时间（配合 1 秒心跳按设置间隔节流）。
	let lastProbeAt = 0;
	let badgeBusy = false;
	let badgeDirty = false;
	let lastBadgeSetAt = 0;
	let watchdogAttempts = 0;

	// 兜底时长与探测间隔都从设置读（见 readSettings）。

	// UNREAD_TTL_MS 已取消：过期时长改由设置 badgeMaxMinutes 决定。

	const stopBadgeWatch = () => {
		if (badgeTimer !== null) {
			clearInterval(badgeTimer);
			badgeTimer = null;
		}
		probeRunning = false;
	};

	/**
	 * 等一个脚本跑完（用于串行化）。
	 * @returns 退出码；启动失败或超时返回 -1。
	 */
	const spawnWait = (script, args, timeoutMs = 15000) =>
		new Promise((resolve) => {
			try {
				if (!existsSync(script)) {
					log(`脚本缺失 ${script}`);
					resolve(-1);
					return;
				}
				const executable = existsSync(POWERSHELL_EXE) ? POWERSHELL_EXE : 'powershell';
				log(`spawn(等待) ${basename(script)} ${args.join(' ')}`);
				const child = spawn(
					executable,
					['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
					{ stdio: 'ignore', windowsHide: true },
				);
				const timer = setTimeout(() => {
					try {
						child.kill();
					} catch (error) {}
					resolve(-1);
				}, timeoutMs);
				timer.unref?.();
				child.on('error', (error) => {
					clearTimeout(timer);
					log(`spawn 失败 ${String(error)}`);
					resolve(-1);
				});
				child.on('exit', (code) => {
					clearTimeout(timer);
					log(`退出码 ${code}（${basename(script)}）`);
					resolve(code ?? -1);
				});
			} catch (error) {
				log(`调用异常 ${String(error)}`);
				resolve(-1);
			}
		});

	/** 按**当前**未读数应用一次角标状态（设为 N 或清除）。 */
	const applyBadgeState = async () => {
		// 设置里关掉红点时，无论未读多少都按 0 处理，并顺手清掉残留角标。
		const count = readSettings().badge ? unread.size : 0;
		if (count > 0) {
			lastBadgeSetAt = Date.now();
			watchdogAttempts = 0;
		}
		await spawnWait(badgeScript, count > 0 ? ['-Count', String(count)] : ['-Clear']);
	};

	/** 串行调度一次角标同步；期间若有新变化，跑完后再补一轮。 */
	const scheduleBadge = () => {
		if (badgeBusy) {
			badgeDirty = true;
			return;
		}
		badgeBusy = true;
		void (async () => {
			try {
				do {
					badgeDirty = false;
					await applyBadgeState();
				} while (badgeDirty);
			} finally {
				badgeBusy = false;
			}
		})();
	};

	/** 未读变化后调用：清理过期项、必要时启动探测、同步角标。 */
	const syncBadge = () => {
		const now = Date.now();
		for (const [id, entry] of unread) {
			// 过期时长跟着“红点最长保留”设置走：原来写死 6 小时，
			// 与设置里默认 24 小时不一致，会出现“设置还没到、未读先过期”。
			if (now - entry.at > readSettings().badgeMaxMs) unread.delete(id);
		}
		if (unread.size > 0) {
			badgeShownAt = Date.now();
			if (badgeTimer === null) {
				// 用 1 秒的心跳，按设置里的间隔决定要不要真探测——
				// 这样改了“前台检查间隔”立刻生效，不用等重建定时器。
				badgeTimer = setInterval(() => {
					const interval = readSettings().pollMs;
					if (Date.now() - lastProbeAt < interval) return;
					lastProbeAt = Date.now();
					probeForeground();
				}, 1000);
			}
		} else {
			stopBadgeWatch();
		}
		scheduleBadge();
	};

	const clearBadge = (reason) => {
		const had = unread.size;
		unread.clear();
		stopBadgeWatch();
		scheduleBadge();
		log(`清除角标（${reason}），原未读 ${had} 条`);
	};

	/**
	 * 探测应用是否回到前台；回到前台就一次性清空全部未读。
	 * 探测也走同一个串行通道，避免与挂/清动作抢任务栏。
	 */
	const probeForeground = () => {
		if (probeRunning) return;
		if (Date.now() - badgeShownAt < readSettings().badgeMinMs) return;
		if (Date.now() - badgeShownAt > readSettings().badgeMaxMs) {
			clearBadge('超时兜底');
			return;
		}
		const file = join(tmpdir(), `dsh-badge-probe-${process.pid}.txt`);
		probeRunning = true;
		void (async () => {
			try {
				rmSync(file, { force: true });
			} catch (error) {}
			await spawnWait(badgeScript, ['-Check', '-OutFile', file], 8000);
			let state = '';
			try {
				state = readFileSync(file, 'utf8').trim();
			} catch (error) {
				state = '';
			}
			probeRunning = false;
			if (state === 'foreground') clearBadge('应用回到前台');
		})();
	};

	// 兜底巡检：未读为 0、但最近 5 分钟内挂过角标时，每 10 秒补一次清除。
	// 防的是“迟到的设命令把刚清掉的角标画回去”这类时序问题。
	const badgeWatchdog = setInterval(() => {
		if (unread.size !== 0) return;
		if (lastBadgeSetAt === 0) return;
		if (Date.now() - lastBadgeSetAt > 5 * 60 * 1000) {
			lastBadgeSetAt = 0;
			watchdogAttempts = 0;
			return;
		}
		if (watchdogAttempts >= 3) {
			// 补了三次仍未清掉：放弃这一轮，等下次真正挂角标再重新计时。
			lastBadgeSetAt = 0;
			watchdogAttempts = 0;
			return;
		}
		watchdogAttempts += 1;
		log(`兜底巡检：未读为 0，补第 ${watchdogAttempts} 次清除`);
		scheduleBadge();
	}, 10000);
	ctx.effect(() => () => clearInterval(badgeWatchdog), '提醒增强：角标兜底巡检');

	// 启动时先清一次：应用异常退出可能留下没人清的角标。
	const bootBadgeTimer = setTimeout(() => {
		if (unread.size === 0) {
			log('启动清理：清掉可能残留的角标');
			scheduleBadge();
		}
	}, 3000);
	ctx.effect(() => () => clearTimeout(bootBadgeTimer), '提醒增强：启动清理角标');

	/**
	 * 记一条未读（按会话去重）。
	 * @param sessionId - 来源会话；未知时用来源名兜底。
	 * @param label - 展示用名称（会话目录名）。
	 */
	const markUnread = (sessionId, label) => {
		if (!readSettings().enabled) return;
		const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : `label:${label || 'unknown'}`;
		const existed = unread.has(key);
		unread.set(key, { at: Date.now(), label: label || '' });
		log(`未读 ${existed ? '更新' : '新增'}：${key}（${label || '未知'}），当前 ${unread.size} 条`);
		syncBadge();
	};

	/** 把一个完成事件放进合并窗口，窗口到点统一发通知。 */
	const queueCompletion = (sessionId, where, title = '') => {
		// 总开关或“完成时提醒”任一关掉，都完全不提醒（也不记未读，红点不会亮）。
		const gate = readSettings();
		if (!gate.enabled || !gate.notifyOnComplete) {
			log(gate.enabled ? '完成提醒已在设置里关闭，跳过' : '总开关关闭，跳过完成提醒');
			return;
		}
		const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : `where:${where || title || 'unknown'}`;
		if (!pendingCompletions.has(key)) {
			pendingCompletions.set(key, { where: where || '', title: title || '' });
		}
		markUnread(sessionId, where || title || '');
		if (flushTimer === null) {
			flushTimer = setTimeout(() => {
				flushTimer = null;
				const entries = [...pendingCompletions.values()];
				pendingCompletions.clear();
				const body = describeCompletion(entries);
				log(`合并窗口到点：${entries.length} 个完成，来源 ${JSON.stringify(entries)}`);
				const doneSettings = readSettings();
				if (doneSettings.enabled && doneSettings.notifyOnComplete) {
					syncPopupConfig();
					notify(ctx, entries.length > 1 ? 'DSH：多个任务已完成' : 'DSH：本轮完成', body, {
						toast: doneSettings.toast,
						sound: doneSettings.sound,
						soundName: doneSettings.soundName,
					});
				}
			}, readSettings().coalesceMs);
			flushTimer.unref?.();
		}
	};

	ctx.effect(
		() => () => {
			stopBadgeWatch();
			if (flushTimer !== null) clearTimeout(flushTimer);
		},
		'提醒增强：角标与合并窗口计时器',
	);

	// —— 本地“打开文件”路由 ——
	// 交付卡片由客户端渲染，但浏览器不能直接打开本地文件（file:// 被同源策略拦），
	// 所以在宿主注册一个只允许回环访问的精确路由，由它用资源管理器打开目标。
	// 三道闸：仅回环地址、仅绝对路径、仅真实存在的路径。
	// 注册要靠 webServer 服务；服务的构造有先后，apply 早跑时它可能还没就绪
	// （实测 v33 就撞上：日志打出“webServer 不可用”，/dsh-alert-settings 整条 404）。
	// 所以先试一次，没就绪就每秒重试，最多等 60 秒。
	const installRoutes = (server) => {
			const disposeRoute = server.register({
				kind: 'exact',
				path: '/dsh-alert-open',
				handler: (req, res) => {
					try {
						const address = req?.socket?.remoteAddress ?? '';
						if (!/^(127\.|::1$|::ffff:127\.)/.test(address)) {
							res.statusCode = 403;
							res.end('forbidden');
							return;
						}
						const url = new URL(req.url ?? '', 'http://127.0.0.1');
						const target = url.searchParams.get('path') ?? '';
						if (!/^[A-Za-z]:[\\/]/.test(target) && !target.startsWith('\\\\')) {
							res.statusCode = 400;
							res.end('not-an-absolute-path');
							return;
						}
						if (!existsSync(target)) {
							res.statusCode = 404;
							res.end('missing');
							return;
						}
						log(`打开文件：${target}`);
						spawn('explorer.exe', [target], { stdio: 'ignore', windowsHide: true });
						res.statusCode = 200;
						res.setHeader('content-type', 'text/plain; charset=utf-8');
						res.end('opened');
					} catch (error) {
						try {
							res.statusCode = 500;
							res.end('error');
						} catch (ignored) {}
					}
				},
			});
			ctx.effect(
				() => () => {
					try {
						disposeRoute();
					} catch (error) {}
				},
				'提醒增强：打开文件路由',
			);
			// —— 页面主动清角标 ——
			// 用户 2026-10-29：回到应用后红点还要等 5 秒最短保留 + 最多 2 秒探测才消失，
			// 这 7 秒窗口里他看得到红点，以为“不消失”。页面本身最清楚窗口何时获得焦点，
			// 所以加一条精确路由，页面获得焦点时直接调它，命中即清、不用等探测。
			// 2026-11-19 用户报 bug：没进界面，红点也会消失。
			// 日志里“页面获得焦点”触发了 2253 次清除，其中大量原未读为 0；
			// 有未读时也会被页面误报的焦点事件清掉（Electron 窗口在后台时
			// hasFocus 不一定可靠）。因此页面请求只当“建议”，最终由宿主用
			// GetForegroundWindow 的 pid 判定——只有 DSH 真是前台窗口才清。
			let lastClearProbeAt = 0;
			const clearIfReallyForeground = async () => {
				if (unread.size === 0) return 'nothing-unread';
				if (Date.now() - lastClearProbeAt < 1500) return 'throttled';
				lastClearProbeAt = Date.now();
				const probeFile = join(tmpdir(), `dsh-badge-clearprobe-${process.pid}.txt`);
				try {
					rmSync(probeFile, { force: true });
				} catch (error) {}
				await spawnWait(badgeScript, ['-Check', '-OutFile', probeFile], 8000);
				let state = '';
				try {
					state = readFileSync(probeFile, 'utf8').trim();
				} catch (error) {
					state = '';
				}
				if (state !== 'foreground') {
					log(`页面请求清角标，但宿主判定不在前台（state=${state || '未知'}），保留红点`);
					return 'kept';
				}
				clearBadge('页面获得焦点·宿主确认为前台');
				return 'cleared';
			};
			const disposeClearRoute = server.register({
				kind: 'exact',
				path: '/dsh-alert-clear',
				handler: async (req, res) => {
					try {
						const address = req?.socket?.remoteAddress ?? '';
						if (!/^(127\.|::1$|::ffff:127\.)/.test(address)) {
							res.statusCode = 403;
							res.end('forbidden');
							return;
						}
						const outcome = await clearIfReallyForeground();
						res.statusCode = 200;
						res.setHeader('content-type', 'text/plain; charset=utf-8');
						res.end(outcome);
					} catch (error) {
						try {
							res.statusCode = 500;
							res.end('error');
						} catch (ignored) {}
					}
				},
			});
			ctx.effect(
				() => () => {
					try {
						disposeClearRoute();
					} catch (error) {}
				},
				'提醒增强：清角标路由',
			);
			log('已注册 /dsh-alert-open 与 /dsh-alert-clear');

			// —— 提醒设置读写 ——
			// 侧栏“提醒设置”面板通过它读写本插件的 8 个设置项。
			// 值走宿主 settings 服务的 update()，与设置页写的是同一份，改完即时生效。
			const findSettingsNs = () => {
				try {
					const service = typeof ctx.get === 'function' ? ctx.get('settings') : undefined;
					if (!service || typeof service.describe !== 'function') return { service: undefined, ns: '' };
					const forms = service.describe() ?? [];
					for (const form of forms) {
						const ns = String(form?.ns ?? '');
						if (ns.includes('alert-notify')) return { service, ns };
					}
					return { service, ns: '' };
				} catch (error) {
					return { service: undefined, ns: '' };
				}
			};
			const readJsonBody = (req) =>
				new Promise((resolve) => {
					let raw = '';
					req.on('data', (chunk) => {
						raw += chunk;
						if (raw.length > 10000) raw = raw.slice(0, 10000);
					});
					req.on('end', () => resolve(raw));
					req.on('error', () => resolve(''));
				});
			const sendJson = (res, status, payload) => {
				try {
					res.statusCode = status;
					res.setHeader('content-type', 'application/json; charset=utf-8');
					res.end(JSON.stringify(payload));
				} catch (error) {}
			};
			// 设置表单里没写过的字段不会出现在 value 里，用 schema 的默认值补齐，
			// 否则面板上数字会显示成 0（实测 badgeMinSeconds/coalesceSeconds 就是这种情况）。
			const withDefaults = (form) => pickSchemaDefaults(form?.value, form?.schema);
			const SETTINGS_ALLOWED = new Set([
				'enabled',
				'badgeMaxMinutes',
				'pollSeconds',
				'notifyOnWorkflowEnd',
				'soundName',
				'notifyOnComplete',
				'notifyOnQuestion',
				'toast',
				'sound',
				'badge',
				'badgeMinSeconds',
				'coalesceSeconds',
			]);
			const readCurrentForm = (service, ns) => {
				try {
					const forms = service.describe() ?? [];
					return forms.find((item) => String(item?.ns ?? '') === ns) ?? null;
				} catch (error) {
					return null;
				}
			};
			const disposeSettingsRoute = server.register({
				kind: 'exact',
				path: '/dsh-alert-settings',
				handler: async (req, res) => {
					try {
						const address = req?.socket?.remoteAddress ?? '';
						if (!/^(127\.|::1$|::ffff:127\.)/.test(address)) {
							sendJson(res, 403, { error: 'forbidden' });
							return;
						}
						const { service, ns } = findSettingsNs();
						if (!service || ns === '') {
							sendJson(res, 409, { error: 'settings-unavailable' });
							return;
						}
						if ((req.method ?? 'GET').toUpperCase() === 'GET') {
							// 这个路由只接受 GET（POST 会被上层挡成 405，实测），
							// 所以写入也走 GET 查询参数：?set=<字段>&value=<JSON 值>。
							const url = new URL(req.url ?? '', 'http://127.0.0.1');
							const patchRaw = url.searchParams.get('patch') ?? '';
							if (patchRaw !== '') {
								let patch = {};
								try {
									patch = JSON.parse(patchRaw);
								} catch (error) {
									sendJson(res, 400, { error: 'bad-patch' });
									return;
								}
								if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
									sendJson(res, 400, { error: 'bad-patch' });
									return;
								}
								const clean = {};
								for (const [key, value] of Object.entries(patch)) {
									if (SETTINGS_ALLOWED.has(key)) clean[key] = value;
								}
								if (Object.keys(clean).length === 0) {
									sendJson(res, 400, { error: 'no-allowed-field' });
									return;
								}
								await service.update(ns, clean);
								const after = readCurrentForm(service, ns);
								sendJson(res, 200, { ok: true, ns, value: withDefaults(after), saved: Object.keys(clean) });
								return;
							}
							const field = url.searchParams.get('set') ?? '';
							if (field !== '') {
								if (!SETTINGS_ALLOWED.has(field)) {
									sendJson(res, 400, { error: 'unknown-field' });
									return;
								}
								let value;
								try {
									value = JSON.parse(url.searchParams.get('value') ?? 'null');
								} catch (error) {
									sendJson(res, 400, { error: 'bad-value' });
									return;
								}
								await service.update(ns, { [field]: value });
								const next = readCurrentForm(service, ns);
								sendJson(res, 200, { ok: true, ns, value: withDefaults(next) });
								return;
							}
							const form = readCurrentForm(service, ns);
							sendJson(res, 200, { ns, value: withDefaults(form), schema: form?.schema ?? null });
							return;
						}
						const raw = await readJsonBody(req);
						let patch = {};
						try {
							patch = JSON.parse(raw || '{}');
						} catch (error) {
							sendJson(res, 400, { error: 'bad-json' });
							return;
						}
						if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
							sendJson(res, 400, { error: 'bad-patch' });
							return;
						}
						await service.update(ns, patch);
						const form = readCurrentForm(service, ns);
						sendJson(res, 200, { ok: true, ns, value: withDefaults(form) });
					} catch (error) {
						sendJson(res, 500, { error: String(error && error.message ? error.message : error) });
					}
				},
			});
			ctx.effect(
				() => () => {
					try {
						disposeSettingsRoute();
					} catch (error) {}
				},
				'提醒增强：设置路由',
			);
			log('已注册 /dsh-alert-settings');
	};

	let routesInstalled = false;
	const tryInstallRoutes = () => {
		if (routesInstalled) return true;
		const server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
		if (!server || typeof server.register !== 'function') return false;
		try {
			installRoutes(server);
			routesInstalled = true;
			return true;
		} catch (error) {
			log(`注册本地路由失败：${String(error)}`);
			return false;
		}
	};
	if (!tryInstallRoutes()) {
		log('webServer 还没就绪，每秒重试注册本地路由');
		let attempts = 0;
		const retry = setInterval(() => {
			attempts += 1;
			if (tryInstallRoutes() || attempts >= 60) {
				clearInterval(retry);
				if (!routesInstalled) log('等待 webServer 超时，本地路由未注册');
			}
		}, 1000);
		retry.unref?.();
	}

	// 心跳：每 30 秒记一行，证明“这份代码在跑”并暴露未读状态。
	const heartbeat = setInterval(() => {
		log(
			`心跳：未读 ${unread.size} 条，待合并 ${pendingCompletions.size} 个，探测中 ${probeRunning}，会话 ${sessions.size} 个`,
		);
	}, 30000);
	ctx.effect(() => () => clearInterval(heartbeat), '提醒增强：心跳日志');

	// 启动自检：插件一激活就发一条本机通知，同时证明“宿主接线”与“通知通道”都通。
	// 延迟 20 秒：太早发送时应用刚启动、正在抢焦点，系统容易把横幅吞掉。
	const startupTimer = setTimeout(() => {
		notify(ctx, 'DSH 提醒增强已就绪', '以后任何对话的提问与完成都会在这里提醒。');
	}, 20000);
	ctx.effect(() => () => clearTimeout(startupTimer), '提醒增强：启动自检计时器');

	// 全局：任何会话的可见性/状态变化都进同一份缓存（与当前对话无关）。
	ctx.on('api-session/added', (summary) => {
		try {
			if (summary === null || typeof summary !== 'object') return;
			if (typeof summary.sessionId !== 'string') return;
			if (summary.origin === 'subagent') return;
			// 标题字段在不同 DSH 版本里可能叫 title / sessionTitle / name，取到哪个用哪个。
			const rawTitle = summary.title ?? summary.sessionTitle ?? summary.name ?? '';
			sessions.set(summary.sessionId, {
				cwd: typeof summary.cwd === 'string' ? summary.cwd : '',
				title: typeof rawTitle === 'string' ? rawTitle : '',
				running: summary.running === true,
			});
		} catch (error) {
			ctx.logger?.warn?.(`提醒增强：会话目录更新失败：${String(error)}`);
		}
	});

	ctx.on('api-session/removed', (sessionId) => {
		if (typeof sessionId === 'string') {
			sessions.delete(sessionId);
			// 别把已经消失的会话永远算作未读。
			if (unread.delete(sessionId)) syncBadge();
		}
	});

	// 提问：同时挂两个工具关口（pre-execute 与 execute）。
	// `user-questions/request` 在 Web 组装下不派发、`tools/execute` 也曾整条不到达，
	// 双关口 + 日志是实测下来唯一稳定的抓法（2026-10-16）。
	const onToolGate = (exec, next, gate) => {
		try {
			const name = exec?.name ?? exec?.definition?.name ?? exec?.toolName;
			if (name === 'ask_user_question') {
				const callId = exec?.callId ?? exec?.call?.id ?? '';
				const key = typeof callId === 'string' ? callId : '';
				if (key === '' || !seenQuestions.has(key)) {
					if (key !== '') {
						seenQuestions.add(key);
						if (seenQuestions.size > 200) seenQuestions.clear();
					}
					log(`检测到提问（${gate}）：发本机通知并记未读`);
					// 提问也在正文里点名工作区，便于一眼看出是哪个对话在等你（2026-10-25）。
					const askSession = typeof exec?.sessionId === 'string' ? exec.sessionId : '';
					const askRecord = askSession !== '' ? sessions.get(askSession) : undefined;
					const askWhere = askRecord ? shortName(askRecord.cwd) : '';
					const question = describeQuestion(exec?.arguments);
					const askSettings = readSettings();
					if (askSettings.enabled && askSettings.notifyOnQuestion) {
						syncPopupConfig();
						notify(ctx, 'DSH：需要你回答', askWhere !== '' ? `${askWhere}：${question}` : question, {
							toast: askSettings.toast,
							sound: askSettings.sound,
							soundName: askSettings.soundName,
						});
						markUnread(key === '' ? '' : `question:${key}`, '提问');
					}
				}
			} else {
				log(`工具关口 ${gate}：${String(name)}`);
			}
		} catch (error) {
			ctx.logger?.warn?.(`提醒增强：提问提醒失败（${gate}）：${String(error)}`);
		}
		return next();
	};

	ctx.on('tools/pre-execute', (exec, next) => onToolGate(exec, next, 'pre'));
	ctx.on('tools/execute', (exec, next) => onToolGate(exec, next, 'exec'));

	// 完成：任何会话停止运行都算一次完成。
	// 不要求“先看到它在跑”——会话往往在插件激活前就在运行；重复派发的已停止会去重。
	ctx.on('api-session/status', (sessionId, running) => {
		try {
			if (typeof sessionId !== 'string') return;
			const previous = sessions.get(sessionId);
			const previousRunning = previous === undefined ? null : previous.running;
			const record = previous ?? { cwd: '', running: null };
			record.running = running === true;
			// 停下来的这一刻向宿主补问真实目录与标题：summary 没带 cwd 时靠它兜住。
			const info = sessionInfo(ctx, sessionId);
			if ((record.cwd === undefined || record.cwd === '') && info.path !== '') record.cwd = info.path;
			if ((record.title === undefined || record.title === '') && info.title !== '') record.title = info.title;
			sessions.set(sessionId, record);
			const where = shortName(record.cwd);
			log(`状态事件：会话 ${sessionId} running=${String(running)}（${where || '未知'}${record.title ? ' / ' + record.title : ''}）`);
			if (running !== true && previousRunning !== false) {
				queueCompletion(sessionId, where, record.title ?? '');
			}
		} catch (error) {
			ctx.logger?.warn?.(`提醒增强：完成通知失败：${String(error)}`);
		}
	});

	// 工作流（workflow 工具）整体跑完也算一次完成，同样进合并窗口。
	ctx.on('workflow/end', (info) => {
		try {
			const id = info?.runId ?? info?.id ?? info?.info?.runId ?? '';
			const label = typeof info?.title === 'string' && info.title !== '' ? info.title : '工作流';
			log(`工作流结束：${String(label)}`);
			if (!readSettings().notifyOnWorkflowEnd) {
				log('工作流完成提醒已在设置里关闭，跳过');
				return;
			}
			queueCompletion(typeof id === 'string' ? `workflow:${id}` : '', label);
		} catch (error) {
			ctx.logger?.warn?.(`提醒增强：工作流完成通知失败：${String(error)}`);
		}
	});
}
