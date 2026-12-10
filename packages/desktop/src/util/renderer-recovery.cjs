// renderer-recovery.cjs — 渲染进程崩溃后的处置决策（纯函数，便于单测）。
//
// 背景（2026-12-10 主窗口白屏事故）：渲染进程 native 崩溃后窗口内容整块消失，
// 原实现只记一行日志，用户只能退出重开。这里把「自动重载 / 展示崩溃提示页」的判定
// 抽出来，main.cjs 只负责执行动作，判定本身可单测。
//
// 规则：
//  ① 只有「重载可能救回来」的 reason 才自动重载（launch-failed / integrity-failure
//     重载注定失败，直接进提示页）；
//  ② 同一时间窗（默认 60s）内最多自动重载 maxAutoReloads 次（默认 1 次）——
//     连续崩溃说明重载救不回来，继续重载只会变成崩溃循环。

/** 重载有可能恢复的 render-process-gone reason（Electron 定义）。 */
const RELOADABLE_REASONS = new Set(["crashed", "oom", "killed"]);

/**
 * 决定这次崩溃怎么处置。
 * @param {object} input
 * @param {string} input.reason render-process-gone 的 reason
 * @param {number[]} [input.crashTimes] 已有的崩溃时刻（ms），会被就地过滤到窗口内
 * @param {number} [input.now] 当前时刻（ms），测试注入
 * @param {number} [input.windowMs] 时间窗
 * @param {number} [input.maxAutoReloads] 窗口内允许的自动重载次数
 * @returns {{action: "reload"|"crash-page", crashTimes: number[], count: number}}
 *   action: reload = 自动重载界面；crash-page = 展示崩溃提示页
 *   crashTimes: 过滤并追加本次时刻后的列表（供下次调用）
 *   count: 本时间窗内的崩溃次数（含本次）
 */
function decideRendererRecovery({
	reason,
	crashTimes = [],
	now = Date.now(),
	windowMs = 60_000,
	maxAutoReloads = 1,
} = {}) {
	const recent = crashTimes.filter((t) => now - t < windowMs);
	recent.push(now);
	const reloadable = RELOADABLE_REASONS.has(String(reason || ""));
	const action =
		reloadable && recent.length <= maxAutoReloads ? "reload" : "crash-page";
	return { action, crashTimes: recent, count: recent.length };
}

module.exports = { decideRendererRecovery, RELOADABLE_REASONS };
