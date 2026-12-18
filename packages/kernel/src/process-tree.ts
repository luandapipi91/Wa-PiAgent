// process-tree.ts — 子进程树回收
//
// 背景（2026-12-18 Windows 进程残留排查）：
// 每个 pi 会话（主会话 / 子代理 / 扩展探测）启动后都会按 mcp.json 拉起一整套 stdio
// MCP server（dbx-mcp、node、python、agent-browser… 实测每会话 15+ 个进程）。这些
// server 是 pi 的子进程；pi 退出时的 stdin EOF 兜底只保证 pi 本体退出，对孙进程不能
// 指望（不读 stdin、或 daemon 型 server 会一直留着）。
//
// Windows 上 `proc.kill()` 落到 TerminateProcess，只结束目标进程本身——单杀 pi 之后
// 整棵 MCP 子进程树成为无人回收的孤儿，多开几个会话/子代理就累积几十个进程（低配机
// 越来越卡）。因此 Windows 上终止带子树的进程（pi 会话、MCP 探测、`pi mcp list`）必须用
// `taskkill /PID <pid> /T /F` 连整棵树一起杀。
import { spawn } from "node:child_process";

/** 杀进程树命令（纯函数，便于单测按平台断言）。只有 win32 用命令杀树；其余平台走信号。 */
export function killTreeCommand(pid: number): { file: string; args: string[] } {
	return { file: "taskkill", args: ["/PID", String(pid), "/T", "/F"] };
}

/**
 * 杀进程树（非阻塞发令，不等待 taskkill 结束）：
 * - win32：`taskkill /PID <pid> /T /F`，连整棵子孙树一起回收；
 * - POSIX：优先杀进程组（`kill(-pid)`，要求 pid 是 detached 的进程组 leader），
 *   没有这个组（未 detached / 已回收）时回退单杀。调用方仍需自行处理退出等待/兜底。
 *
 * 失败（进程已退出、权限不足、taskkill 起不来）静默忽略：各调用方都有探活/超时兜底。
 */
export function killProcessTree(pid: number): void {
	if (process.platform === "win32") {
		const { file, args } = killTreeCommand(pid);
		try {
			// spawn 失败走 error 事件（无监听器会抛未捕获异常），必须挂空监听兜住
			spawn(file, args, { stdio: "ignore", windowsHide: true }).on("error", () => {});
		} catch {
			/* taskkill 起不来：调用方还有单杀/超时兜底 */
		}
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// 进程已退出
		}
	}
}
