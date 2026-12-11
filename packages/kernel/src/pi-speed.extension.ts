// pi-speed.extension.ts —— wa-pi 内置「生成速度」扩展。
//
// 用途：在状态栏显示生成速度与首字延迟（如 `🚶 ~48 tok/s · TTFT 0.9s`）。
//
// 口径（2026-12-12 修正：思考必须计入，上一版把 thinking 排除了，错）：
// - **思考 / 正文 / 工具参数全部计入**（都是模型的 output token），只有工具**执行**时间排除。
// - 结束值 = 段内平均（首个 delta → 最后 delta，扣除工具执行）：长思考轮次如实显示
//   思考速度（可能是个位数，那就是真实的思考吞吐）；不会再用 usage 反推制造 3764。
// - 流式值 = 最近 1s 窗口（反映当下速度）+ >999 封顶。
// - TTFT 从用户消息计到首个任意 delta（含思考）。
// - 纯估算（中文 1 字≈1 token，其余 1/3.2）；不再用 usage 反推系数（usage 含未流式化的
//   思考 token，除正文时间必然失真）。
//
// 显示链路：ctx.ui.setStatus("waSpeed", text) → kernel rpc-client 桥为 extension_status
// → 前端 ExtStatusBar（AnsiText 渲染 truecolor，圆点取首个色码）。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ── 估算 ────────────────────────────────────────────────

/** 中日韩统一表意文字 + 假名 + 谚文：这些字符按「1 字 ≈ 1 token」计。 */
function isCjk(codePoint: number): boolean {
	return (
		(codePoint >= 0x3400 && codePoint <= 0x4dbf) || // 扩展 A
		(codePoint >= 0x4e00 && codePoint <= 0x9fff) || // 基本区
		(codePoint >= 0xf900 && codePoint <= 0xfaff) || // 兼容表意
		(codePoint >= 0x3040 && codePoint <= 0x30ff) || // 平假名/片假名
		(codePoint >= 0xac00 && codePoint <= 0xd7af) // 谚文
	);
}

/**
 * 估算一段正文的 token 数。
 * 中文按字计，其余非空白字符按 1/3.2 token 折算（英文/代码的经验均值）。
 */
export function estimateTokens(text: string): number {
	if (!text) return 0;
	let cjk = 0;
	let other = 0;
	for (const ch of text) {
		if (/\s/.test(ch)) continue;
		if (isCjk(ch.codePointAt(0)!)) cjk++;
		else other++;
	}
	return cjk + other / 3.2;
}

// ── 颜色分档（红→橙→黄→蓝→绿→青→深绿，慢到快） ─────────

export interface SpeedTier {
	/** 档位名（中文，用于无障碍与测试） */
	name: string;
	/** 该档最小 TPS（含） */
	min: number;
	/** 前景色（truecolor hex） */
	color: string;
	/** 状态栏 icon */
	icon: string;
}

export const SPEED_TIERS: readonly SpeedTier[] = [
	{ name: "红", min: 0, color: "#ef4444", icon: "🐌" },
	{ name: "橙", min: 15, color: "#fb923c", icon: "🚶" },
	{ name: "黄", min: 30, color: "#fbbf24", icon: "🏃" },
	{ name: "蓝", min: 50, color: "#60a5fa", icon: "🚴" },
	{ name: "绿", min: 80, color: "#4ade80", icon: "🚗" },
	{ name: "青", min: 120, color: "#22d3ee", icon: "🚄" },
	{ name: "深绿", min: 200, color: "#16a34a", icon: "🚀" },
];

/** 按 TPS 选档；低于第一档最小值回落到第一档。 */
export function pickTier(tps: number): SpeedTier {
	let tier = SPEED_TIERS[0]!;
	for (const t of SPEED_TIERS) {
		if (tps >= t.min) tier = t;
	}
	return tier;
}

// ── 追踪器 ──────────────────────────────────────────────

export type DeltaKind = "text" | "thinking" | "toolcall";

export interface SpeedSnapshot {
	/** 当前正文速度（token/s，估算） */
	tps: number;
	/** 恒为 true：纯估算口径（文案带 ~） */
	estimated: boolean;
	/** 首字延迟（ms），整轮首个任意 delta 时确定；无用户消息时不填 */
	ttftMs: number | null;
}

/** 统计窗口：最近 1s 内的正文增量。 */
const WINDOW_MS = 1000;
/** 最小时间跨度：仅防除零；突发爆高由 MAX_DISPLAY_TPS 封顶兜底。 */
const MIN_SPAN_MS = 100;
/** 显示上限：超过即显示 >999，避免「几千 tok/s」这类无意义读数。 */
export const MAX_DISPLAY_TPS = 999;
/** 窗口事件保留上限（防止长会话内存膨胀）。 */
const MAX_EVENTS = 4096;

