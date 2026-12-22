import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
	mkdtempSync,
	rmSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SCHEDULER_ASSET_VERSION, ensureScheduledTasksAssets } from "../src/scheduler-assets";
import { parseTaskFile } from "@wa-pi/shared";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wa-pi-assets-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ensureScheduledTasksAssets", () => {
	test("首次调用创建目录结构 + CLI + README", async () => {
		await ensureScheduledTasksAssets(dir);
		expect(existsSync(join(dir, "tasks"))).toBe(true);
		expect(existsSync(join(dir, "logs"))).toBe(true);
		const cli = readFileSync(join(dir, "cron-task.ts"), "utf8");
		expect(cli).toContain("wa-pi-cron-task-asset v");
		expect(existsSync(join(dir, "README.md"))).toBe(true);
	});

	test("已是最新版 → 不覆盖（用户可能在 README 旁加了笔记文件，不动它们）", async () => {
		await ensureScheduledTasksAssets(dir);
		const note = join(dir, "NOTE.md");
		writeFileSync(note, "我的笔记");
		await ensureScheduledTasksAssets(dir);
		expect(readFileSync(note, "utf8")).toBe("我的笔记");
	});

	test("CRLF 换行的当前版本戳 → 仍识别为最新，不覆盖", async () => {
		await ensureScheduledTasksAssets(dir);
		const cliPath = join(dir, "cron-task.ts");
		// Windows 编辑器可能把首行改成 CRLF；版本戳比对需容错 \r
		writeFileSync(cliPath, `// wa-pi-cron-task-asset v${SCHEDULER_ASSET_VERSION}\r\n自定义内容`);
		await ensureScheduledTasksAssets(dir);
		expect(readFileSync(cliPath, "utf8")).toContain("自定义内容");
	});

	test("旧版本戳 → 覆盖升级 CLI 与 README", async () => {
		await ensureScheduledTasksAssets(dir);
		const cliPath = join(dir, "cron-task.ts");
		writeFileSync(cliPath, "// wa-pi-cron-task-asset v0\n旧内容");
		await ensureScheduledTasksAssets(dir);
		expect(readFileSync(cliPath, "utf8")).not.toContain("旧内容");
	});
});

