// RpcClient.dispose 的进程树回收测试（2026-12-18 框架性修复）：
//   每个 pi 会话（主会话 / 子代理 / extension-probe）背后是一个 `pi --mode rpc` 子进程，
//   它启动后会把 mcp.json 里全部 stdio MCP server 拉起来（都是 pi 的子进程）。
//   Windows 上原来的 dispose 只是 proc.kill()（TerminateProcess 单杀 pi 本体）——
//   MCP 子进程树只能指望「自己读 stdin EOF 退出」。修复后 win32 走进程树终止。
//
// 两层：
//   1. 注入 fake subprocess + killTreeFn：锁住「win32 走树杀、非 win32 保持信号单杀」的分支；
//   2. 真实子进程（win32）：fake pi 起一个常驻子进程（模拟 MCP server）→ dispose() 后
//      父与子都被回收（只杀 pi 本体时子进程会存活——本修复要堵的回归）。
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcClient } from "../src/rpc-client";

const platformDesc = Object.getOwnPropertyDescriptor(process, "platform");

afterEach(() => {
	if (platformDesc) Object.defineProperty(process, "platform", platformDesc);
});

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

/** 造一个 Bun.Subprocess 形状的假进程（只实现 RpcClient.start/dispose 用到的面） */
function fakeSubprocess(pid: number) {
	let resolveExited!: (code: number) => void;
	const exited = new Promise<number>((resolve) => {
		resolveExited = resolve;
	});
	const body = () => new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
	const kills: Array<string | undefined> = [];
	const proc: any = {
		pid,
		stdout: body(),
		stderr: body(),
		exited,
		exitCode: null as number | null,
		signalCode: null,
		kill: (signal?: string) => {
			kills.push(signal);
			proc.exitCode = 0;
			resolveExited(0);
		},
	};
	return {
		proc,
		kills,
		finishExited: () => {
			proc.exitCode = 0;
			resolveExited(0);
		},
	};
}

function newClient(proc: any, killTreeFn?: (pid: number) => void): RpcClient {
	return new RpcClient({
		cliPath: "/fake/cli.js",
		runtime: "/fake/bun",
		cwd: "/fake/cwd",
		onEvent: () => {},
		spawnFn: (() => proc) as any,
		...(killTreeFn ? { killTreeFn } : {}),
	});
}

describe("RpcClient.dispose 平台分支（fake subprocess）", () => {
	test("win32：dispose 走进程树终止（killTreeFn(pid)），不走单杀 proc.kill()", async () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		const { proc, kills, finishExited } = fakeSubprocess(4242);
		const treeKills: number[] = [];
		const client = newClient(proc, (pid) => {
			treeKills.push(pid);
			finishExited(); // 模拟 taskkill 把 pi 杀掉、exited 兑现
		});
		await client.start();
		await client.dispose();
		expect(treeKills).toEqual([4242]);
		expect(kills).toEqual([]); // 没有走单杀
	});

	test("非 win32：dispose 仍走 proc.kill() 信号路径（既有行为不变）", async () => {
		Object.defineProperty(process, "platform", { value: "darwin" });
		const { proc, kills } = fakeSubprocess(4242);
		const treeKills: number[] = [];
		const client = newClient(proc, (pid) => treeKills.push(pid));
		await client.start();
		await client.dispose();
		expect(treeKills).toEqual([]);
		expect(kills).toEqual([undefined]); // 第一道 SIGTERM（不带参数），已足够退出
	});

	test("win32：树杀发令后 3s 仍未退出 → proc.kill('SIGKILL') 兜底", async () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		const { proc, kills } = fakeSubprocess(4242);
		const treeKills: number[] = [];
		const client = newClient(proc, (pid) => treeKills.push(pid)); // 故意不 finishExited
		await client.start();
		await client.dispose(); // 3s 超时后 SIGKILL 兜底
		expect(treeKills).toEqual([4242]);
		expect(kills).toEqual(["SIGKILL"]);
	}, 8000);
});

/** fake pi：作为 RpcClient 的子进程启动，拉起一个常驻子进程（模拟 MCP server），写子进程 pid 后常驻 */
const FAKE_PI_SCRIPT = `
import { writeFileSync } from "node:fs";
const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
  stdin: "ignore", stdout: "ignore", stderr: "ignore",
});
writeFileSync(process.env.RPC_TREE_CHILD_PID_FILE!, String(child.pid));
setInterval(() => {}, 1000);
`;

describe("RpcClient.dispose（真实进程树）", () => {
	test.skipIf(process.platform !== "win32")(
		"dispose 后 fake pi 与它拉起的常驻子进程（模拟 MCP server）都被回收",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "wa-pi-rpc-tree-"));
			const script = join(dir, "fake-pi.ts");
			const pidFile = join(dir, "mcp-child.pid");
			writeFileSync(script, FAKE_PI_SCRIPT, "utf8");
			let piPid = 0;
			let childPid = 0;
			try {
				const client = new RpcClient({
					cliPath: script,
					runtime: process.execPath,
					cwd: dir,
					env: { RPC_TREE_CHILD_PID_FILE: pidFile },
					onEvent: () => {},
				});
				await client.start();
				piPid = Number((client as any).proc?.pid ?? 0);
				const until = Date.now() + 5000;
				while (!existsSync(pidFile) && Date.now() < until) await Bun.sleep(50);
				expect(existsSync(pidFile)).toBe(true);
				childPid = Number(readFileSync(pidFile, "utf8"));
				expect(piPid).toBeGreaterThan(0);
				expect(alive(childPid)).toBe(true);

				await client.dispose();

				expect(await waitDead(piPid)).toBe(true);
				expect(await waitDead(childPid)).toBe(true);
			} finally {
				forceKillTree(piPid);
				forceKillTree(childPid);
				try {
					rmSync(dir, { recursive: true, force: true });
				} catch {
					/* 已清理 */
				}
			}
		},
		20000,
	);
});
