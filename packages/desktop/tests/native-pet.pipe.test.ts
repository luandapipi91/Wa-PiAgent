// 原生宠物管道回环集成测试（任务 12）：真 exe（guagua.exe）× Node 宿主（任务 11 的
// createNativePetController，与 main.cjs 生产装配同一条代码路径）。
//
// 前置：win32 且 native/pet/dist/guagua.exe 存在（build:native 产物）才实跑；
// 否则整体 skip（CI / 无构建环境兜底）——跳过逻辑本身也是被验证的对象（TDD RED 阶段证据）。
//
// 覆盖（简报步骤 1 的 ①-④ + 移交项①）：
//   ① spawn exe（net 服务端当宿主）→ 收 ready ≤ 3s
//   ② 发 celebrate → 500ms 后进程仍存活（无崩溃）
//   ③ 发 shutdown → 收 closed 后进程 ≤ 2s 退出，exit code 0
//   ④ 审查重点 2：杀宿主（独立子进程宿主 + taskkill 模拟主进程崩溃）→ exe ≤ 5s 自杀退出
//   ⑤ 配置交叉读写（Electron/Node ↔ C++）：Node 先写 guagua_config.json → exe 读入并
//      在退出时按 C++ 格式落盘 → Node 按现有解析逻辑（createConfigStore.read）读回，
//      scale/wander/pos 三字段格式兼容
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	resolveNativeExe,
	setupPetWindow, // 生产唯一装配入口（main.cjs 同源）：win32 + exe 存在 → native 主路径
	createConfigStore,
} from "../src/pet-window.cjs";

const exePath: string | null = resolveNativeExe();
const hasExe = exePath !== null;

// 轮询直到 fn() 为真，返回耗时 ms；超时返回 -1
async function untilTrue(
	fn: () => boolean | Promise<boolean>,
	timeoutMs: number,
	stepMs = 100,
): Promise<number> {
	const t0 = Date.now();
	while (Date.now() - t0 < timeoutMs) {
		if (await fn()) return Date.now() - t0;
		await new Promise((r) => setTimeout(r, stepMs));
	}
	return -1;
}

