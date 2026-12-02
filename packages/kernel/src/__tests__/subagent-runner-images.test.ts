// subagent-runner-images.test.ts — runSubagentAgent 的任务附图透传测试：
// opts.images（SubagentRunOpts 新增）应作为 client.prompt 的第二参发给子代理 pi
// （RPC prompt 命令的 images 字段）；不传时命令体不带 images 键（行为不变）。
//
// 用 tests/fixtures/prompt-dump-pi.ts 真实子进程 dump prompt 命令体（与
// argv-dump-pi.ts 断言启动参数同一模式），不用 mock.module 替换 RpcClient——
// bun 的 mock.module 进程级生效且无法撤销，会污染同进程内其他依赖真实
// RpcClient 的测试（见 tests/subagent-runner.test.ts 顶部注释的前车之鉴）。
import { test, expect, afterEach } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { WaPiSpawnConfig } from "../subagent-runner";

// cache-bust：agent-manager-subagent-overrides.test.ts 用 mock.module 全局 mock 了
// "../src/subagent-runner"（bun 的 mock.module 进程级生效且无法撤销）。
// 这里用查询串动态 import 绕过该 mock 拿真实实现。
const REAL_RUNNER_SPEC = "../subagent-runner.ts?real=images";
type RunnerModule = typeof import("../subagent-runner");
const { runSubagentAgent } = (await import(REAL_RUNNER_SPEC)) as RunnerModule;

const PROMPT_DUMP_PI = join(import.meta.dir, "../../tests/fixtures/prompt-dump-pi.ts");
const RUNTIME = process.execPath;

function baseConfig(): WaPiSpawnConfig {
	return {
		name: "research",
		description: "调研",
		systemPrompt: "你是一个调研员",
		model: null,
		thinking: null,
		tools: [],
		skills: [],
	};
}

const tmpPaths: string[] = [];
afterEach(() => {
	for (const f of tmpPaths.splice(0)) {
		try {
			rmSync(f, { force: true });
		} catch {
			/* 临时文件清理失败不影响测试 */
		}
	}
});

/** 跑一次 runSubagentAgent 并返回 dump 文件里的 prompt 命令 JSON 行 */
async function runAndDump(opts?: Parameters<typeof runSubagentAgent>[3]) {
	const dumpFile = join(
		process.env.WA_PI_DIR ?? "/tmp",
		`tmp-prompt-dump-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
	);
	tmpPaths.push(dumpFile);
	// fixture 从环境变量读 dump 目标（子进程 env 继承）
	const prevDump = process.env.PROMPT_DUMP_FILE;
	process.env.PROMPT_DUMP_FILE = dumpFile;
	try {
		await runSubagentAgent(baseConfig(), "t", "/tmp", {
			cliPath: PROMPT_DUMP_PI,
			runtime: RUNTIME,
			...opts,
			// 缩短探活节奏避免拖慢测试（settle 后立即 dispose，探活本来就来不及触发）
			probeIntervalMs: 60_000,
		});
	} finally {
		if (prevDump === undefined) delete process.env.PROMPT_DUMP_FILE;
		else process.env.PROMPT_DUMP_FILE = prevDump;
	};
	expect(existsSync(dumpFile)).toBe(true);
	const lines = readFileSync(dumpFile, "utf8")
		.split("\n")
		.filter((l) => l.trim());
	return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
}

test("images 透传：prompt 命令带 message 与 images", async () => {
	const img = { type: "image", data: "aGk=", mimeType: "image/png" } as const;
	const cmds = await runAndDump({ images: [img] });
	expect(cmds).toHaveLength(1);
	expect(cmds[0]!.message).toBe("t");
	expect(cmds[0]!.images).toEqual([img]);
});

test("不传 images：prompt 命令保持旧形状（无 images 键）", async () => {
	const cmds = await runAndDump();
	expect(cmds).toHaveLength(1);
	expect(cmds[0]!.message).toBe("t");
	expect("images" in cmds[0]!).toBe(false);
});
