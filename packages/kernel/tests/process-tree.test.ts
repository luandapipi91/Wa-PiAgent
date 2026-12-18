// process-tree 测试（2026-12-18 进程残留框架性修复）：
//   Windows 上没有进程组可杀：`proc.kill()` = TerminateProcess 单杀，只结束目标本身；
//   pi 会话名下的 MCP server 子进程树会变成无人回收的孤儿。killProcessTree 用
//   `taskkill /PID <pid> /T /F` 连整棵树一起回收。
//
// 两层：
//   1. 命令构造（纯函数，任意平台可跑）；
//   2. 真实父-孙进程树（仅 win32）：父进程起点在树根、自己常驻，调用 killProcessTree 后
//      父与孙都被终止（单杀父时孙会存活，这是本修复要解决的现场）。
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killProcessTree, killTreeCommand } from "../src/process-tree";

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

/** 父脚本：起一个常驻孙进程（模拟 MCP server），把孙 pid 写到文件，自己常驻 */
const PARENT_SCRIPT = `
import { writeFileSync } from "node:fs";
const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
  stdin: "ignore", stdout: "ignore", stderr: "ignore",
});
writeFileSync(process.env.TREE_CHILD_PID_FILE!, String(child.pid));
setInterval(() => {}, 1000);
`;

const createdDirs: string[] = [];
afterEach(() => {
	while (createdDirs.length > 0) {
		const d = createdDirs.pop()!;
		try {
			rmSync(d, { recursive: true, force: true });
		} catch {
			/* 已被清掉 */
		}
	}
});

/** 兜底杀一棵残留的树（测试断言失败时也不让进程漏到后续用例） */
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

describe("killTreeCommand", () => {
	test("Windows：taskkill /PID <pid> /T /F（连整棵子孙树）", () => {
		expect(killTreeCommand(4321)).toEqual({
			file: "taskkill",
			args: ["/PID", "4321", "/T", "/F"],
		});
	});
});

describe("killProcessTree（真实进程树）", () => {
	test.skipIf(process.platform !== "win32")(
		"父进程与它拉起的孙进程被整棵杀掉",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "wa-pi-tree-"));
			createdDirs.push(dir);
			const pidFile = join(dir, "child.pid");
			const script = join(dir, "parent.ts");
			writeFileSync(script, PARENT_SCRIPT, "utf8");
			let parentPid = 0;
			let childPid = 0;
			try {
				const parent = Bun.spawn([process.execPath, script], {
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					env: { ...process.env, TREE_CHILD_PID_FILE: pidFile },
				});
				parentPid = parent.pid;
				const until = Date.now() + 5000;
				while (!existsSync(pidFile) && Date.now() < until) await Bun.sleep(50);
				expect(existsSync(pidFile)).toBe(true);
				childPid = Number(readFileSync(pidFile, "utf8"));
				expect(alive(parentPid)).toBe(true);
				expect(alive(childPid)).toBe(true);

				killProcessTree(parentPid);
				expect(await waitDead(parentPid)).toBe(true);
				expect(await waitDead(childPid)).toBe(true);
			} finally {
				forceKillTree(parentPid);
				forceKillTree(childPid);
			}
		},
	);
});