// tasklist 精确按 pid 查存活（CSV 输出行含 "pid" 才算命中，INFO 提示行不算）
function pidAlive(pid: number): boolean {
	const r = Bun.spawnSync(["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
	return r.stdout.toString().includes(`"${pid}"`);
}

/** 包装 spawn：记录子进程 + 透传 controller 原参数（验证协议口径用） */
function makeSpawnRecorder() {
	const children: ChildProcess[] = [];
	const calls: { exe: string; args: string[]; opts: Record<string, unknown> }[] = [];
	const spawnFn = (exe: string, args: string[], opts: Record<string, unknown>) => {
		const c = nodeSpawn(exe, args, opts as never);
		children.push(c);
		calls.push({ exe, args, opts });
		return c;
	};
	return { spawnFn, children, calls };
}

const cleanupPids = new Set<number>();
afterAll(() => {
	// 测试后清理：对仍存活的 guagua 兜底强杀（正常路径都已自然退出，这里只是保险）
	for (const pid of cleanupPids) {
		if (pidAlive(pid)) {
			try {
				Bun.spawnSync(["taskkill", "/F", "/PID", String(pid)]);
			} catch {
				/* 已退出则无需处理 */
			}
		}
	}
});

describe.serial("真 exe 管道回环（宿主 = Node net server，任务 11 装配路径）", () => {
	let dir: string;
	let configFile: string;
	let ctrl: ReturnType<typeof setupPetWindow> | null = null;
	let rec: ReturnType<typeof makeSpawnRecorder>;
	let closedReceived = false;

	// ⑤ 的读回句柄（shutdown 落盘后读）
	let crossStore: ReturnType<typeof createConfigStore> | null = null;

	beforeAll(() => {
		if (!hasExe) return; // CI / 无构建环境：所有用例 skip（RED 阶段证据）
		dir = mkdtempSync(join(tmpdir(), "guagua-pipe-"));
		configFile = join(dir, "guagua_config.json");

		// ⑤ 前置：Node 侧先按现有格式写配置（Electron 版留下的写法），exe 应能读入
		crossStore = createConfigStore(configFile);
		crossStore.set({ scale: 1.3, wander: true, pos: { x: 444, y: 333 } });
		crossStore.flush();

		rec = makeSpawnRecorder();
		ctrl = setupPetWindow({
			configFile,
			spawn: rec.spawnFn,
			onPetClosed: () => {
				closedReceived = true;
			},
			// 锁定 native 主路径判定（与 ①-⑤ 前置 exePath 一致）：真实探测链路由
			// resolveNativeExe 单测（任务 11）覆盖，这里只验管道回环本身
			existsSync: (p) => p === exePath,
		});
		ctrl.setEnabled(true);
	});

	afterAll(() => {
		// 正常路径 ③ 已 dispose；失败路径兜底强杀，不留孤儿 guagua
		try {
			ctrl?.dispose();
		} catch {
			/* 已释放 */
		}
		for (const c of rec?.children ?? []) {
			try {
				if (c.exitCode === null) c.kill();
			} catch {
				/* 已退出 */
			}
		}
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	const child = () => rec.children[0];

	test.skipIf(!hasExe)("① spawn exe（net 服务端当宿主）→ 收 ready ≤ 3s", async () => {
		// spawn 参数协议口径（账本）：argv 空格分隔 --pipe/--config；windowsHide
		const elapsed = await untilTrue(() => ctrl!.isOpen(), 3_000, 50);
		expect(elapsed).toBeGreaterThanOrEqual(0); // 超时返回 -1
		expect(elapsed).toBeLessThanOrEqual(3_000);
		expect(rec.calls).toHaveLength(1); // 仅一次 spawn（审查重点 5：单存活子进程）
		const call = rec.calls[0]!;
		expect(call.exe).toBe(exePath);
		expect(call.opts.windowsHide).toBe(true);
		expect(call.args).toHaveLength(4);
		expect(call.args[0]).toBe("--pipe");
		expect(call.args[1]).toMatch(/^\\\\\.\\pipe\\wapi-pet-\d+-[0-9a-z]+$/);
		expect(call.args[2]).toBe("--config");
		expect(call.args[3]).toBe(configFile);
		console.log(`[回环时序] ① ready 耗时 ${elapsed}ms（≤3000）`);
	});

	test.skipIf(!hasExe)("② 发 celebrate → 500ms 后进程仍存活（无崩溃）", async () => {
		expect(ctrl!.isOpen()).toBe(true);
		ctrl!.celebrate();
		await new Promise((r) => setTimeout(r, 500));
		const c = child();
		expect(c).toBeDefined();
		expect(c.exitCode).toBeNull(); // 进程仍在跑（exitCode 非 null = 已退出）
		expect(c.killed).toBe(false);
		expect(pidAlive(c.pid!)).toBe(true);
	});

	test.skipIf(!hasExe)("③ 发 shutdown → 收 closed 后进程 ≤ 2s 退出，exit code 0", async () => {
		const t0 = Date.now();
		ctrl!.dispose(); // 写 shutdown（exe：落盘 + 发 closed + ExitProcess(0)）
		const closedElapsed = await untilTrue(() => closedReceived, 2_000, 20);
		expect(closedElapsed).toBeGreaterThanOrEqual(0);
		const exitElapsed = await untilTrue(() => child().exitCode !== null, 2_000, 20);
		expect(exitElapsed).toBeGreaterThanOrEqual(0);
		expect(child().exitCode).toBe(0);
		expect(ctrl!.isOpen()).toBe(false);
		expect(pidAlive(child().pid!)).toBe(false);
		console.log(
			`[回环时序] ③ closed 回执 +${closedElapsed}ms、exit +${Date.now() - t0}ms（code=0，≤2000）`,
		);
	});

	test.skipIf(!hasExe)("⑤ 移交项①：C++ 落盘后 Node 按现有解析逻辑读回，格式兼容", () => {
		// exe 退出时 exitGracefully 已按 C++ 格式把配置落回同一文件；
		// Node 侧用现有 createConfigStore.read()（Electron 版遗留解析逻辑）应无损读回
		const back = crossStore!.read();
		// scale 双向保真：Node 写 1.3 → C++ clampScale 不动 → jsRound(k*1000)/1000 回写 1.3
		expect(back.scale).toBe(1.3);
		expect(back.wander).toBe(true);
		// pos 被 exe anchor 到可视屏（数值会变），格式必须是 {x,y} 有限数
		expect(Number.isFinite(back.pos?.x)).toBe(true);
		expect(Number.isFinite(back.pos?.y)).toBe(true);
		// 原始字节层：C++ 写出的 JSON 与 Node 解析口径一致（三字段齐全、无多余键）
		const raw = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
		expect(Object.keys(raw).sort()).toEqual(["pos", "scale", "wander"]);
		expect(Object.keys(raw.pos as object).sort()).toEqual(["x", "y"]);
		console.log(`[交叉读写] C++ 落盘内容：${JSON.stringify(raw)}`);
	});
});

describe("④ 审查重点 2：杀宿主（模拟主进程崩溃）→ exe ≤ 5s 自杀退出", () => {
	test.skipIf(!hasExe)(
		"宿主进程被 taskkill 后，guagua.exe 感知管道断开并自杀退出（≤5s）",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "guagua-host-"));
			try {
				// 独立子进程宿主：复用任务 11 的 setupPetWindow（生产同源），
				// 包装 spawn 把 guagua 的 pid 报到 stdout（只杀宿主单个进程、保留 exe 观察自杀要用它）
				const hostScript = join(dir, "host-crash.cjs");
				writeFileSync(
					hostScript,
					[
						"const { spawn: realSpawn } = require('node:child_process');",
						`const { setupPetWindow } = require(${JSON.stringify(
							join(import.meta.dir, "..", "src", "pet-window.cjs"),
						)});`,
						"const ctrl = setupPetWindow({",
						"  configFile: process.env.PET_CONFIG_FILE,",
						"  spawn: (exe, args, opts) => {",
						"      const c = realSpawn(exe, args, opts);",
						"      process.stdout.write('EXE_PID:' + c.pid + '\\n');",
						"      return c;",
						"  },",
						"  existsSync: (p) => p === process.env.PET_EXE_PATH,",
						"});",
						"ctrl.setEnabled(true);", // 装配后开启宠物（spawn exe + listen 管道的实际触发点）
						"setInterval(() => {}, 1 << 30);", // 保持事件循环（宿主常驻，等被杀）
					].join("\n"),
					"utf8",
				);
				const configFile = join(dir, "guagua_config.json");
				const host = nodeSpawn(process.execPath, [hostScript], {
					env: {
						...process.env,
						PET_CONFIG_FILE: configFile,
						PET_EXE_PATH: exePath!,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				cleanupPids.add(host.pid!); // 兜底清理（正常路径已 taskkill）

				// 宿主 spawn exe 后把 pid 报上来（≤5s）
				let exePid = 0;
				const pidElapsed = await untilTrue(
					() => {
						let chunk: string | Buffer;
						while ((chunk = host.stdout!.read()) !== null) {
							const m = String(chunk).match(/EXE_PID:(\d+)/);
							if (m) exePid = Number(m[1]);
						}
						return exePid > 0;
					},
					5_000,
					50,
				);
				expect(pidElapsed).toBeGreaterThanOrEqual(0);
				expect(exePid).toBeGreaterThan(0);
				cleanupPids.add(exePid);
				// 等 ready 态（管道握住）再动手——与生产崩溃场景（开着宠物时主进程崩）一致
				const readyWait = await untilTrue(() => pidAlive(exePid), 3_000, 50);
				expect(readyWait).toBeGreaterThanOrEqual(0);

				// 杀宿主（不带 /T，只杀宿主进程自己——exe 不在宿主进程树强杀范围内才谈得上「自杀」）
				Bun.spawnSync(["taskkill", "/F", "/PID", String(host.pid!)]);

				// 审查重点 2：exe 感知管道断开（PeekNamedPipe ERROR_BROKEN_PIPE）→ exitGracefully 自杀
				const suicideElapsed = await untilTrue(() => !pidAlive(exePid), 5_000, 100);
				expect(suicideElapsed).toBeGreaterThanOrEqual(0);
				expect(suicideElapsed).toBeLessThanOrEqual(5_000);
				console.log(
					`[回环时序] ④ 宿主被杀后 exe 自杀耗时 ${suicideElapsed}ms（≤5000，走 exitGracefully 同一路径）`,
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});