describe("cron-task.ts CLI", () => {
	// CLI 用脚本所在目录为 BASE_DIR（kernel 分发到哪以哪为根），shim 环境下 run 需 BUN_BE_BUN=1
	const CLI_ENV: Record<string, string | undefined> = {
		...process.env,
		BUN_BE_BUN: "1",
	};
	// 默认项目/角色走兑底链——剥离宿主 env 注入的 WA_PI_SCHEDULER_PROJECT_ID / WA_PI_SCHEDULER_AGENT_ID
	// （否则测试运行在 agent 会话里会继承当前项目 UUID / 当前会话角色，导致 DEFAULT_PROJECT_ID/PROJECT_SCOPE
	// /DEFAULT_AGENT_ID 被绑到宿主会话值，list 显示非「默认工作区」、add 默认角色受污染）。需注入的用例会显式重设。
	delete CLI_ENV.WA_PI_SCHEDULER_PROJECT_ID;
	delete CLI_ENV.WA_PI_SCHEDULER_AGENT_ID;
	delete CLI_ENV.WA_PI_IM_PUSH_TARGETS;

	// 桩 kernel + 异步 spawn：CLI 里 curl 打桩 server 时，spawnSync 会阻塞测试进程事件循环
	// 导致 server 无法响应（run 命令测试同款约束），需要桩响应的用例必须异步 spawn
	const runCliAsync = async (
		args: string[],
		opts: { extraEnv?: Record<string, string> } = {},
	) => {
		const cli = join(dir, "cron-task.ts");
		const proc = Bun.spawn([process.execPath, cli, ...args], {
			cwd: dir,
			env: { ...CLI_ENV, WA_PI_DIR: dir, ...(opts.extraEnv ?? {}) },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		await proc.exited;
		return { exitCode: proc.exitCode, stdout, stderr };
	};

	test("run：kernel 200 → 报告已触发；409（已有执行在跑）→ 明确报错不谎报", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		// 必须异步 spawn：run 需要桩 kernel 响应，而 spawnSync 会阻塞测试进程事件循环 → 死锁
		const runAsync = async (args: string[]) => {
			const proc = Bun.spawn([process.execPath, cli, ...args], {
				cwd: dir,
				env: { ...CLI_ENV, WA_PI_DIR: dir },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);
			await proc.exited;
			return { exitCode: proc.exitCode, stdout, stderr };
		};
		const added = await runAsync([
			"add",
			"--name",
			"占用中",
			"--agent",
			"main",
			"--schedule",
			'{"type":"daily","time":"09:30"}',
			"--prompt",
			"x",
		]);
		expect(added.exitCode).toBe(0);

		// 桩 kernel：状态码可切换（pid 用测试进程自身，CLI 探活通过）
		let status = 200;
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(
					JSON.stringify(
						status === 200
							? { ok: true, record: { id: "r1", status: "running" } }
							: {
									error: "任务正在执行中",
									failure: { code: "scheduler.taskAlreadyRunning" },
								},
					),
					{ status, headers: { "Content-Type": "application/json" } },
				),
		});
		// kernel.json 是 CLI 的 kernel 发现入口（WA_PI_DIR 由上面 env 指定）
		writeFileSync(
			join(dir, "kernel.json"),
			JSON.stringify({ port: server.port, pid: process.pid }),
		);
		try {
			const ok = await runAsync(["run", "占用中"]);
			expect(ok.exitCode).toBe(0);
			expect(ok.stdout).toContain("已触发任务");

			// 已在执行中：kernel 返 409 → CLI 必须报错（旧实现只看 curl 退出码，谎报已触发）
			status = 409;
			const busy = await runAsync(["run", "占用中"]);
			expect(busy.exitCode).toBe(1);
			expect(busy.stderr).toContain("任务正在执行中，未重复触发");
		} finally {
			server.stop(true);
		}
	});

	test("help / add / list / validate / test 全链路", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const run = (args: string[]) =>
			Bun.spawnSync([process.execPath, cli, ...args], {
				cwd: dir,
				env: CLI_ENV,
			});
		expect(run(["help"]).exitCode).toBe(0);

		const add = run([
			"add",
			"--name",
			"每日站会",
			"--agent",
			"main",
			"--schedule",
			'{"type":"daily","time":"09:30"}',
			"--prompt",
			"提醒站会",
		]);
		expect(add.exitCode).toBe(0);
		expect(existsSync(join(dir, "tasks", "每日站会.md"))).toBe(true);

		const list = run(["list"]);
		expect(list.stdout.toString()).toContain("每日站会");
		// add 未指定 --project，projectId 默认 __system__ → list 显示「默认工作区」
		expect(list.stdout.toString()).toContain("[默认工作区]");

		expect(run(["validate", "每日站会"]).exitCode).toBe(0);
		const testOut = run(["test", "每日站会"]);
		expect(testOut.exitCode).toBe(0);
		expect(testOut.stdout.toString()).toContain("09:30");

		// 非法文件校验失败：exitCode 1 + 中文错误
		writeFileSync(join(dir, "tasks", "坏.md"), "没有 frontmatter");
		const bad = run(["validate", "坏"]);
		expect(bad.exitCode).toBe(1);
		expect(bad.stderr.toString() + bad.stdout.toString()).toContain(
			"frontmatter",
		);
	});

	test("run 在 kernel 不在线时明确报错", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		// WA_PI_DIR 指向 no-kernel（无 kernel.json）
		const r = Bun.spawnSync([process.execPath, cli, "run", "任意"], {
			cwd: dir,
			env: { ...CLI_ENV, WA_PI_DIR: join(dir, "no-kernel") },
		});
		expect(r.exitCode).toBe(1);
		expect(r.stderr.toString() + r.stdout.toString()).toContain("kernel");
	});

	// 路径穿越：id 含 ../ 必须拒绝，不能写出 tasks/ 目录外
	test("任务 id 路径穿越被拒绝", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const r = Bun.spawnSync(
			[process.execPath, cli, "set", "../escape/out", "name", "X"],
			{ cwd: dir, env: CLI_ENV },
		);
		expect(r.exitCode).toBe(1);
		expect(r.stderr.toString() + r.stdout.toString()).toContain("id 非法");
		expect(existsSync(join(dir, "escape"))).toBe(false);
	});

	// cron 步进 */0 必须报错而非死循环（与 shared parseField 同规则）
	test("cron 步进 */0 报错退出（不死循环）", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		writeFileSync(
			join(dir, "tasks", "零步.md"),
			'---\nname: "零步"\nschedule: {"type":"custom","time":"00:00","cronExpression":"*/0 * * * *"}\nagentId: "main"\nprojectId: "__system__"\nenabled: true\n---\n\n测试\n',
		);
		const r = Bun.spawnSync([process.execPath, cli, "test", "零步"], {
			cwd: dir,
			env: CLI_ENV,
		});
		expect(r.exitCode).toBe(1);
		expect(r.stderr.toString() + r.stdout.toString()).toContain("步进");
	});

	// 项目隔离：agent 场景（WA_PI_SCHEDULER_PROJECT_ID 非空）下，set 只能改本项目任务；show 可读所有
	test("agent 场景 set 其他项目任务被拒（隔离），show 可读", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		// 写两个任务：pa 归属 + pb 归属
		writeFileSync(
			join(dir, "tasks", "本.md"),
			'---\nname: "本"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "pa"\nenabled: true\n---\n\nx\n',
		);
		writeFileSync(
			join(dir, "tasks", "别.md"),
			'---\nname: "别"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "pb"\nenabled: true\n---\n\nx\n',
		);
		// agent 场景：PROJECT_SCOPE=pa
		const agentEnv = { ...CLI_ENV, WA_PI_SCHEDULER_PROJECT_ID: "pa" };
		// set 其他项目（pb）任务 → 拒绝
		const setOther = Bun.spawnSync(
			[process.execPath, cli, "set", "别", "name", "Y"],
			{
				cwd: dir,
				env: agentEnv,
			},
		);
		expect(setOther.exitCode).toBe(1);
		expect(setOther.stderr.toString() + setOther.stdout.toString()).toContain(
			"不属于当前项目",
		);
		// set 本项目（pa）任务 → 允许
		const setOwn = Bun.spawnSync(
			[process.execPath, cli, "set", "本", "name", "Y"],
			{
				cwd: dir,
				env: agentEnv,
			},
		);
		expect(setOwn.exitCode).toBe(0);
		// show 其他项目任务 → 允许读取
		const showOther = Bun.spawnSync([process.execPath, cli, "show", "别"], {
			cwd: dir,
			env: agentEnv,
		});
		expect(showOther.exitCode).toBe(0);
	});

	// delete 隔离：agent 场景只能删本项目任务，删其他项目被拒且明确告知agent
	test("agent 场景 delete 其他项目任务被拒（明确提示），delete 本项目成功", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		writeFileSync(
			join(dir, "tasks", "本d.md"),
			'---\nname: "本d"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "pa"\nenabled: true\n---\n\nx\n',
		);
		writeFileSync(
			join(dir, "tasks", "别d.md"),
			'---\nname: "别d"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "pb"\nenabled: true\n---\n\nx\n',
		);
		const agentEnv = { ...CLI_ENV, WA_PI_SCHEDULER_PROJECT_ID: "pa" };
		// delete 其他项目（pb）任务 → 拒绝，且提示不可删除其他项目任务
		const delOther = Bun.spawnSync([process.execPath, cli, "delete", "别d"], {
			cwd: dir,
			env: agentEnv,
		});
		expect(delOther.exitCode).toBe(1);
		const delOtherMsg = delOther.stderr.toString() + delOther.stdout.toString();
		expect(delOtherMsg).toContain("不属于当前项目");
		expect(delOtherMsg).toContain("不可以");
		expect(existsSync(join(dir, "tasks", "别d.md"))).toBe(true); // 未删除
		// delete 本项目（pa）任务 → 成功
		const delOwn = Bun.spawnSync([process.execPath, cli, "delete", "本d"], {
			cwd: dir,
			env: agentEnv,
		});
		expect(delOwn.exitCode).toBe(0);
		expect(existsSync(join(dir, "tasks", "本d.md"))).toBe(false);
	});

	// schedule.type 枚举校验（与 shared validateTaskData 同规则）
	test("schedule.type 非法时 validate 失败", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		writeFileSync(
			join(dir, "tasks", "年.md"),
			'---\nname: "年"\nschedule: {"type":"yearly","time":"09:30"}\nagentId: "main"\nprojectId: "__system__"\nenabled: true\n---\n\n提示\n',
		);
		const r = Bun.spawnSync([process.execPath, cli, "validate", "年"], {
			cwd: dir,
			env: CLI_ENV,
		});
		expect(r.exitCode).toBe(1);
		expect(r.stderr.toString() + r.stdout.toString()).toContain("schedule.type");
	});

	// add --im-push：把 @im-push-to(ch_xx,ct_xxx) 标记注入 prompt，执行时可注册 im_push_to 工具推送
	test("add --im-push 注入推送标记到 prompt（可重复、去重）", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const r = Bun.spawnSync(
			[
				process.execPath,
				cli,
				"add",
				"--name",
				"推送任务",
				"--agent",
				"a",
				"--schedule",
				'{"type":"daily","time":"09:00"}',
				"--im-push",
				"ch_企微,ct_111",
				"--im-push",
				"ch_企微,ct_222",
				"--prompt",
				"每天早上汇报",
			],
			{ cwd: dir, env: CLI_ENV },
		);
		expect(r.exitCode).toBe(0);
		const prompt = readFileSync(join(dir, "tasks", "推送任务.md"), "utf8");
		expect(prompt).toContain("@im-push-to(ch_企微,ct_111)");
		expect(prompt).toContain("@im-push-to(ch_企微,ct_222)");
		// prompt 正文仍在（标记注入在最前，正文保留）
		expect(prompt).toContain("每天早上汇报");
	});

	// set im-push：向已有任务补充推送目标（去重，不重复加同一 ct）
	test("set im-push 注入推送标记且去重", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		writeFileSync(
			join(dir, "tasks", "补.md"),
			'---\nname: "补"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "__system__"\nenabled: true\n---\n\n任务正文\n',
		);
		const r = Bun.spawnSync(
			[process.execPath, cli, "set", "补", "im-push", "ch_企微,ct_333"],
			{ cwd: dir, env: CLI_ENV },
		);
		expect(r.exitCode).toBe(0);
		const prompt = readFileSync(join(dir, "tasks", "补.md"), "utf8");
		expect(prompt).toContain("@im-push-to(ch_企微,ct_333)");
		expect(prompt).toContain("任务正文");
	});

	// list 显示所属项目：__system__ → 默认工作区；非系统项目 → projectId
	test("list 显示所属项目（系统默认默认工作区，非系统显示 projectId）", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const run = (args: string[]) =>
			Bun.spawnSync([process.execPath, cli, ...args], {
				cwd: dir,
				env: CLI_ENV,
			});
		// 系统默认（__system__，未指定 --project）→ [默认工作区]
		run([
			"add",
			"--name",
			"系统任务",
			"--agent",
			"a",
			"--schedule",
			'{"type":"daily","time":"09:00"}',
			"--prompt",
			"x",
		]);
		// 指定项目 pa → [pa]
		run([
			"add",
			"--name",
			"项目任务",
			"--agent",
			"a",
			"--schedule",
			'{"type":"daily","time":"09:00"}',
			"--project",
			"pa",
			"--prompt",
			"x",
		]);
		const out = run(["list"]).stdout.toString();
		expect(out).toContain("[默认工作区]");
		expect(out).toContain("[pa]");
	});

	// --im-push 默认：agent 会话 env WA_PI_IM_PUSH_TARGETS 注入时，add 未传 --im-push 也自动注入推送标记
	test("add 未传 --im-push 时用 env 默认推送目标自动注入（裸 ct_xxx 渠道兑底）", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const pushEnv = { ...CLI_ENV, WA_PI_IM_PUSH_TARGETS: "ct_777,ct_888" };
		const r = Bun.spawnSync(
			[
				process.execPath,
				cli,
				"add",
				"--name",
				"默认推送",
				"--agent",
				"a",
				"--schedule",
				'{"type":"daily","time":"09:00"}',
				"--prompt",
				"默认推送正文",
			],
			{ cwd: dir, env: pushEnv },
		);
		expect(r.exitCode).toBe(0);
		const prompt = readFileSync(join(dir, "tasks", "默认推送.md"), "utf8");
		// 裸 ct_xxx 自动注入（渠道兑底 ch_channel）
		expect(prompt).toContain("@im-push-to(ch_channel,ct_777)");
		expect(prompt).toContain("@im-push-to(ch_channel,ct_888)");
		expect(prompt).toContain("默认推送正文");
	});

	// --no-im-push：env 有默认推送目标时，显式 --no-im-push 强制关闭，不注入任何标记
	test("add --no-im-push 强制关闭默认推送（env 有目标也不注入）", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const pushEnv = { ...CLI_ENV, WA_PI_IM_PUSH_TARGETS: "ct_777" };
		const r = Bun.spawnSync(
			[
				process.execPath,
				cli,
				"add",
				"--name",
				"关闭推送",
				"--agent",
				"a",
				"--schedule",
				'{"type":"daily","time":"09:00"}',
				"--no-im-push",
				"--prompt",
				"关闭推送正文",
			],
			{ cwd: dir, env: pushEnv },
		);
		expect(r.exitCode).toBe(0);
		const prompt = readFileSync(join(dir, "tasks", "关闭推送.md"), "utf8");
		expect(prompt).not.toContain("@im-push-to");
		expect(prompt).toContain("关闭推送正文");
	});

	// add --agent 缺省：agent 会话注入 WA_PI_SCHEDULER_AGENT_ID 时，未传 --agent 自动继承当前会话角色
	test("add 未传 --agent 时用 env WA_PI_SCHEDULER_AGENT_ID 兑底（继承当前会话角色）", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const agentEnv = { ...CLI_ENV, WA_PI_SCHEDULER_AGENT_ID: "产品经理" };
		const r = Bun.spawnSync(
			[
				process.execPath,
				cli,
				"add",
				"--name",
				"继承角色",
				"--schedule",
				'{"type":"daily","time":"09:00"}',
				"--prompt",
				"x",
			],
			{ cwd: dir, env: agentEnv },
		);
		expect(r.exitCode).toBe(0);
		const md = readFileSync(join(dir, "tasks", "继承角色.md"), "utf8");
		expect(md).toContain('agentId: "产品经理"');
	});

	// 显式 --agent 优先于 env 兑底（不覆盖用户显式指定）
	test("add 显式 --agent 时优先于 env 兑底", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const agentEnv = { ...CLI_ENV, WA_PI_SCHEDULER_AGENT_ID: "产品经理" };
		const r = Bun.spawnSync(
			[
				process.execPath,
				cli,
				"add",
				"--name",
				"显式角色",
				"--agent",
				"高级项目经理",
				"--schedule",
				'{"type":"daily","time":"09:00"}',
				"--prompt",
				"x",
			],
			{ cwd: dir, env: agentEnv },
		);
		expect(r.exitCode).toBe(0);
		const md = readFileSync(join(dir, "tasks", "显式角色.md"), "utf8");
		expect(md).toContain('agentId: "高级项目经理"');
	});

	// 无 env 注入且未传 --agent（手动终端场景）：明确报错而非静默写错角色
	test("add 未传 --agent 且无 env 注入时明确报错", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const r = Bun.spawnSync(
			[
				process.execPath,
				cli,
				"add",
				"--name",
				"缺角色",
				"--schedule",
				'{"type":"daily","time":"09:00"}',
				"--prompt",
				"x",
			],
			{ cwd: dir, env: CLI_ENV },
		);
		expect(r.exitCode).toBe(1);
		expect(r.stderr.toString() + r.stdout.toString()).toContain("--agent");
		expect(existsSync(join(dir, "tasks", "缺角色.md"))).toBe(false);
	});

	// --agent 可用性校验：kernel 在线时 GET /api/agents 核对角色存在（与前端表单同口径），
	// 不存在即报错并列出可用值；kernel 离线/请求失败跳过校验（不阻塞离线创建）
	test("add --agent 不存在 → 明确报错并列出可用值（kernel 在线时校验）", async () => {
		await ensureScheduledTasksAssets(dir);
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(
					JSON.stringify({
						agents: [{ displayName: "产品经理" }, { displayName: "高级项目经理" }],
					}),
					{ headers: { "Content-Type": "application/json" } },
				),
		});
		writeFileSync(
			join(dir, "kernel.json"),
			JSON.stringify({ port: server.port, pid: process.pid }),
		);
		try {
			const r = await runCliAsync([
				"add",
				"--name",
				"坏角色",
				"--agent",
				"幽灵角色",
				"--schedule",
				'{"type":"daily","time":"09:00"}',
				"--prompt",
				"x",
			]);
			expect(r.exitCode).toBe(1);
			const out = r.stderr + r.stdout;
			expect(out).toContain("幽灵角色");
			expect(out).toContain("产品经理"); // 列出可用值
			expect(existsSync(join(dir, "tasks", "坏角色.md"))).toBe(false);
		} finally {
			server.stop(true);
		}
	});

	test("add 未传 --agent 时 env 兑底角色同样被校验", async () => {
		await ensureScheduledTasksAssets(dir);
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(
					JSON.stringify({ agents: [{ displayName: "产品经理" }] }),
					{ headers: { "Content-Type": "application/json" } },
				),
		});
		writeFileSync(
			join(dir, "kernel.json"),
			JSON.stringify({ port: server.port, pid: process.pid }),
		);
		try {
			const r = await runCliAsync(
				[
					"add",
					"--name",
					"兑底坏角色",
					"--schedule",
					'{"type":"daily","time":"09:00"}',
					"--prompt",
					"x",
				],
				{ extraEnv: { WA_PI_SCHEDULER_AGENT_ID: "幽灵角色" } },
			);
			expect(r.exitCode).toBe(1);
			expect(r.stderr + r.stdout).toContain("幽灵角色");
			expect(existsSync(join(dir, "tasks", "兑底坏角色.md"))).toBe(false);
		} finally {
			server.stop(true);
		}
	});

	test("kernel 不在线 → 跳过校验创建成功（离线创建不阻塞）", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		// kernel.json：pid=测试进程（探活通过）但端口无服务 → curl 失败 → 跳过校验
		writeFileSync(
			join(dir, "kernel.json"),
			JSON.stringify({ port: 1, pid: process.pid }),
		);
		const r = Bun.spawnSync(
			[
				process.execPath,
				cli,
				"add",
				"--name",
				"离线创建",
				"--agent",
				"任意角色",
				"--schedule",
				'{"type":"daily","time":"09:00"}',
				"--prompt",
				"x",
			],
			{ cwd: dir, env: { ...CLI_ENV, WA_PI_DIR: dir } },
		);
		expect(r.exitCode).toBe(0);
		expect(existsSync(join(dir, "tasks", "离线创建.md"))).toBe(true);
	});

	test("--agent 在可用列表 → 正常创建（守护）", async () => {
		await ensureScheduledTasksAssets(dir);
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(
					JSON.stringify({ agents: [{ displayName: "产品经理" }] }),
					{ headers: { "Content-Type": "application/json" } },
				),
		});
		writeFileSync(
			join(dir, "kernel.json"),
			JSON.stringify({ port: server.port, pid: process.pid }),
		);
		try {
			const r = await runCliAsync([
				"add",
				"--name",
				"好角色",
				"--agent",
				"产品经理",
				"--schedule",
				'{"type":"daily","time":"09:00"}',
				"--prompt",
				"x",
			]);
			expect(r.exitCode).toBe(0);
			const md = readFileSync(join(dir, "tasks", "好角色.md"), "utf8");
			expect(md).toContain('agentId: "产品经理"');
		} finally {
			server.stop(true);
		}
	});

	// —— 上下文继承字段（inheritContext/contextEpoch）CLI 同步 ——

	// set inheritContext：false 是缺省不写行、true 写入文件，其它字段不变；非 true/false 字面量 → 非零退出 + 中文提示
	test("set inheritContext：false 不写行（缺省）、true 写入文件；非法值 yes 报错", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const file = join(dir, "tasks", "继承开关.md");
		writeFileSync(
			file,
			'---\nname: "继承开关"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "老角色"\nprojectId: "__system__"\nenabled: true\n---\n\n原始指令\n',
		);
		const run = (args: string[]) =>
			Bun.spawnSync([process.execPath, cli, ...args], {
				cwd: dir,
				env: CLI_ENV,
			});

		const ok = run(["set", "继承开关", "inheritContext", "false"]);
		expect(ok.exitCode).toBe(0);
		const md = readFileSync(file, "utf8");
		expect(md).not.toContain("inheritContext");
		// 其它字段（name/agentId/prompt）不受影响
		expect(md).toContain('name: "继承开关"');
		expect(md).toContain('agentId: "老角色"');
		expect(md).toContain("原始指令");

		// 显式 true 才写行
		const on = run(["set", "继承开关", "inheritContext", "true"]);
		expect(on.exitCode).toBe(0);
		expect(readFileSync(file, "utf8")).toContain("inheritContext: true");

		// 非法值：只接受字面 true/false
		const bad = run(["set", "继承开关", "inheritContext", "yes"]);
		expect(bad.exitCode).toBe(1);
		expect(bad.stderr.toString() + bad.stdout.toString()).toContain(
			"inheritContext",
		);
	});

	// set contextEpoch：必须 ≥1 整数，0 / 1.5 均拒绝
	test("set contextEpoch 0 与 1.5 报错退出", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		writeFileSync(
			join(dir, "tasks", "代际.md"),
			'---\nname: "代际"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "__system__"\nenabled: true\n---\n\n正文\n',
		);
		const run = (args: string[]) =>
			Bun.spawnSync([process.execPath, cli, ...args], {
				cwd: dir,
				env: CLI_ENV,
			});
		for (const v of ["0", "1.5"]) {
			const r = run(["set", "代际", "contextEpoch", v]);
			expect(r.exitCode).toBe(1);
			expect(r.stderr.toString() + r.stdout.toString()).toContain(
				"contextEpoch",
			);
		}
	});

	// 内核离线 reset-context：纯文件回退，代际逐次 +1、其它字段不变，
	// 且写出的文件必须能被 shared 的 parseTaskFile 解析（CLI 与 shared 同口径的硬校验）
	test("内核离线 reset-context：代际 1→2→3，shared parseTaskFile 读回一致", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const file = join(dir, "tasks", "清上下文.md");
		writeFileSync(
			file,
			'---\nname: "清上下文"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "__system__"\nenabled: true\n---\n\n任务正文\n',
		);
		// WA_PI_DIR 指向无 kernel.json 的目录 → kernelBaseUrl 抛错 → 走离线文件回退
		const run = (args: string[]) =>
			Bun.spawnSync([process.execPath, cli, ...args], {
				cwd: dir,
				env: { ...CLI_ENV, WA_PI_DIR: join(dir, "no-kernel") },
			});
		const read = () => readFileSync(file, "utf8");

		const first = run(["reset-context", "清上下文"]);
		expect(first.exitCode).toBe(0);
		expect(first.stdout.toString() + first.stderr.toString()).toContain(
			"wa-pi 未运行",
		);
		expect(read()).toContain("contextEpoch: 2");

		const second = run(["reset-context", "清上下文"]);
		expect(second.exitCode).toBe(0);
		const afterSecond = read();
		expect(afterSecond).toContain("contextEpoch: 3");
		// 其它字段不变
		expect(afterSecond).toContain('name: "清上下文"');
		expect(afterSecond).toContain('agentId: "a"');
		expect(afterSecond).toContain("任务正文");

		// CLI 写出的文件能被 shared parseTaskFile 解析且读回一致
		const parsed = parseTaskFile(afterSecond, {
			taskId: "清上下文",
			projectId: "__system__",
			createdAt: 0,
			updatedAt: 0,
		});
		expect(parsed.contextEpoch).toBe(3);
		expect(parsed.inheritContext).toBe(false);
	});

	// 旧文件（无新字段）经任意 set 写回后不制造 inheritContext/contextEpoch 行（与 shared 同规零噪音）
	test("旧文件经 set 写回后不含 inheritContext/contextEpoch 行", async () => {
		await ensureScheduledTasksAssets(dir);
		const cli = join(dir, "cron-task.ts");
		const file = join(dir, "tasks", "旧格式.md");
		writeFileSync(
			file,
			'---\nname: "旧格式"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "__system__"\nenabled: true\n---\n\n正文\n',
		);
		const r = Bun.spawnSync(
			[process.execPath, cli, "set", "旧格式", "name", "改名"],
			{ cwd: dir, env: CLI_ENV },
		);
		expect(r.exitCode).toBe(0);
		const md = readFileSync(file, "utf8");
		expect(md).not.toContain("inheritContext");
		expect(md).not.toContain("contextEpoch");
		expect(md).toContain('name: "改名"');
	});

	// reset-context 在线路径：经桩 kernel 覆盖 200 / 404 / 500 / 项目隔离四个分支。
	// 隔离分支必须在本地拒绝——内核侧不校验任务归属，CLI 是 agent 场景下唯一的隔离屏障。
	test("reset-context 在线：200 成功 / 404 任务不存在 / 500 带状态码 / 他项目任务本地拒绝且不发请求", async () => {
		await ensureScheduledTasksAssets(dir);
		writeFileSync(
			join(dir, "tasks", "在线a.md"),
			'---\nname: "在线a"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "pa"\nenabled: true\n---\n\nx\n',
		);
		writeFileSync(
			join(dir, "tasks", "在线b.md"),
			'---\nname: "在线b"\nschedule: {"type":"daily","time":"09:00"}\nagentId: "a"\nprojectId: "pb"\nenabled: true\n---\n\nx\n',
		);
		// 桩 kernel：状态码可切换，并记录到达的请求路径（隔离分支要断言「一个请求都没发」）
		let status = 200;
		const hits: string[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				hits.push(new URL(req.url).pathname);
				return new Response(
					JSON.stringify(status === 200 ? { ok: true } : { error: "x" }),
					{ status, headers: { "Content-Type": "application/json" } },
				);
			},
		});
		// kernel.json 是 CLI 的内核发现入口（WA_PI_DIR 由 runCliAsync 指向 dir；pid 用测试进程自身以通过探活）
		writeFileSync(
			join(dir, "kernel.json"),
			JSON.stringify({ port: server.port, pid: process.pid }),
		);
		try {
			const ok = await runCliAsync(["reset-context", "在线a"]);
			expect(ok.exitCode).toBe(0);
			expect(ok.stdout).toContain("已清空任务上下文");

			// 内核返回 404（如任务文件已被别处删除）→ 明确报「任务不存在」，不谎报已清空
			status = 404;
			const notFound = await runCliAsync(["reset-context", "在线a"]);
			expect(notFound.exitCode).toBe(1);
			expect(notFound.stderr.toString() + notFound.stdout.toString()).toContain(
				"任务不存在",
			);

			// 其他失败 → 带状态码报错，agent 能据此判断是否重试
			status = 500;
			const failed = await runCliAsync(["reset-context", "在线a"]);
			expect(failed.exitCode).toBe(1);
			expect(failed.stderr.toString() + failed.stdout.toString()).toContain(
				"HTTP 500",
			);

			// 项目隔离：agent 场景（PROJECT_SCOPE=pa）清空他项目（pb）任务 → 本地拒绝，且请求根本没发出去
			status = 200;
			const hitsBefore = hits.length;
			const other = await runCliAsync(["reset-context", "在线b"], {
				extraEnv: { WA_PI_SCHEDULER_PROJECT_ID: "pa" },
			});
			expect(other.exitCode).toBe(1);
			expect(other.stderr.toString() + other.stdout.toString()).toContain(
				"不属于当前项目",
			);
			expect(hits.length).toBe(hitsBefore);
		} finally {
			server.stop(true);
		}
	});
});
