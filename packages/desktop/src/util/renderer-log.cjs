// renderer-log.cjs — 渲染进程日志转发的限流闸门（纯函数，便于单测）。
//
// 背景：主窗口 webContents 的 console-message 会带出渲染进程的 console.error/warn
// （含未捕获异常与未处理 Promise 拒绝）。某段代码异常循环时可能每秒刷出成千条，
// 而 desktop.log 是 10MB 单文件 FIFO，会直接把有用历史挤掉。
//
// 语义：每秒最多放行 maxPerSec 条；超出计数丢弃，窗口切换时把「上一秒丢了多少」
// 随下一条放行消息带回，避免静默丢日志。

/**
 * 创建限流闸门。
 * @param {object} [opts]
 * @param {number} [opts.maxPerSec] 每秒最大放行条数
 * @returns {{take: (now?: number) => {allowed: boolean, flushedDropped: number}}}
 */
function createRateGate({ maxPerSec = 30 } = {}) {
	let windowAt = 0;
	let count = 0;
	let dropped = 0;
	return {
		/**
		 * 取一次许可。
		 * @param {number} [now] 当前时刻（ms），测试注入
		 * @returns {{allowed: boolean, flushedDropped: number}}
		 *   allowed=false 表示本条被丢弃（已计入 dropped）；
		 *   flushedDropped>0 表示上一个窗口有 N 条被丢弃，调用方应把这条数补记进日志。
		 */
		take(now = Date.now()) {
			let flushedDropped = 0;
			if (now - windowAt >= 1000) {
				flushedDropped = dropped;
				windowAt = now;
				count = 0;
				dropped = 0;
			}
			if (count >= maxPerSec) {
				dropped += 1;
				return { allowed: false, flushedDropped: 0 };
			}
			count += 1;
			return { allowed: true, flushedDropped };
		},
	};
}

module.exports = { createRateGate };
