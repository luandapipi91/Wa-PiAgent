// MCP 超时终止的进程树回收测试（2026-12-18 框架性修复）：
//   `pi mcp list`（McpAdmin）与 `pi mcp login`（McpLoginRunner）都会真连/加载 mcp.json 里
//   的全部 stdio MCP server —— 它们都是 pi 的子进程。原来超时/宽限终止只 proc.kill() 单杀
//   pi 本体（Windows 上 = TerminateProcess），它拉起的 server 子树成了无人回收的孤儿。
//   修复后 win32 走 taskkill /T /F 连树一起回收。
//
// 真实子进程（仅 win32）：假 pi 自身常驻并再起一个常驻子进程（模拟 MCP server）；
// 超时终止后断言「pi 与子进程都死了」。
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpAdmin } from "../src/mcp-admin";
import { McpLoginRunner } from "../src/mcp-login";

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function waitDead(pid: number, ms = 4000): Promise<boolean> {
	const until = Date.now() + ms;
	while (alive(pid) && Date.now() < until) await Bun.sleep(50);
	return !alive(pid);
}

async function waitFile(path: string, ms = 5000): Promise<boolean> {
	const until = Date.now() + ms;
	while (!existsSync(path) && Date.now() < until) await Bun.sleep(50);
	return existsSync(path);
}

function forceKillTree(pid: number): void {
	if (pid <= 0 || !alive(pid)) return;
	try {
		if (process.platform === "win32") {
			spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
		} else {
			process.kill(pid, "SIGKILL");
		}
	} catch {
		/* 已退出 */
	}
}

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
	const d = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(d);
	return d;
};

afterEach(() => {
	delete process.env.MCP_LOGIN_TEST_MODE;
	delete process.env.MCP_LOGIN_CHILD_PID_FILE;
	delete process.env.MCP_ADMIN_CHILD_PID_FILE;
	while (dirs.length > 0) {
		try {
			rmSync(dirs.pop()!, { recursive: true, force: true });
		} catch {
			/* 已清理 */
		}
	}
});

/** 假 `pi mcp list`：起一个常驻子进程（模拟 MCP server）、写 pid 到文件，然后卡住不退出 */
const FAKE_LIST_TREE_PI = `
import { writeFileSync } from "node:fs";
const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
  stdin: "ignore", stdout: "ignore", stderr: "ignore",
});
writeFileSync(process.env.MCP_ADMIN_CHILD_PID_FILE!, String(child.pid));
setInterval(() => {}, 1000);
`;

describe("MCP 超时终止：Windows 连子进程树一起回收", () => {
	test.skipIf(process.platform !== "win32")(
		"McpAdmin.list 超时截断：pi 与它拉起的 MCP 子进程都被杀掉",
		async () => {
			const dir = tempDir("wa-pi-admin-tree-");
			const script = join(dir, "fake-tree-pi.ts");
			const pidFile = join(dir, "mcp-child.pid");
			writeFileSync(script, FAKE_LIST_TREE_PI, "utf8");
			process.env.MCP_ADMIN_CHILD_PID_FILE = pidFile;

			const admin = new McpAdmin({
				runtime: process.execPath,
				cliPath: script,
				agentDir: dir,
				cwd: dir,
				timeoutMs: 800,
			});
			let childPid = 0;
			try {
				const startedAt = Date.now();
				const res = await admin.list();
				expect(res.commandFailed).toBe(true);
				expect(Date.now() - startedAt).toBeLessThan(5000);
				expect(await waitFile(pidFile)).toBe(true);
				childPid = Number(readFileSync(pidFile, "utf8"));
				expect(childPid).toBeGreaterThan(0);
				expect(await waitDead(childPid)).toBe(true);
			} finally {
				forceKillTree(childPid);
			}
		},
		20000,
	);

	test.skipIf(process.platform !== "win32")(
		"McpLoginRunner 宽限终止：pi 与它拉起的 MCP 子进程都被杀掉",
		async () => {
			const dir = tempDir("wa-pi-login-tree-");
			const script = join(dir, "fake-mcp-login-pi.ts");
			const pidFile = join(dir, "mcp-child.pid");
			// 复用既有假 pi（hang 模式：设 MCP_LOGIN_CHILD_PID_FILE 时会再起一个常驻子进程）
			writeFileSync(
				script,
				readFileSync(join(import.meta.dir, "fixtures", "fake-mcp-login-pi.ts"), "utf8"),
				"utf8",
			);
			process.env.MCP_LOGIN_TEST_MODE = "hang";
			process.env.MCP_LOGIN_CHILD_PID_FILE = pidFile;

			const admin = new McpAdmin({
				runtime: process.execPath,
				cliPath: script,
				agentDir: dir,
				cwd: dir,
			});
			const runner = new McpLoginRunner(admin, {
				runtime: process.execPath,
				cliPath: script,
				agentDir: dir,
				cwd: dir,
				killGraceSec: 0.2,
			});
			let childPid = 0;
			try {
				const startedAt = Date.now();
				const res = await runner.run({ server: "srv", timeoutSec: 0.2, onLine: () => {} });
				expect(res.ok).toBe(false);
				expect(Date.now() - startedAt).toBeLessThan(8000);
				expect(await waitFile(pidFile)).toBe(true);
				childPid = Number(readFileSync(pidFile, "utf8"));
				expect(childPid).toBeGreaterThan(0);
				expect(await waitDead(childPid)).toBe(true);
			} finally {
				forceKillTree(childPid);
			}
		},
		20000,
	);
});