/**
 * 单轮正文速度追踪器。
 *
 * 生命周期：
 *   onUserMessage → onAssistantStart → onDelta(text/thinking/toolcall)* → onMessageEnd
 * 规则：
 * - 只有 text 计入 token 与时间；thinking / toolcall / 工具执行一律暂停（不计时、不计数）。
 * - TTFT 在整轮第一个任意 delta 时确定一次。
 */
export class SpeedTracker {
	private readonly _now: () => number;
	private userAt = 0;
	private ttftMs: number | null = null;
	private firstDeltaAt = 0;
	private lastDeltaAt = 0;
	private pausedAt = 0;
	private pausedMs = 0;
	private started = false;
	private ended = false;
	private interrupted = false;
	private events: Array<{ t: number; n: number }> = [];

	constructor(opts: { now?: () => number } = {}) {
		this._now = opts.now ?? Date.now;
	}

	/** 用户发来新消息：开始新一轮。 */
	onUserMessage(): void {
		this.userAt = this._now();
		this.ttftMs = null;
		this.firstDeltaAt = 0;
		this.lastDeltaAt = 0;
		this.pausedAt = 0;
		this.pausedMs = 0;
		this.started = false;
		this.ended = false;
		this.interrupted = false;
		this.events = [];
	}

	/** 新的 assistant 消息开始（工具循环后是新的一段）：重置段内计时，保留整轮 TTFT。 */
	onAssistantStart(): void {
		if (this.interrupted) return;
		this.firstDeltaAt = 0;
		this.lastDeltaAt = 0;
		this.pausedAt = 0;
		// 注意：不清 pausedMs——思考/工具属于整轮，供结束窗口判断
		this.started = false;
		this.ended = false;
		this.events = [];
	}

	/**
	 * 收到一个流式增量。**思考、正文、工具参数全部计入**速度统计
	 * （它们都是模型的 output token）；只有工具**执行**时间被排除（onToolEnd 暂停）。
	 */
	onDelta(kind: DeltaKind, text: string): void {
		if (this.interrupted) return;
		const now = this._now();

		// TTFT：整轮第一个任意 delta（含思考）确定一次
		if (this.ttftMs === null && this.userAt > 0) {
			this.ttftMs = Math.max(now - this.userAt, 0);
		}

		// 从工具执行中恢复：把暂停时长累计进排除项
		if (this.pausedAt > 0) {
			this.pausedMs += now - this.pausedAt;
			this.pausedAt = 0;
		}
		if (!this.started) {
			this.started = true;
			this.firstDeltaAt = now;
		}
		this.lastDeltaAt = now;
		void kind; // 三类 delta 同口径：思考/正文/工具参数都算 output token
		const n = estimateTokens(text);
		if (n > 0) {
			this.events.push({ t: now, n });
			if (this.events.length > MAX_EVENTS) {
				this.events.splice(0, this.events.length - MAX_EVENTS);
			}
		}
	}

	/** 工具调用结束：暂停计时（工具执行时间不算正文速度）。 */
	onToolEnd(): void {
		if (this.interrupted || !this.started) return;
		if (this.pausedAt === 0) this.pausedAt = this._now();
	}

	/** 当前 assistant 消息结束：定格最后窗口值。 */
	onMessageEnd(): void {
		if (this.interrupted) return;
		this.ended = true;
		// 思考/工具进行中结束时也暂停，避免把等待时间算进最后窗口
		if (this.pausedAt > 0) {
			this.pausedMs += this._now() - this.pausedAt;
			this.pausedAt = 0;
		}
	}

	/** 中断（用户 Esc / 报错）：清空，避免状态栏残留上一轮速度。 */
	onInterrupt(): void {
		this.interrupted = true;
		this.started = false;
		this.ended = false;
		this.events = [];
	}

	/** 当前快照；没有可显示的数据时返回 null。 */
	snapshot(): SpeedSnapshot | null {
		if (this.interrupted) return null;
		// 有 TTFT（思考/工具已开始）但还没有正文时也返回快照，供 UI 显示「思考中」
		if (!this.started && !this.ended && this.ttftMs === null) return null;

		// 结束值：段内平均（首个 delta → 最后 delta，排除工具执行）——
		// 思考 token 计入，长思考轮次会如实显示思考速度；
		// 流式值：最近 1s 窗口，反映当下速度。
		const isEnd = this.ended;
		const endAt = isEnd ? this.lastDeltaAt : this._now();
		const startAt = isEnd
			? this.firstDeltaAt
			: Math.max(this.firstDeltaAt, endAt - WINDOW_MS);
		let n = 0;
		for (const e of this.events) {
			if (e.t >= startAt) n += e.n;
		}
		const span = Math.max(
			endAt - startAt - (isEnd ? this.pausedMs : 0),
			MIN_SPAN_MS,
		);
		return {
			tps: (n * 1000) / span,
			estimated: true,
			ttftMs: this.ttftMs,
		};
	}
}

