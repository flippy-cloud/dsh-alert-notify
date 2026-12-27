window.__ModuleLoader__.load({
	id: '@alen-he/dsh-alert-notify',
	factory: (require) => {
		'use strict';
		var React = require('react');

		/** 离线自测通道：浏览器里为 null，Node 自测脚本用它挂载测试钩子。 */
		var testSink = __dshTestSink;

		//#region 常量与状态

		var STORAGE_KEY = 'dsh-alert-notify:prefs';
		/** 提醒条自动消失时间（毫秒）；0 表示不自动消失，回到前台才清。 */
		var AUTO_HIDE_MS = 0;
		/** 标题闪烁间隔（毫秒）。 */
		var TITLE_FLASH_MS = 1400;
		/** 单条提醒正文最长字符数。 */
		var BODY_LIMIT = 60;

		/** 提醒条与角标的挂载点（固定定位，避免依赖宿主布局）。 */
		var toastHost = null;
		var badgeHost = null;
		var unread = 0;
		var alerts = [];
		var listeners = new Set();
		/** 自测用：强制“窗口不在前台”的判定。 */
		var forcedBackground = null;
		/** 自测用：显示诊断面板（提醒条计数、容器状态、焦点判定）。 */
		var diagnosticMode = false;
		var diagnosticHost = null;

		// —— 提醒历史（右侧抽屉）——
		// 用户 2026-10-18：希望“在这个界面右侧就能找到历史，跟系统通知一样”。
		// 记录由 AlertMonitor 观察会话状态变化产生，存 localStorage，跨刷新保留。
		var HISTORY_KEY = 'dsh-alert-notify:history';
		var HISTORY_LIMIT = 200;
		var historyEntries = [];
		var historyOpen = false;
		var historyListeners = new Set();

		/** 从 localStorage 读历史（坏数据静默忽略）。 */
		function loadHistory() {
			var raw = null;
			try {
				raw = window.localStorage.getItem(HISTORY_KEY);
			} catch (error) {
				raw = null;
			}
			if (!raw) {
				historyEntries = [];
				return;
			}
			try {
				var parsed = JSON.parse(raw);
				historyEntries = Array.isArray(parsed) ? parsed.slice(0, HISTORY_LIMIT) : [];
			} catch (error) {
				historyEntries = [];
			}
		}

		function saveHistory() {
			try {
				window.localStorage.setItem(HISTORY_KEY, JSON.stringify(historyEntries.slice(0, HISTORY_LIMIT)));
			} catch (error) {}
		}

		function notifyHistory() {
			historyListeners.forEach(function (listener) {
				try {
					listener();
				} catch (error) {}
			});
		}

		function subscribeHistory(listener) {
			historyListeners.add(listener);
			return function () {
				historyListeners.delete(listener);
			};
		}

		function getHistory() {
			return historyEntries;
		}

		function isHistoryOpen() {
			return historyOpen;
		}

		/**
		 * 记一条历史（新的在前）。
		 * @param kind - question / approval / completion。
		 * @param sessionId - 来源会话。
		 * @param body - 正文。
		 */
		function addHistory(kind, sessionId, body) {
			var entry = {
				id: kind + ':' + Date.now() + ':' + Math.random().toString(36).slice(2, 7),
				kind: kind,
				sessionId: sessionId ?? null,
				body: body ?? '',
				time: nowText(),
			};
			historyEntries = [entry].concat(historyEntries).slice(0, HISTORY_LIMIT);
			saveHistory();
			notifyHistory();
		}

		function clearHistory() {
			historyEntries = [];
			saveHistory();
			notifyHistory();
		}

		function setHistoryOpen(value) {
			historyOpen = value === true;
			notifyHistory();
		}

		function notify() {
			listeners.forEach(function (listener) {
				try {
					listener();
				} catch (error) {
					try {
						console.error('[提醒] 监听器报错：', error);
					} catch (ignored) {}
				}
			});
		}

		function subscribe(listener) {
			listeners.add(listener);
			return function () {
				listeners.delete(listener);
			};
		}

		function getSnapshot() {
			return alerts;
		}

		//#endregion

		//#region 偏好

		/** 纯函数：把存储里的原始字符串解析成偏好（供离线自测）。 */
		function parsePrefs(raw) {
			var parsed = {};
			if (typeof raw === 'string' && raw !== '') {
				try {
					parsed = JSON.parse(raw) ?? {};
				} catch (error) {
					parsed = {};
				}
			}
			return {
				sound: parsed.sound === true,
				badge: parsed.badge !== false,
			};
		}

		function readPrefs() {
			var raw = null;
			try {
				raw = window.localStorage.getItem(STORAGE_KEY);
			} catch (error) {
				raw = null;
			}
			var parsed = parsePrefs(raw);
			// 声音默认关闭（用户 2026-10-16：去掉提示音，其他保留）。
			// 想开启时用输入框工具行里的“提醒音”按钮，或在地址后加 ?alertSound=1。
			try {
				var flag = new window.URLSearchParams(String(window.location.search ?? '')).get('alertSound');
				if (flag === '1') parsed.sound = true;
				if (flag === '0') parsed.sound = false;
			} catch (error) {}
			return parsed;
		}

		var prefs = readPrefs();

		function savePrefs() {
			try {
				window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
			} catch (error) {}
		}

		//#endregion

		//#region 过渡判定

		/**
		 * 纯函数：比较前后两份会话状态快照，算出“该提醒什么”。
		 * 只在窗口不在前台时返回结果；首次建立快照（before 为 null）不提醒。
		 * @param before - 上一份快照（Map<sessionId, {running, pendingInteraction}>），首次为 null。
		 * @param after - 当前快照。
		 * @param background - 调用时窗口是否不在前台。
		 * @returns 形如 [{ kind, sessionId, body }] 的提醒列表。
		 */
		function computeAlerts(before, after, background) {
			if (!background) return [];
			if (before === null || before === undefined) return [];
			if (after === null || after === undefined || typeof after.forEach !== 'function') return [];
			var found = [];
			after.forEach(function (value, sessionId) {
				var row = value ?? {};
				var old = typeof before.get === 'function' ? before.get(sessionId) ?? {} : {};
				if (!old.pendingInteraction && row.pendingInteraction) {
					var pending = row.pendingInteraction;
					found.push({
						kind: pending.kind === 'approval' ? 'approval' : 'question',
						sessionId: sessionId,
						body: clip(pending.reason ?? ''),
					});
				}
				if (old.running === true && row.running === false) {
					found.push({
						kind: 'completion',
						sessionId: sessionId,
						body: '该会话已停止运行。',
					});
				}
			});
			return found;
		}

		/**
		 * 纯函数：算出“发生了哪些提醒事件”，**不看窗口是否在前台**。
		 * 用于右侧历史列表：只要观察到变化就留一条记录，错过弹窗也能事后查。
		 * @param before - 上一份快照，首次为 null（此时不记，避免把既有状态全算成新事件）。
		 * @param after - 当前快照。
		 * @returns 形如 [{ kind, sessionId, body }] 的事件列表。
		 */
		function computeTransitions(before, after) {
			if (before === null || before === undefined) return [];
			if (after === null || after === undefined || typeof after.forEach !== 'function') return [];
			var found = [];
			after.forEach(function (value, sessionId) {
				var row = value ?? {};
				var old = typeof before.get === 'function' ? before.get(sessionId) ?? {} : {};
				if (!old.pendingInteraction && row.pendingInteraction) {
					var pending = row.pendingInteraction;
					found.push({
						kind: pending.kind === 'approval' ? 'approval' : pending.kind === 'plan-review' ? 'approval' : 'question',
						sessionId: sessionId,
						body: clip(pending.reason ?? ''),
					});
				}
				if (old.running === true && row.running === false) {
					found.push({ kind: 'completion', sessionId: sessionId, body: '该会话已停止运行。' });
				}
			});
			return found;
		}

		/** 纯函数：标题闪烁的两帧文字。 */
		function titleFlip(base, count, on) {
			if (!on) return base ?? '';
			return '【' + count + ' 条提醒】' + (base ?? '');
		}

		//#endregion

		//#region 工具

		/** 窗口是否不在前台：失焦或页面被隐藏时视为“在别处看”。 */
		function isBackground() {
			if (forcedBackground !== null) return forcedBackground;
			try {
				if (window.document.visibilityState === 'hidden') return true;
				if (window.document.hasFocus && !window.document.hasFocus()) return true;
				return false;
			} catch (error) {
				return false;
			}
		}

		function nowText() {
			try {
				var date = new Date();
				var pad = function (value) {
					return value < 10 ? '0' + value : String(value);
				};
				return pad(date.getHours()) + ':' + pad(date.getMinutes());
			} catch (error) {
				return '';
			}
		}

		function clip(text) {
			var value = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
			if (value.length <= BODY_LIMIT) return value;
			return value.slice(0, BODY_LIMIT - 1) + '…';
		}

		function classNameOf(kind) {
			if (kind === 'question') return 'is-question';
			if (kind === 'approval') return 'is-approval';
			return 'is-completion';
		}

		//#endregion

		//#region 提示音（Web Audio，无需音频文件）

		var audio = {
			ctx: null,
			unlocked: false,
		};

		function audioContext() {
			if (audio.ctx !== null) return audio.ctx;
			var Ctor = window.AudioContext || window.webkitAudioContext;
			if (typeof Ctor !== 'function') return null;
			try {
				audio.ctx = new Ctor();
			} catch (error) {
				audio.ctx = null;
			}
			return audio.ctx;
		}

		function unlockAudio() {
			var ctx = audioContext();
			if (ctx === null) return;
			try {
				if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume();
			} catch (error) {}
			audio.unlocked = true;
		}

		function schedule(ctx, plan) {
			var at = ctx.currentTime + 0.02;
			plan.forEach(function (step) {
				var gain = ctx.createGain();
				gain.gain.setValueAtTime(0.0001, at);
				gain.gain.exponentialRampToValueAtTime(step.volume, at + 0.015);
				gain.gain.exponentialRampToValueAtTime(0.0001, at + step.duration);
				gain.connect(ctx.destination);
				var osc = ctx.createOscillator();
				osc.type = 'sine';
				osc.frequency.setValueAtTime(step.freq, at);
				osc.connect(gain);
				osc.start(at);
				osc.stop(at + step.duration + 0.03);
				at += step.delay;
			});
		}

		function play(kind) {
			if (!prefs.sound) return;
			var ctx = audioContext();
			if (ctx === null) return;
			var question = kind === 'question';
			var plan = question
				? [
						{ freq: 880, delay: 0, duration: 0.22, volume: 0.16 },
						{ freq: 1174.7, delay: 0.24, duration: 0.34, volume: 0.18 },
					]
				: kind === 'approval'
					? [
							{ freq: 987.8, delay: 0, duration: 0.2, volume: 0.16 },
							{ freq: 987.8, delay: 0.26, duration: 0.3, volume: 0.16 },
						]
					: [
							{ freq: 1046.5, delay: 0, duration: 0.2, volume: 0.15 },
							{ freq: 784, delay: 0.22, duration: 0.34, volume: 0.15 },
						];
			try {
				if (audio.unlocked && ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume();
				schedule(ctx, plan);
			} catch (error) {}
		}

		/** 首次交互时解锁音频（浏览器的自动播放策略要求一次用户手势）。 */
		function armUnlock(target) {
			var handler = function () {
				unlockAudio();
				if (audio.unlocked) {
					target.removeEventListener('pointerdown', handler, true);
					target.removeEventListener('keydown', handler, true);
				}
			};
			target.addEventListener('pointerdown', handler, true);
			target.addEventListener('keydown', handler, true);
		}

		//#endregion

		//#region 标题闪烁与提醒条

		var title = { base: null, count: 0, timer: null };

		function stopTitle() {
			if (title.timer !== null) {
				window.clearInterval(title.timer);
				title.timer = null;
			}
			if (title.base !== null) {
				try {
					window.document.title = title.base;
				} catch (error) {}
			}
			title.base = null;
			title.count = 0;
		}

		function startTitle() {
			try {
				if (title.base === null) title.base = window.document.title;
				title.count += 1;
				if (title.timer !== null) return;
				var on = false;
				var render = function () {
					try {
						window.document.title = titleFlip(title.base, title.count, on);
					} catch (error) {}
					on = !on;
				};
				render();
				title.timer = window.setInterval(render, TITLE_FLASH_MS);
			} catch (error) {}
		}

		function hideAlert(id) {
			alerts = alerts.filter(function (alert) {
				return alert.id !== id;
			});
			notify();
		}

		function pushAlert(kind, sessionId, body) {
			var alert = {
				id: kind + ':' + Date.now() + ':' + Math.random().toString(36).slice(2, 8),
				kind: kind,
				sessionId: sessionId ?? null,
				body: body ?? '',
				time: nowText(),
			};
			alerts = alerts.concat([alert]);
			unread += 1;
			// 提醒条的固定层由脚本挂载：即使宿主一时没渲染到组件，提醒也不会丢。
			mountToasts();
			notify();
			renderDiagnostic();
			play(kind);
			startTitle();
			if (AUTO_HIDE_MS > 0) {
				// 默认 0＝不自动消失：窗口在后台时提醒一直留着，回来才清。
				window.setTimeout(function () {
					if (!isBackground()) hideAlert(alert.id);
				}, AUTO_HIDE_MS);
			}
		}

		function markSeen() {
			stopTitle();
			if (alerts.length === 0 && unread === 0) return;
			alerts = [];
			unread = 0;
			notify();
		}

		//#endregion

		//#region 样式

		var CSS = [
			'.dsh-alert-toasts{position:fixed;top:16px;right:16px;z-index:3000;display:flex;flex-direction:column;gap:10px;width:340px;max-width:calc(100vw - 32px);pointer-events:none;}',
			'.dsh-alert-toast{pointer-events:auto;position:relative;overflow:hidden;box-sizing:border-box;background:var(--dsw-alias-bg-overlay,rgba(255,255,255,0.98));color:var(--dsw-alias-label-primary,#1f2933);border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.18));border-radius:10px;box-shadow:0 12px 32px rgba(15,23,42,0.24);padding:12px 14px 12px 18px;font-size:13px;line-height:1.5;}',
			'.dsh-alert-toast::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--dsw-alias-state-idle-primary,#98a2b3);}',
			'.dsh-alert-toast.is-question::before{background:var(--dsw-alias-brand-primary,#065a82);}',
			'.dsh-alert-toast.is-approval::before{background:var(--dsw-alias-state-warn-primary,#e4572e);}',
			'.dsh-alert-toast.is-completion::before{background:var(--dsw-alias-state-success-primary,#3f9142);}',
			'.dsh-alert-toast-head{display:flex;align-items:center;gap:8px;font-weight:600;}',
			'.dsh-alert-toast-head .dsh-alert-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:var(--dsw-alias-brand-primary,#065a82);}',
			'.dsh-alert-toast.is-approval .dsh-alert-dot{background:var(--dsw-alias-state-warn-primary,#e4572e);}',
			'.dsh-alert-toast.is-completion .dsh-alert-dot{background:var(--dsw-alias-state-success-primary,#3f9142);}',
			'.dsh-alert-toast-head .dsh-alert-time{margin-left:auto;font-weight:400;font-size:12px;color:var(--dsw-alias-label-secondary,#667085);}',
			'.dsh-alert-toast-body{margin-top:6px;color:var(--dsw-alias-label-secondary,#475467);word-break:break-word;}',
			'.dsh-alert-toast-actions{margin-top:10px;display:flex;gap:8px;}',
			'.dsh-alert-toast-actions button{cursor:pointer;border-radius:6px;font-size:12px;padding:4px 10px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.22));background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary,#1f2933);}',
			'.dsh-alert-toast-actions button.is-primary{border-color:var(--dsw-alias-brand-primary,#065a82);color:var(--dsw-alias-brand-primary,#065a82);}',
			'.dsh-alert-toast-actions button:hover{border-color:var(--dsw-alias-brand-primary,#065a82);}',
			'.dsh-alert-badge{position:absolute;top:5px;right:5px;min-width:16px;height:16px;padding:0 4px;box-sizing:border-box;border-radius:9px;background:var(--dsw-alias-brand-primary,#065a82);color:#fff;font-size:11px;line-height:16px;text-align:center;font-weight:600;box-shadow:0 0 0 2px var(--dsw-alias-bg-base,#fff);}',
			'.dsh-alert-marker{position:fixed;bottom:14px;right:14px;z-index:3000;box-sizing:border-box;padding:6px 10px;border-radius:8px;font-size:12px;line-height:1.4;background:var(--dsw-alias-bg-overlay,rgba(255,255,255,0.98));color:var(--dsw-alias-label-secondary,#475467);border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.18));}',
			'.dsh-alert-diag{position:fixed;left:14px;bottom:14px;z-index:2147483000;box-sizing:border-box;max-width:520px;padding:10px 12px;border-radius:8px;font-size:12px;line-height:1.7;background:#1f2933;color:#f5f7fa;box-shadow:0 10px 28px rgba(15,23,42,0.35);white-space:pre-wrap;word-break:break-word;}',
			// —— 右侧提醒历史抽屉 ——
			'.dsh-alert-history{position:fixed;top:0;right:0;bottom:0;width:380px;max-width:92vw;z-index:2147483000;display:flex;flex-direction:column;box-sizing:border-box;background:var(--dsw-alias-bg-overlay,#ffffff);color:var(--dsw-alias-label-primary,#1f2933);border-left:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.16));box-shadow:-12px 0 32px rgba(15,23,42,0.18);}',
			'.dsh-alert-history-head{display:flex;align-items:center;gap:8px;padding:14px 14px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.1));font-weight:600;font-size:14px;}',
			'.dsh-alert-history-head .dsh-alert-history-count{font-weight:400;font-size:12px;color:var(--dsw-alias-label-secondary,#667085);}',
			'.dsh-alert-history-head .dsh-alert-history-actions{margin-left:auto;display:flex;gap:6px;}',
			'.dsh-alert-history-head button{cursor:pointer;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.22));background:transparent;color:var(--dsw-alias-label-secondary,#475467);font-size:12px;padding:3px 8px;}',
			'.dsh-alert-history-head button:hover{border-color:var(--dsw-alias-brand-primary,#065a82);color:var(--dsw-alias-brand-primary,#065a82);}',
			'.dsh-alert-history-list{flex:1 1 auto;overflow-y:auto;padding:8px 6px 16px 14px;}',
			'.dsh-alert-history-item{position:relative;padding:8px 10px 8px 12px;margin:0 0 6px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,rgba(15,23,42,0.03));border-left:3px solid var(--dsw-alias-state-idle-primary,#98a2b3);}',
			'.dsh-alert-history-item.is-question{border-left-color:var(--dsw-alias-brand-primary,#065a82);}',
			'.dsh-alert-history-item.is-approval{border-left-color:var(--dsw-alias-state-warn-primary,#e4572e);}',
			'.dsh-alert-history-item.is-completion{border-left-color:var(--dsw-alias-state-success-primary,#3f9142);}',
			'.dsh-alert-history-item .dsh-alert-history-title{font-size:13px;font-weight:600;display:flex;gap:8px;align-items:baseline;}',
			'.dsh-alert-history-item .dsh-alert-history-time{margin-left:auto;font-weight:400;font-size:11px;color:var(--dsw-alias-label-secondary,#98a2b3);}',
			'.dsh-alert-history-item .dsh-alert-history-body{margin-top:3px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#475467);word-break:break-word;}',
			'.dsh-alert-history-empty{padding:28px 16px;font-size:13px;line-height:1.7;color:var(--dsw-alias-label-secondary,#667085);}',
			'.dsh-alert-history-fab{cursor:pointer;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;box-sizing:border-box;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.2));background:transparent;color:var(--dsw-alias-label-secondary,#475467);font-size:12px;}',
			'.dsh-alert-history-fab:hover{border-color:var(--dsw-alias-brand-primary,#065a82);color:var(--dsw-alias-brand-primary,#065a82);}',
			// —— 交付卡片条：只在最新回复含“交付文件”段时出现 ——
			'.dsh-delivery-bar{position:fixed;left:16px;bottom:84px;z-index:2147482000;display:flex;flex-wrap:wrap;gap:6px;max-width:min(620px,calc(100vw - 32px));padding:8px 10px;box-sizing:border-box;border-radius:10px;background:var(--dsw-alias-bg-overlay,rgba(255,255,255,0.98));border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.16));box-shadow:0 8px 24px rgba(15,23,42,0.18);}',
			'.dsh-delivery-bar .dsh-delivery-title{width:100%;font-size:11px;letter-spacing:0.02em;color:var(--dsw-alias-label-secondary,#667085);}',
			'.dsh-delivery-chip{cursor:pointer;display:inline-flex;align-items:center;gap:5px;max-width:260px;padding:3px 9px;box-sizing:border-box;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.2));background:transparent;color:var(--dsw-alias-label-primary,#1f2933);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
			'.dsh-delivery-chip:hover{border-color:var(--dsw-alias-brand-primary,#065a82);color:var(--dsw-alias-brand-primary,#065a82);}',
			'.dsh-delivery-chip .dsh-delivery-ext{font-size:10px;color:var(--dsw-alias-label-secondary,#98a2b3);}',
			'.dsh-delivery-hide{cursor:pointer;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#98a2b3);font-size:12px;margin-left:auto;}',
		].join('\n');

		//#endregion

		//#region 卸载节点

		function makeHost(className, container) {
			container = container ?? window.document.body;
			if (container === null || container === undefined) return null;
			var host = window.document.createElement('div');
			host.className = className;
			container.appendChild(host);
			return host;
		}

		/**
		 * 给提醒条容器打上关键内联样式。内联样式不依赖任何样式表，即使宿主环境
		 * 里的 <style> 没生效（或主题重新挂载样式），提醒条也不会变成不可见的块。
		 */
		function styleToastHost(host) {
			try {
				var style = host.style;
				style.position = 'fixed';
				style.top = '16px';
				style.right = '16px';
				style.zIndex = '2147483000';
				style.display = 'flex';
				style.flexDirection = 'column';
				style.gap = '10px';
				style.width = '360px';
				style.maxWidth = 'calc(100vw - 32px)';
				style.pointerEvents = 'none';
			} catch (error) {}
		}

		/** 逐条给卡片打上内联样式，确保在任何宿主样式环境下都看得见。 */
		function styleCard(card, kind) {
			try {
				var style = card.style;
				style.boxSizing = 'border-box';
				style.position = 'relative';
				style.overflow = 'hidden';
				style.background = '#ffffff';
				style.color = '#1f2933';
				style.border = '1px solid rgba(15,23,42,0.18)';
				style.borderLeft = '4px solid ' + (kind === 'question' ? '#065a82' : kind === 'approval' ? '#e4572e' : '#3f9142');
				style.borderRadius = '10px';
				style.boxShadow = '0 12px 32px rgba(15,23,42,0.24)';
				style.padding = '12px 14px';
				style.fontSize = '13px';
				style.lineHeight = '1.5';
				style.pointerEvents = 'auto';
			} catch (error) {}
		}

		/**
		 * 提醒条挂在哪里：优先挂进宿主的 shell.overlay（框架声明的浮层），
		 * 挂不到时退回 document.body。两条路都带内联样式，不依赖样式表。
		 */
		function toastContainer() {
			try {
				var overlay = window.document.querySelector('[data-slot-key="shell.overlay"], .dsh-shell-overlay');
				if (overlay !== null && overlay !== undefined) return overlay;
			} catch (error) {}
			return window.document.body;
		}

		/** 提醒条的固定层直接由脚本挂载，不依赖 React 是否渲染到组件。 */
		function mountToasts() {
			if (toastHost !== null && toastHost.parentNode !== null) return;
			toastHost = makeHost('dsh-alert-toasts', toastContainer());
			if (toastHost === null) return;
			styleToastHost(toastHost);
			renderToasts();
			renderDiagnostic();
		}

		function renderToasts() {
			if (toastHost === null) return;
			var host = toastHost;
			host.textContent = '';
			alerts.forEach(function (alert) {
				var card = window.document.createElement('div');
				card.className = 'dsh-alert-toast ' + classNameOf(alert.kind);
				styleCard(card, alert.kind);

				var head = window.document.createElement('div');
				head.className = 'dsh-alert-toast-head';
				var dot = window.document.createElement('span');
				dot.className = 'dsh-alert-dot';
				var text = window.document.createElement('span');
				text.textContent =
					alert.kind === 'question'
						? '需要你回答'
						: alert.kind === 'approval'
							? '等待你批准'
							: '本轮完成';
				var time = window.document.createElement('span');
				time.className = 'dsh-alert-time';
				time.textContent = alert.time;
				head.appendChild(dot);
				head.appendChild(text);
				head.appendChild(time);
				card.appendChild(head);

				if (alert.body !== '') {
					var body = window.document.createElement('div');
					body.className = 'dsh-alert-toast-body';
					body.textContent = alert.body;
					card.appendChild(body);
				}

				var actions = window.document.createElement('div');
				actions.className = 'dsh-alert-toast-actions';
				var go = window.document.createElement('button');
				go.type = 'button';
				go.className = 'is-primary';
				go.textContent = '转到该会话';
				go.addEventListener('click', function () {
					hideAlert(alert.id);
					jump(alert.sessionId);
				});
				var close = window.document.createElement('button');
				close.type = 'button';
				close.textContent = '知道了';
				close.addEventListener('click', function () {
					hideAlert(alert.id);
				});
				actions.appendChild(go);
				actions.appendChild(close);
				card.appendChild(actions);

				host.appendChild(card);
			});
		}

		function jump(sessionId) {
			if (typeof sessionId !== 'string' || sessionId === '') return;
			try {
				window.location.hash = '#session=' + encodeURIComponent(sessionId);
			} catch (error) {
				try {
					console.log('[提醒] 无法自动跳转，请手动打开会话：' + sessionId);
				} catch (ignored) {}
			}
		}

		function mountBadge() {
			if (badgeHost !== null || !prefs.badge) return;
			badgeHost = makeHost('dsh-alert-badge-host');
			renderBadge();
		}

		function renderBadge() {
			if (badgeHost === null) return;
			badgeHost.textContent = '';
			if (unread <= 0) return;
			var badge = window.document.createElement('span');
			badge.className = 'dsh-alert-badge';
			badge.textContent = unread > 99 ? '99+' : String(unread);
			badge.title = unread + ' 条未读提醒';
			badgeHost.appendChild(badge);
		}

		function targetOfSeat(seat) {
			if (!seat) return null;
			try {
				if (seat.tagName === 'BUTTON' || seat.getAttribute('role') === 'button') return seat;
				return seat.querySelector('button,[role="button"]') ?? seat;
			} catch (error) {
				return seat;
			}
		}

		/**
		 * 诊断面板：把“插件是否加载、提醒条容器挂在哪、队列里几条、焦点判定结论”
		 * 直接写进页面，用来在看不到控制台的环境里定位问题。
		 */
		function renderDiagnostic() {
			if (!diagnosticMode) return;
			if (diagnosticHost === null || diagnosticHost.parentNode === null) {
				diagnosticHost = makeHost('dsh-alert-diag');
				if (diagnosticHost === null) return;
			}
			var anchor = '未挂载';
			try {
				if (toastHost !== null && toastHost.parentNode !== null) {
					anchor = toastHost.parentNode === window.document.body ? 'document.body' : '宿主浮层';
				}
			} catch (error) {}
			var hostCount = 0;
			try {
				hostCount = toastHost === null ? 0 : toastHost.children.length;
			} catch (error) {}
			var visible = '未知';
			try {
				visible = window.document.visibilityState;
			} catch (error) {}
			var focused = '未知';
			try {
				focused = window.document.hasFocus && window.document.hasFocus() ? '是' : '否';
			} catch (error) {}
			diagnosticHost.textContent = [
				'提醒增强诊断',
				'插件状态：已加载（本面板由插件绘制）',
				'提醒条容器：' + anchor + '，已渲染卡片 ' + hostCount + ' 张',
				'提醒队列：' + alerts.length + ' 条，未读计数 ' + unread,
				'页面可见性：' + visible + '，窗口持有焦点：' + focused,
			].join('\n');
		}

		/** 所有数据观察（音效、闪烁、角标）都由会话状态推送驱动，见 apply。 */

		/**
		 * 自检：立刻播放三档提示音、弹出三条示例提醒条、闪烁标题，并落一个可见标记。
		 * 点击按钮本身就是一次用户手势，顺带把 Web Audio 从挂起状态解锁。
		 * @param showMarker - 是否在右下角留一个 12 秒的“已加载”标记。
		 */
		function runSelfTest(showMarker) {
			forcedBackground = true;
			diagnosticMode = true;
			renderDiagnostic();
			if (showMarker) {
				var marker = makeHost('dsh-alert-marker');
				if (marker !== null) {
					marker.textContent = '提醒增强已加载（自检模式）';
					window.setTimeout(function () {
						if (marker.parentNode !== null) marker.parentNode.removeChild(marker);
					}, 12000);
				}
			}
			pushAlert('question', 'self-test', '自检：提问提醒（两声上行音）');
			window.setTimeout(function () {
				pushAlert('approval', 'self-test', '自检：批准提醒（两声同音）');
			}, 2200);
			window.setTimeout(function () {
				pushAlert('completion', 'self-test', '自检：完成提醒（两声下行音）');
			}, 4400);
			window.setTimeout(function () {
				forcedBackground = null;
			}, 15000);
		}

		//#endregion

		//#region React 组件

		var h = React.createElement;

		function useAlerts() {
			return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
		}

		/** 挂载提醒条与角标的空组件：内容由上面的固定层承担。 */
		function AlertLayer() {
			React.useEffect(function () {
				mountToasts();
				renderToasts();
				return function () {
					if (toastHost !== null) {
						if (toastHost.parentNode !== null) toastHost.parentNode.removeChild(toastHost);
						toastHost = null;
					}
				};
			}, []);
			useAlerts();
			return null;
		}

		/** 会话状态观察者：状态变化驱动声音、提醒条与历史记录。 */
		function AlertMonitor(props) {
			var status = typeof props.useSessionStatus === 'function' ? props.useSessionStatus : null;
			var statusOf = status === null ? null : status(function (snapshot) {
				return snapshot ?? null;
			});
			var snapshot = typeof statusOf === 'function' ? statusOf(null) : null;
			var previous = React.useRef(null);

			React.useEffect(function () {
				if (snapshot === null || typeof snapshot.forEach !== 'function') return;
				var before = previous.current;
				previous.current = snapshot;
				computeAlerts(before, snapshot, isBackground()).forEach(function (item) {
					pushAlert(item.kind, item.sessionId, item.body);
				});
				// 历史记录不受“是否在前台”影响：只要观察到变化就记一条，
				// 这样即使当时没注意弹窗，回到界面也能在右侧历史里找回来。
				computeTransitions(before, snapshot).forEach(function (item) {
					addHistory(item.kind, item.sessionId, item.body);
				});
			}, [snapshot]);

			return null;
		}

		/** 侧栏角标：挂在折叠侧栏的展开按钮上。 */
		function BadgeSeat(props) {
			var alertsList = useAlerts();
			var ref = React.useRef(null);
			React.useEffect(function () {
				var target = targetOfSeat(ref.current);
				if (target === null) return;
				mountBadge();
				if (badgeHost === null) return;
				if (badgeHost.parentNode !== target) target.appendChild(badgeHost);
				try {
					var position = window.getComputedStyle(target).position;
					if (position === 'static') target.style.position = 'relative';
				} catch (error) {}
				renderBadge();
				return function () {};
			}, [alertsList]);
			return h('span', { ref: ref, style: { display: 'contents' } });
		}

		/** 历史抽屉的标题文字。 */
		function historyKindLabel(kind) {
			if (kind === 'question') return '需要你回答';
			if (kind === 'approval') return '等待你批准';
			return '任务已完成';
		}

		/**
		 * 右侧“提醒历史”抽屉：像系统通知中心一样，把错过的那条找回来。
		 * 用户 2026-10-18：“我想在这个界面右侧就能找到历史，跟系统通知一样”。
		 */
		function HistoryPanel() {
			var entries = React.useSyncExternalStore(subscribeHistory, getHistory, getHistory);
			var open = React.useSyncExternalStore(subscribeHistory, isHistoryOpen, isHistoryOpen);
			if (!open) return null;
			var items = entries.map(function (entry) {
				return h(
					'div',
					{ key: entry.id, className: 'dsh-alert-history-item ' + classNameOf(entry.kind) },
					h(
						'div',
						{ className: 'dsh-alert-history-title' },
						h('span', null, historyKindLabel(entry.kind)),
						h('span', { className: 'dsh-alert-history-time' }, entry.time),
					),
					entry.body ? h('div', { className: 'dsh-alert-history-body' }, entry.body) : null,
				);
			});
			return h(
				'aside',
				{ className: 'dsh-alert-history', role: 'complementary', 'aria-label': '提醒历史' },
				h(
					'div',
					{ className: 'dsh-alert-history-head' },
					h('span', null, '提醒历史'),
					h('span', { className: 'dsh-alert-history-count' }, entries.length + ' 条'),
					h(
						'span',
						{ className: 'dsh-alert-history-actions' },
						h(
							'button',
							{
								type: 'button',
								onClick: function () {
									clearHistory();
								},
								title: '清空本页历史',
							},
							'清空',
						),
						h(
							'button',
							{
								type: 'button',
								onClick: function () {
									setHistoryOpen(false);
								},
								title: '关闭（Esc）',
							},
							'关闭',
						),
					),
				),
				h(
					'div',
					{ className: 'dsh-alert-history-list' },
					items.length === 0
						? h(
								'div',
								{ className: 'dsh-alert-history-empty' },
								'还没有记录。代理提问、或任务跑完时会自动记一条，之后即使错过弹窗也能在这里查到。',
							)
						: items,
				),
			);
		}

		/** 侧栏底部的入口按钮：打开/关闭历史抽屉。 */
		function HistoryButton() {
			var entries = React.useSyncExternalStore(subscribeHistory, getHistory, getHistory);
			var open = React.useSyncExternalStore(subscribeHistory, isHistoryOpen, isHistoryOpen);
			return h(
				'button',
				{
					type: 'button',
					className: 'dsh-alert-history-fab',
					title: '提醒历史（最近 ' + entries.length + ' 条）',
					onClick: function () {
						setHistoryOpen(!open);
					},
				},
				h('span', null, '提醒历史'),
				entries.length > 0 ? h('span', null, entries.length) : null,
			);
		}

		/**
		 * 从页面上最新一条“交付文件”段落里抽取绝对路径。
		 *
		 * 为什么走 DOM（用户 2026-10-25）：交付卡片本来要由宿主侧的挂载工具生成，
		 * 但只要某条回复忘了调用，那一轮就没有卡片，而且**已发出的回复无法补挂**。
		 * 这里直接读屏幕上渲染出来的文字，凡是回复里列了路径，就补一条可点卡片，
		 * 与有没有调用挂载工具无关。
		 *
		 * 抽取规则：找最后一个文字恰为“交付文件”的叶子节点 → 向上取标题元素 →
		 * 顺序遍历其后的兄弟块，收集其中 `<code>` 内形如 `D:\...` 的绝对路径；
		 * 若该块没有 code（纯文本渲染），退回正则匹配。
		 *
		 * @returns 去重后的绝对路径数组。
		 */
		function extractDeliveryPaths() {
			var doc = typeof document === 'undefined' ? null : document;
			if (doc === null) return [];
			// 先用标题快速定位（绝大多数渲染里“交付文件”是标题），
			// 找不到再退回更宽的选择器；两者都设上限，避免长对话里全量遍历。
			var heading = null;
			var quick = doc.querySelectorAll('h1,h2,h3,h4,h5,h6');
			for (var q = 0; q < quick.length; q++) {
				var quickText = (quick[q].textContent || '').trim().replace(/[:：]\s*$/, '');
				if (quickText === '交付文件') heading = quick[q];
			}
			if (heading === null) {
				var candidates = doc.querySelectorAll('p,div,span,strong,b');
				var limit = Math.min(candidates.length, 4000);
				for (var i = 0; i < limit; i++) {
					var node = candidates[i];
					if (node.children && node.children.length > 0) continue;
					var text = (node.textContent || '').trim().replace(/[:：]\s*$/, '');
					if (text === '交付文件') heading = node;
				}
			}
			if (heading === null) return [];
			var block = heading.closest ? heading.closest('h1,h2,h3,h4,h5,h6') : null;
			if (block === null) block = heading;
			var found = [];
			var cursor = block;
			for (var step = 0; step < 40; step++) {
				cursor = cursor.nextElementSibling;
				if (!cursor) break;
				// 撞到下一个标题就停，避免把后文的路径也算进来。
				if (cursor.matches && cursor.matches('h1,h2,h3')) break;
				var codes = cursor.querySelectorAll ? cursor.querySelectorAll('code') : [];
				if (codes.length > 0) {
					for (var k = 0; k < codes.length; k++) {
						var value = (codes[k].textContent || '').trim();
						if (/^[A-Za-z]:[\\/]/.test(value) || value.indexOf('\\\\') === 0) found.push(value);
					}
				} else {
					var matches = (cursor.textContent || '').match(/[A-Za-z]:\\[^\s`"'<>|]+/g);
					if (matches) {
						for (var m = 0; m < matches.length; m++) found.push(matches[m].replace(/[，。；、）,]+$/, ''));
					}
				}
			}
			var unique = [];
			var seen = {};
			for (var j = 0; j < found.length; j++) {
				if (seen[found[j]]) continue;
				seen[found[j]] = true;
				unique.push(found[j]);
			}
			return unique;
		}

		/** 取路径末段作为卡片文字。 */
		function baseNameOf(path) {
			var parts = String(path).split(/[\\/]/).filter(function (part) {
				return part !== '';
			});
			return parts.length === 0 ? String(path) : parts[parts.length - 1];
		}

		/** 本地打开（走宿主路由，浏览器不能直接开本地文件）。 */
		function openLocalPath(path) {
			try {
				fetch('/dsh-alert-open?path=' + encodeURIComponent(path), { credentials: 'same-origin' });
			} catch (error) {}
		}

		/**
		 * 交付卡片条：只读取屏幕上已有的“交付文件”段，不干预对话渲染。
		 * 每次 DOM 变动（去抖）与 2 秒定时各扫一次；没有路径时完全不渲染。
		 */
		/** 侧栏底部的“提醒设置”入口。 */
		function SettingsButton() {
			var state = React.useSyncExternalStore(subscribeSettings, getSettingsPanel, getSettingsPanel);
			return h(
				'button',
				{
					type: 'button',
					className: 'dsh-alert-settings-fab',
					'data-alert-settings-toggle': '1',
					title: '提醒设置（横幅／提示音／红点）',
					onClick: toggleSettingsPanel,
					style: {
						display: 'inline-flex',
						alignItems: 'center',
						gap: '4px',
						border: state.open ? '1px solid var(--dsw-alias-border-l2)' : '1px solid transparent',
						background: state.open ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent',
						color: 'var(--dsw-alias-label-primary)',
						cursor: 'pointer',
						font: 'inherit',
						fontSize: '12px',
						padding: '2px 6px',
						borderRadius: '6px',
					},
				},
				h('span', null, '\u{1F514}'),
				h('span', null, '提醒设置'),
			);
		}

		/** 提醒设置面板：8 个开关／数字框，改动即写回宿主。 */
		function SettingsPanel() {
			var state = React.useSyncExternalStore(subscribeSettings, getSettingsPanel, getSettingsPanel);
			var panelRef = React.useRef(null);
			// 点到面板以外的地方，或按 Esc，自动收起（用户 2026-11-05 要求）。
			// 侧栏那个按钮带 data-alert-settings-toggle，点它交给按钮自己切换，不在这里重复关。
			React.useEffect(
				function () {
					if (!state.open) return undefined;
					var onPointerDown = function (event) {
						var target = event && event.target;
						if (!target || typeof target.closest !== 'function') return;
						if (panelRef.current && panelRef.current.contains(target)) return;
						if (target.closest('[data-alert-settings-toggle]')) return;
						setSettingsPanel({ open: false });
					};
					var onKeyDown = function (event) {
						if (event && event.key === 'Escape') setSettingsPanel({ open: false });
					};
					// 窗口尺寸变了，按钮位置会动，面板要跟着重新贴一次。
					var onResize = function () {
						measureSettingsAnchor();
						setSettingsPanel({});
					};
					document.addEventListener('mousedown', onPointerDown, true);
					document.addEventListener('touchstart', onPointerDown, true);
					document.addEventListener('keydown', onKeyDown, true);
					window.addEventListener('resize', onResize, true);
					return function () {
						document.removeEventListener('mousedown', onPointerDown, true);
						document.removeEventListener('touchstart', onPointerDown, true);
						document.removeEventListener('keydown', onKeyDown, true);
						window.removeEventListener('resize', onResize, true);
					};
				},
				[state.open],
			);
			if (!state.open) return null;
			var values = state.values || {};
			var rows = SETTINGS_FIELDS.map(function (field, index) {
				var rowStyle = {
					display: 'flex',
					alignItems: 'center',
					gap: '8px',
					padding: '7px 0',
					borderTop: index === 0 ? 'none' : '1px solid var(--dsw-alias-border-l1)',
				};
				var noteStyle = { color: 'var(--dsw-alias-label-tertiary)', fontSize: '0.82em', marginLeft: 'auto' };
				var current = effectiveValue(field, state);
				var busy = state.saving !== '';
				if (field.kind === 'bool') {
					return h(
						'label',
						{ key: field.key, style: rowStyle },
						h('input', {
							type: 'checkbox',
							style: { accentColor: 'var(--dsw-alias-brand-primary)' },
							checked: current !== false,
							disabled: busy,
							onChange: function (event) {
								setDraft(field.key, event.target.checked);
							},
						}),
						h('span', null, field.label),
						h('span', { style: noteStyle }, field.note),
					);
				}
				if (field.kind === 'select') {
					return h(
						'label',
						{ key: field.key, style: rowStyle },
						h('span', null, field.label),
						h(
							'select',
							{
								value: String(current),
								disabled: busy,
								style: {
									marginLeft: 'auto',
									padding: '2px 6px',
									borderRadius: '6px',
									border: '1px solid var(--dsw-alias-border-l2)',
									background: 'var(--dsw-alias-bg-base)',
									color: 'var(--dsw-alias-label-primary)',
									font: 'inherit',
								},
								onChange: function (event) {
									setDraft(field.key, event.target.value);
								},
							},
							(field.options || []).map(function (option) {
								return h('option', { key: option, value: option }, option === '无' ? '无' : option);
							}),
						),
					);
				}
				return h(
					'label',
					{ key: field.key, style: rowStyle },
					h('span', null, field.label),
					h('input', {
						// key 里带上当前值：点“恢复默认”后输入框会重建，显示新值。
						key: 'num-' + field.key + '-' + String(current),
						type: 'number',
						min: field.min,
						max: field.max,
						defaultValue: Number(current),
						disabled: busy,
						style: {
							width: '68px',
							padding: '2px 6px',
							borderRadius: '6px',
							border: '1px solid var(--dsw-alias-border-l2)',
							background: 'var(--dsw-alias-bg-base)',
							color: 'var(--dsw-alias-label-primary)',
							font: 'inherit',
						},
						// 输入过程中不保存，失焦或回车才写——否则打 "12" 会先后写 1 和 12。
						onBlur: function (event) {
							var next = Number(event.target.value);
							if (!isFinite(next)) return;
							setDraft(field.key, Math.min(field.max, Math.max(field.min, next)));
						},
						onKeyDown: function (event) {
							if (event.key === 'Enter') event.currentTarget.blur();
						},
					}),
					h('span', { style: noteStyle }, field.note),
				);
			});
			return h(
				'div',
				{
					ref: panelRef,
					style: {
						position: 'fixed',
						left: settingsAnchor.left + 'px',
						bottom: settingsAnchor.bottom + 'px',
						width: '320px',
						maxHeight: '70vh',
						overflowY: 'auto',
						background: 'var(--dsw-alias-bg-overlay)',
						color: 'var(--dsw-alias-label-primary)',
						border: '1px solid var(--dsw-alias-border-l2)',
						borderRadius: '12px',
						boxShadow: '0 12px 32px rgba(0,0,0,0.22)',
						padding: '12px 14px',
						zIndex: 2147483000,
						fontSize: '13px',
						lineHeight: 1.5,
					},
				},
				h(
					'div',
					{ style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' } },
					h('strong', { style: { fontSize: '14px', letterSpacing: '0.01em' } }, '提醒设置'),
					h(
						'button',
						{
							type: 'button',
							onClick: toggleSettingsPanel,
							style: {
								border: 'none',
								background: 'transparent',
								cursor: 'pointer',
								fontSize: '16px',
								lineHeight: 1,
								color: 'var(--dsw-alias-label-secondary)',
								padding: '2px 4px',
								borderRadius: '4px',
							},
						},
						'\u00D7',
					),
				),
				state.loading ? h('div', { style: { opacity: 0.7 } }, '读取中…') : null,
				state.error
					? h(
							'div',
							{
								style: {
									color: 'var(--dsw-alias-state-error-primary)',
									background: 'var(--dsw-alias-state-error-secondary)',
									borderRadius: '6px',
									padding: '4px 8px',
									marginBottom: '8px',
									fontSize: '12px',
								},
							},
							state.error,
						)
					: null,
				rows,
				h(
					'div',
					{
						style: {
							display: 'flex',
							alignItems: 'center',
							gap: '8px',
							marginTop: '10px',
							paddingTop: '10px',
							borderTop: '1px solid var(--dsw-alias-border-l1)',
						},
					},
					h(
						'button',
						{
							type: 'button',
							disabled: state.saving !== '' || !hasDirty(),
							onClick: saveDraft,
							style: {
								padding: '4px 14px',
								borderRadius: '7px',
								border: '1px solid var(--dsw-alias-border-l2)',
								background: hasDirty() ? 'var(--dsw-alias-button-primary-fill)' : 'var(--dsw-alias-bg-layer-2)',
								color: 'var(--dsw-alias-label-primary)',
								cursor: hasDirty() ? 'pointer' : 'default',
								font: 'inherit',
								fontWeight: 500,
								opacity: hasDirty() ? 1 : 0.55,
							},
						},
						state.saving !== '' ? '保存中…' : '保存',
					),
					h(
						'button',
						{
							type: 'button',
							disabled: state.saving !== '',
							onClick: restoreDefaults,
							style: {
								padding: '4px 12px',
								borderRadius: '7px',
								border: '1px solid var(--dsw-alias-border-l2)',
								background: 'transparent',
								color: 'var(--dsw-alias-label-secondary)',
								cursor: 'pointer',
								font: 'inherit',
							},
						},
						'恢复默认',
					),
					h(
						'span',
						{
							style: {
								marginLeft: 'auto',
								fontSize: '0.8em',
								color: state.error
									? 'var(--dsw-alias-state-error-primary)'
									: hasDirty()
										? 'var(--dsw-alias-state-warn-primary)'
										: 'var(--dsw-alias-label-tertiary)',
							},
						},
						state.error
							? '没保存'
							: hasDirty()
								? '未保存'
								: state.savedAt
									? '已保存 ' + new Date(state.savedAt).toLocaleTimeString('zh-CN', { hour12: false })
									: '',
					),
				),
			);
		}

		function DeliveryCards() {
			var state = React.useState(function () {
				return [];
			});
			var paths = state[0];
			var setPaths = state[1];
			var hiddenState = React.useState(false);
			var hidden = hiddenState[0];
			var setHidden = hiddenState[1];
			React.useEffect(function () {
				var timer = null;
				var scan = function () {
					var next = extractDeliveryPaths();
					setPaths(function (previous) {
						if (previous.length === next.length && previous.join('|') === next.join('|')) return previous;
						// 换了一条新回复（路径集合变了）就重新显示，之前点过“隐藏”不再生效。
						setHidden(false);
						return next;
					});
				};
				var schedule = function () {
					if (timer !== null) return;
					timer = setTimeout(function () {
						timer = null;
						scan();
					}, 400);
				};
				scan();
				var observer = null;
				try {
					observer = new MutationObserver(schedule);
					observer.observe(document.body, { childList: true, subtree: true, characterData: true });
				} catch (error) {}
				var interval = setInterval(scan, 2000);
				return function () {
					if (timer !== null) clearTimeout(timer);
					clearInterval(interval);
					if (observer !== null) observer.disconnect();
				};
			}, []);
			if (hidden || paths.length === 0) return null;
			var chips = paths.map(function (path) {
				return h(
					'button',
					{
						key: path,
						type: 'button',
						className: 'dsh-delivery-chip',
						title: path,
						onClick: function () {
							openLocalPath(path);
						},
					},
					baseNameOf(path),
				);
			});
			return h(
				'div',
				{ className: 'dsh-delivery-bar', role: 'group', 'aria-label': '交付文件' },
				h(
					'div',
					{ className: 'dsh-delivery-title' },
					'本条回复的交付文件（点击打开）',
					h(
						'button',
						{
							type: 'button',
							className: 'dsh-delivery-hide',
							title: '本次隐藏',
							onClick: function () {
								setHidden(true);
							},
						},
						'隐藏',
					),
				),
				chips,
			);
		}

		//#endregion

		//#region 插件本体

		/** 界面内提醒历史开关：用户 2026-10-18 决定回到系统通知，故关闭。 */
//#region 提醒设置（侧栏固定入口 + 面板）
		var SETTINGS_FIELDS = [
			{ key: 'enabled', label: '总开关', note: '关掉后完全不提醒', kind: 'bool' },
			{ key: 'notifyOnComplete', label: '一轮结束时提醒', note: '回答跑完提醒一次', kind: 'bool' },
			{ key: 'notifyOnQuestion', label: '提问时提醒', note: '代理等你回答时提醒', kind: 'bool' },
			{ key: 'toast', label: '系统横幅', note: 'Windows 右下角通知', kind: 'bool' },
			{ key: 'sound', label: '提示音', note: '通知同时响一声', kind: 'bool' },
			{ key: 'badge', label: '任务栏红点', note: '未读角标', kind: 'bool' },
			{ key: 'badgeMinSeconds', label: '红点最短保留（秒）', note: '回前台后多久消失', kind: 'number', min: 0, max: 120, fallback: 2 },
			{ key: 'coalesceSeconds', label: '合并窗口（秒）', note: '多个完成合成一条', kind: 'number', min: 0, max: 30, fallback: 3 },
			{ key: 'badgeMaxMinutes', label: '红点最长保留（分钟）', note: '一直不回应用时的兜底', kind: 'number', min: 5, max: 1440, fallback: 720 },
			{ key: 'pollSeconds', label: '前台检查间隔（秒）', note: '回应用后多久发现', kind: 'number', min: 1, max: 10, fallback: 2 },
			{ key: 'notifyOnWorkflowEnd', label: '工作流结束也提醒', note: '整条 workflow 跑完', kind: 'bool' },
			{
				key: 'soundName',
				label: '提示音',
				note: 'Windows 系统音',
				kind: 'select',
				options: ['Reminder', 'Default', 'IM', 'Mail', '无'],
			},
		];
		// values = 服务端已保存的值；draft = 面板里改过、还没点保存的值。
		var settingsPanel = {
			open: false,
			loading: false,
			saving: '',
			error: '',
			values: null,
			draft: {},
			savedAt: 0,
		};
		// 面板贴着侧栏按钮弹出：打开时量一次按钮位置，算出左下角锚点。
		// 用户 2026-11-05：“最好不要在右侧，要放在旁边”。
		var settingsAnchor = { left: 12, bottom: 64 };
		var settingsListeners = new Set();
		function notifySettings() {
			settingsListeners.forEach(function (fn) {
				try {
					fn();
				} catch (error) {}
			});
		}
		function subscribeSettings(fn) {
			settingsListeners.add(fn);
			return function () {
				settingsListeners.delete(fn);
			};
		}
		function getSettingsPanel() {
			return settingsPanel;
		}
		function setSettingsPanel(patch) {
			settingsPanel = Object.assign({}, settingsPanel, patch);
			notifySettings();
		}
		function loadSettings(force) {
			if (settingsPanel.loading || (settingsPanel.values && !force)) return;
			setSettingsPanel({ loading: true, error: '' });
			try {
				fetch('/dsh-alert-settings', { credentials: 'same-origin' })
					.then(function (res) {
						if (!res.ok) throw new Error('HTTP ' + res.status);
						return res.json();
					})
					.then(function (data) {
						setSettingsPanel({ loading: false, values: data && data.value ? data.value : null });
					})
					.catch(function (error) {
						setSettingsPanel({ loading: false, error: '读不到设置：' + String(error && error.message ? error.message : error) });
					});
			} catch (error) {
				setSettingsPanel({ loading: false, error: '读不到设置' });
			}
		}
		/** 这一项在界面上的当前值：草稿优先，其次服务端值，最后字段默认。 */
		function effectiveValue(field, state) {
			var values = (state && state.values) || {};
			var draft = (state && state.draft) || {};
			if (draft[field.key] !== undefined) return draft[field.key];
			var raw = values[field.key];
			if (raw !== undefined && raw !== null) return raw;
			if (field.kind === 'bool') return true;
			if (field.kind === 'select') return (field.options || [''])[0];
			return field.fallback ?? 0;
		}
		/** 有没有没保存的改动。 */
		function hasDirty() {
			return Object.keys(settingsPanel.draft).length > 0;
		}
		/** 改草稿，不落盘（用户 2026-11-05：要一个保存按钮）。 */
		function setDraft(key, value) {
			var draft = Object.assign({}, settingsPanel.draft);
			draft[key] = value;
			setSettingsPanel({ draft: draft, error: '' });
		}
		/** 恢复默认：把草稿整体设成默认值（仍要点保存才生效）。 */
		function restoreDefaults() {
			var draft = {};
			SETTINGS_FIELDS.forEach(function (field) {
				if (field.kind === 'bool') draft[field.key] = true;
				else if (field.kind === 'select') draft[field.key] = (field.options || [''])[0];
				else draft[field.key] = field.fallback ?? 0;
			});
			setSettingsPanel({ draft: draft, error: '', savedAt: 0 });
		}
		/** 保存：把草稿一次性写回宿主。 */
		function saveDraft() {
			var patch = Object.assign({}, settingsPanel.draft);
			if (Object.keys(patch).length === 0) return;
			setSettingsPanel({ saving: 'all', error: '' });
			try {
				var url = '/dsh-alert-settings?patch=' + encodeURIComponent(JSON.stringify(patch));
				fetch(url, { credentials: 'same-origin' })
					.then(function (res) {
						if (!res.ok) throw new Error('HTTP ' + res.status);
						return res.json();
					})
					.then(function (data) {
						setSettingsPanel({
							saving: '',
							draft: {},
							savedAt: Date.now(),
							values: data && data.value ? data.value : settingsPanel.values,
						});
					})
					.catch(function (error) {
						setSettingsPanel({ saving: '', error: '没存上：' + String(error && error.message ? error.message : error) });
					});
			} catch (error) {
				setSettingsPanel({ saving: '', error: '没存上' });
			}
		}
		function toggleSettingsPanel() {
			var open = !settingsPanel.open;
			if (open) {
				measureSettingsAnchor();
				loadSettings(false);
			}
			setSettingsPanel({ open: open });
		}
		/** 量一次侧栏按钮的位置，面板好在它旁边弹出。 */
		function measureSettingsAnchor() {
			try {
				var toggle = document.querySelector('[data-alert-settings-toggle]');
				if (!toggle || typeof toggle.getBoundingClientRect !== 'function') return;
				var rect = toggle.getBoundingClientRect();
				var viewport = typeof window === 'undefined' ? 900 : window.innerHeight;
				settingsAnchor = {
					left: Math.max(8, Math.round(rect.left)),
					bottom: Math.max(8, Math.round(viewport - rect.top + 8)),
				};
			} catch (error) {}
		}
		//#endregion

		var ENABLE_IN_APP_HISTORY = false;

/** 交付卡片条开关：用户 2026-10-25 要求改用原生文件卡片，故关闭。 */
var ENABLE_DELIVERY_BAR = false;

var inject = ['slots'];

		function apply(ctx) {
			// 历史记录先读出来，面板打开时即可看到上次的记录。
			loadHistory();
			ctx.effect(function () {
				armUnlock(window);
				// 页面获得焦点/重新可见时，直接请求宿主清掉任务栏角标。
				// 用户 2026-10-29：只靠宿主每 2 秒探测 + 1.5 秒最短保留，会留下几秒窗口，
				// 他在这段时间里看到红点还没消失。页面自己最清楚焦点，命中即清。
				var askHostClear = function () {
					try {
						fetch('/dsh-alert-clear', { credentials: 'same-origin' });
					} catch (error) {}
				};
				var onFocus = function () {
					markSeen();
					askHostClear();
				};
				var onVisibility = function () {
					if (!isBackground()) {
						markSeen();
						askHostClear();
					}
				};
				var onBlur = function () {};
				window.addEventListener('focus', onFocus);
				window.addEventListener('blur', onBlur);
				window.document.addEventListener('visibilitychange', onVisibility);
				var disposeSubscribe = subscribe(function () {
					renderToasts();
					renderBadge();
				});
				// 固定层与角标在插件激活时就挂上，不必等 React 渲染到本插件的组件。
				mountToasts();
				if (prefs.badge) mountBadge();
				return function () {
					window.removeEventListener('focus', onFocus);
					window.removeEventListener('blur', onBlur);
					window.document.removeEventListener('visibilitychange', onVisibility);
					disposeSubscribe();
					stopTitle();
					if (toastHost !== null) {
						if (toastHost.parentNode !== null) toastHost.parentNode.removeChild(toastHost);
						toastHost = null;
					}
					if (badgeHost !== null) {
						if (badgeHost.parentNode !== null) badgeHost.parentNode.removeChild(badgeHost);
						badgeHost = null;
					}
				};
			}, '提醒增强：焦点监听与固定层');

			// 按需自检：地址后加 ?alertTest=1 打开一次，会依次播放三档提示音并弹出三条示例提醒条。
			// 只用于人工验收“到底响不响”，平时不触发。
			ctx.effect(function () {
				var flag = null;
				try {
					flag = new window.URLSearchParams(String(window.location.search ?? '')).get('alertTest');
				} catch (error) {
					flag = null;
				}
				if (flag === null || flag === undefined || flag === '') return function () {};
				forcedBackground = true;
				try {
					console.log('[提醒增强] 已加载，自检模式启动。');
				} catch (error) {}
				runSelfTest(true);
				return function () {
					forcedBackground = null;
				};
			}, '提醒增强：按需自检');

			ctx.slots.inject('shell.overlay', function () {
				return ctx.slots.register(
					{ name: 'shell.overlay', id: 'alert-notify-settings-panel', order: 44 },
					SettingsPanel,
				);
			});
			ctx.slots.inject('sidebar.footer.action', function () {
				return ctx.slots.register(
					{ name: 'sidebar.footer.action', id: 'alert-notify-settings', order: 20 },
					SettingsButton,
				);
			});
			ctx.slots.inject('shell.overlay', function () {
				return ctx.slots.register(
					{ name: 'shell.overlay', id: 'alert-notify-layer', order: 40 },
					AlertLayer,
				);
			});
			ctx.slots.inject('shell.overlay', function () {
				return ctx.slots.register(
					{ name: 'shell.overlay', id: 'alert-notify-monitor', order: 41 },
					AlertMonitor,
				);
			});
			// 交付卡片条默认关闭（用户 2026-10-25 第二轮表态：“不要这种，要的是原生文件卡片”）。
			// 它做的是“路径小卡片”，不是原生交付卡片；原生卡片由回复里的挂载工具生成，
			// 全局指令第 1 节已改为“一律挂卡片、不列路径文字”。代码保留，置 true 可恢复。
			if (ENABLE_DELIVERY_BAR) {
				ctx.slots.inject('shell.overlay', function () {
					return ctx.slots.register(
						{ name: 'shell.overlay', id: 'alert-notify-delivery', order: 43 },
						DeliveryCards,
					);
				});
			}
			// 侧栏折叠角标停用（用户 2026-10-18）：DSH 0.2.1 起，官方
			// dsh-client-ui-settings-general 已占用 sidebar.toggle.badge 这个 single 槽位，
			// 再注册一次会在前端插件流里抛 single slot 异常（只影响前端，不涉及宿主服务）。
			// 要恢复角标，改成 DOM 挂载，不要再抢这个槽位。
			// 界面内“提醒历史”抽屉已停用（用户 2026-10-18：改用系统通知，
			// 历史交给 Windows 通知中心）。代码保留在文件里，把 ENABLE_IN_APP_HISTORY
			// 改成 true 即可恢复这两个入口。
			if (ENABLE_IN_APP_HISTORY) {
				ctx.slots.inject('shell.overlay', function () {
					return ctx.slots.register(
						{ name: 'shell.overlay', id: 'alert-notify-history', order: 42 },
						HistoryPanel,
					);
				});
				ctx.slots.inject('sidebar.footer.action', function () {
					return ctx.slots.register(
						{ name: 'sidebar.footer.action', id: 'alert-notify-history-entry', order: 30 },
						HistoryButton,
					);
				});
			}
			// 输入框工具行不再放任何按钮（用户 2026-10-16 指定：关掉“测试提醒”与“提醒音”两个框）。
			// 自检仍可用：地址后加 ?alertTest=1；提示音开关仍可用：?alertSound=1 / ?alertSound=0。
			// 提示音默认关闭，因此去掉按钮后不会再响。
		}

		//#endregion

		//#region 导出

		// 供离线自测使用：不带浏览器也能验证状态迁移判定与提醒入列。
		if (testSink !== null) {
			testSink.__test = {
				isBackground: isBackground,
				clip: clip,
				computeAlerts: computeAlerts,
				parsePrefs: parsePrefs,
				titleFlip: titleFlip,
				state: {
					getAlerts: function () {
						return alerts;
					},
					getUnread: function () {
						return unread;
					},
					reset: function () {
						alerts = [];
						unread = 0;
						stopTitle();
					},
					setBackground: function (value) {
						forcedBackground = value;
					},
				},
			};
		}

		return {
			inject: inject,
			apply: apply,
		};
	},
});

/** 自测脚本在 Node 里先设好这个全局，再执行本文件即可拿到 __test。 */
var __dshTestSink = (typeof globalThis !== 'undefined' && globalThis.__DSH_ALERT_TEST__) || null;