// ── 渲染 ────────────────────────────────────────────────

/** truecolor 前景色包裹。AnsiText 已支持 16/256/truecolor。 */
export function colorize(text: string, hex: string): string {
	const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
	if (!m) return text;
	const r = parseInt(m[1]!, 16);
	const g = parseInt(m[2]!, 16);
	const b = parseInt(m[3]!, 16);
	return `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`;
}

/** 状态栏文案：`🚶 ~48 tok/s · TTFT 0.9s`（延迟统一用秒、保留 1 位小数）。 */
export function formatStatus(snapshot: SpeedSnapshot): string {
	const ttftText =
		snapshot.ttftMs != null
			? ` · TTFT ${(Math.max(0, snapshot.ttftMs) / 1000).toFixed(1)}s`
			: "";
	// 还没有正文（思考/工具参数阶段）：不报速度，只报首字延迟，避免「思考中 6 tok/s」的奇怪读数
	if (snapshot.tps <= 0) {
		return `💭 ${colorize("Thinking", "#9ca3af")}${ttftText}`;
	}
	const tier = pickTier(snapshot.tps);
	const tps = Math.max(0, Math.round(snapshot.tps));
	const shown =
		tps > MAX_DISPLAY_TPS
			? `>${MAX_DISPLAY_TPS}`
			: `${snapshot.estimated ? "~" : ""}${tps}`;
	const value = `${shown} tok/s`;
	return `${tier.icon} ${colorize(value, tier.color)}${ttftText}`;
}

// ── 扩展入口 ────────────────────────────────────────────

const STATUS_KEY = "waSpeed";
/** 状态栏刷新节流：每 delta 都 setStatus 会造成抖动。 */
const UPDATE_INTERVAL_MS = 100;

interface RuntimeState {
	trackers: Map<string, SpeedTracker>;
	lastUpdate: Map<string, number>;
}

function sessionKey(ctx: ExtensionContext): string {
	// ExtensionContext 在 pi 各版本间的会话标识字段名不完全一致；取第一个可用的。
	const anyCtx = ctx as unknown as {
		sessionId?: string;
		session?: { id?: string };
	};
	return anyCtx.sessionId ?? anyCtx.session?.id ?? "default";
}

export default function piSpeedExtension(pi: ExtensionAPI): void {
	const state: RuntimeState = {
		trackers: new Map(),
		lastUpdate: new Map(),
	};

	const trackerFor = (ctx: ExtensionContext): SpeedTracker => {
		const key = sessionKey(ctx);
		let t = state.trackers.get(key);
		if (!t) {
			t = new SpeedTracker();
			state.trackers.set(key, t);
		}
		return t;
	};

	const publish = (ctx: ExtensionContext, force = false): void => {
		const key = sessionKey(ctx);
		const tracker = trackerFor(ctx);
		const now = Date.now();
		const last = state.lastUpdate.get(key) ?? 0;
		if (!force && now - last < UPDATE_INTERVAL_MS) return;
		state.lastUpdate.set(key, now);

		const snap = tracker.snapshot();
		if (!snap) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		ctx.ui.setStatus(STATUS_KEY, formatStatus(snap));
	};

	pi.on("message_start", (event, ctx) => {
		const role = (event.message as { role?: string } | undefined)?.role;
		if (role === "user") {
			trackerFor(ctx).onUserMessage();
			return;
		}
		if (role === "assistant") {
			trackerFor(ctx).onAssistantStart();
		}
	});

	pi.on("message_update", (event, ctx) => {
		const ev = event.assistantMessageEvent;
		const type = ev?.type;
		const tracker = trackerFor(ctx);
		if (type === "text_delta") {
			tracker.onDelta("text", ev.delta ?? "");
			publish(ctx);
			return;
		}
		if (type === "thinking_delta") {
			tracker.onDelta("thinking", ev.delta ?? "");
			publish(ctx);
			return;
		}
		if (type === "toolcall_delta") {
			tracker.onDelta("toolcall", ev.delta ?? "");
			publish(ctx);
			return;
		}
		if (type === "toolcall_end") {
			tracker.onToolEnd();
		}
	});

	pi.on("message_end", (event, ctx) => {
		const msg = event.message as { role?: string } | undefined;
		if (msg?.role !== "assistant") return;
		trackerFor(ctx).onMessageEnd();
		publish(ctx, true);
	});

	pi.on("agent_end", (_event, ctx) => {
		// 一轮结束（含工具循环）：确保最后一段的窗口值定格显示
		publish(ctx, true);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const key = sessionKey(ctx);
		state.trackers.delete(key);
		state.lastUpdate.delete(key);
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});
}
