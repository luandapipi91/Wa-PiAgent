// agent-manager.test.ts — AgentManager（pi RPC 子进程架构）单元测试
//
// RPC 迁移后 AgentManager 不再 import @earendil-works/pi-coding-agent 的 SDK API：
// 每个会话对应一个 `pi --mode rpc` 子进程（RpcClient 驱动），steer/followUp 队列
// 由 kernel 自管（busy 状态机靠 agent_start/agent_settled/turn_end 事件）。
// 测试经 createClientFn 注入 FakeSessionClient（tests/fixtures/fake-session-client.ts）：
// - prompted/steered/models/thinkingLevels/aborts 记录全部调用供断言；
// - emit(e) 手动注入 pi 事件驱动状态机；autoSettle=false 模拟 agent 运行中（不自动 settled）；
// - simulateCrash() 模拟进程意外退出。
// 系统提示词经 --system-prompt <file> 传入 pi：测试同步读
// WA_PI_DIR/tmp/sysprompts/<sessionId>.md 断言组合结果（afterEach 统一清理）。
import { test, expect, mock, beforeEach, afterEach, spyOn } from "bun:test";
import {
	AgentManager,
	WA_PI_DEFAULT_SYSTEM_PROMPT,
	tryOpenMemoryCtx,
} from "../src/agent-manager";
import { ProjectStore } from "../src/project-store";
import {
	FakeSessionClient,
	fakeClientFactory,
} from "./fixtures/fake-session-client";
import {
	makeFakeMcpAdmin,
	type FakeMcpAdmin,
} from "./helpers/fake-mcp-admin";
import type { McpServerReport } from "../src/mcp-admin";
import { MCP_HARD_FILTER_ENTRY } from "../src/mcp-tool-names";
import { getBridgeSession } from "../src/bridge-registry";
import { askRegistry } from "../src/ask-registry";
import { extUiRegistry } from "../src/ext-ui-registry";
import { listAll as listPending, pendingFile } from "../src/pending-messages";
import { SkillManager } from "../src/skill-manager";
import { MemoryDao } from "../src/memory/dao";
import { openMemoryDb } from "../src/memory/db";
import { CurationStore } from "../src/memory/curation/store";
import { MemoryStore } from "../src/memory-store";
import {
	probeModelAvailability,
	registerModelGateFailure,
} from "./helpers/model-gate";
import { indexPendingMemories } from "../src/memory/vector-index";
import {
	WA_PI_DIR,
	BUILTIN_SKILLS_DIR,
	SYSTEM_PROJECT_CWD,
	DEFAULT_AGENT_TOOLS,
	BUILTIN_TOOL_DESCRIPTIONS,
} from "@wa-pi/shared";
import type { AskParams, ThinkingLevel } from "@wa-pi/shared";
import type { RpcClient, RpcClientOpts } from "../src/rpc-client";
import {
	existsSync,
	readFileSync,
	rmSync,
	mkdirSync,
	mkdtempSync,
	writeFileSync,
	openSync,
	ftruncateSync,
	closeSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { errorCodeOf } from "./helpers/kernel-error-code";

const MODEL = "anthropic/test-model";

// 测试过程产生的临时文件 / AgentManager / 系统提示词临时文件，afterEach 统一清理
const tmpPaths: string[] = [];
const managers: AgentManager[] = [];
const syspromptSessionIds: string[] = [];

beforeEach(() => {
	askRegistry.reset();
	extUiRegistry.reset();
});

afterEach(async () => {
	for (const am of managers.splice(0)) await am.disposeAll().catch(() => {});
	for (const f of tmpPaths.splice(0)) {
		try {
			rmSync(f, { force: true, recursive: true });
		} catch {
			// 尽力清理临时文件，失败静默（不干扰测试结果）
		}
	}
	for (const id of syspromptSessionIds.splice(0)) {
		try {
			rmSync(syspromptPath(id), { force: true });
		} catch {
			// 尽力清理系统提示词临时文件，失败静默
		}
	}
});

function newProjectStore() {
	const tmpFile = `/tmp/wa-pi-am-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
	tmpPaths.push(tmpFile);
	return new ProjectStore(tmpFile);
}

/** 组合系统提示词的临时文件路径（pi --system-prompt 的入参） */
function syspromptPath(sessionId: string) {
	return join(WA_PI_DIR, "tmp", "sysprompts", `${sessionId}.md`);
}

function readSysprompt(sessionId: string): string {
	return readFileSync(syspromptPath(sessionId), "utf8");
}

/** 轮询等待条件满足（发送前自动压缩检查引入异步延迟，drain 需异步等待） */
async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	while (!fn()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor 超时");
		await new Promise((r) => setTimeout(r, 5));
	}
}

type CapturedEvent = {
	sessionId: string;
	projectId: string;
	agentName: string;
	e: any;
};

interface SetupOpts {
	configStore?: any;
	memoryStore?: { getConfig(): Promise<any> };
	skillManager?: SkillManager;
	/** 注入 extensionManager 桩（getCommands 合并命令开关状态用；any 便于测试桩） */
	extensionManager?: any;
	events?: CapturedEvent[];
	/** 覆盖默认 fakeClientFactory（如慢启动 / 启动失败 / 预置消息） */
	createClientFn?: (opts: RpcClientOpts) => RpcClient;
	/** abort RPC 无响应的兜底超时（ms），透传 AgentManagerOpts.abortTimeoutMs */
	abortTimeoutMs?: number;
	/** 续跑窗口（ms）：上一次结算后多久内开始的无 user 轮算作同一次任务的续跑（透传 AgentManagerOpts.turnResumeWindowMs） */
	turnResumeWindowMs?: number;
	agentName?: string;
	/** 测试项目 cwd（默认 "/tmp"）；技能用例传入临时目录，以控制项目技能目录 <cwd>/.pi/skills */
	projectCwd?: string;
	/** 注入 fake mcpAdmin（默认空枚举）：避免单测真的 spawn `pi mcp list` */
	mcpAdmin?: FakeMcpAdmin;
	/** 注入按 cwd 解析的 fake mcpAdmin（项目作用域用例：不同 cwd 拿到不同枚举结果） */
	mcpAdminFor?: (cwd: string) => FakeMcpAdmin;
	/** MCP 工具清单延时刷新的延迟（ms）：透传 AgentManagerOpts（默认 3000，测试注入小值） */
	mcpToolRefreshDelayMs?: number;
	/** Codemode 档位固定器：测非默认档行为时注入（不传 = 生产默认 loader，
	 *  tests/setup.ts 隔离的空 settings.json → 默认 compat） */
	codemodeLevelLoader?: () => Promise<import("@wa-pi/shared").CodemodeLevel>;
}

/** 造测试项目 + 会话实体 + 注入 fake client 的 AgentManager */
async function setup(opts: SetupOpts = {}) {
	const projectStore = newProjectStore();
	const project = await projectStore.createProject({
		name: "测试",
		cwd: opts.projectCwd ?? "/tmp",
	});
	const agentName = opts.agentName ?? "dev";
	const session = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: agentName,
		title: "测试",
	});
	const fakes: FakeSessionClient[] = [];
	const am = new AgentManager({
		projectStore,
		configStore: opts.configStore ?? null,
		onEvent: (sid, pid, name, e) =>
			opts.events?.push({ sessionId: sid, projectId: pid, agentName: name, e }),
		createClientFn: opts.createClientFn ?? fakeClientFactory(fakes),
		...(opts.memoryStore ? { memoryStore: opts.memoryStore } : {}),
		...(opts.skillManager ? { skillManager: opts.skillManager } : {}),
		...(opts.extensionManager ? { extensionManager: opts.extensionManager } : {}),
		...(opts.abortTimeoutMs === undefined
			? {}
			: { abortTimeoutMs: opts.abortTimeoutMs }),
		...(opts.turnResumeWindowMs === undefined
			? {}
			: { turnResumeWindowMs: opts.turnResumeWindowMs }),
		// 默认注入空枚举的 fake mcpAdmin：真实 McpAdmin 会 spawn `pi mcp list` 真连服务器
		...(opts.mcpAdminFor
			? { mcpAdminFor: opts.mcpAdminFor }
			: { mcpAdmin: opts.mcpAdmin ?? makeFakeMcpAdmin() }),
		...(opts.mcpToolRefreshDelayMs === undefined
			? {}
			: { mcpToolRefreshDelayMs: opts.mcpToolRefreshDelayMs }),
		...(opts.codemodeLevelLoader
			? { codemodeLevelLoader: opts.codemodeLevelLoader }
			: {}),
	});
	managers.push(am);
	syspromptSessionIds.push(session.id);
	// 本文件的 prompt/steer 用例现在会写 pending WAL，一并纳入 afterEach 清理
	tmpPaths.push(pendingFile(session.id));
	return { projectStore, project, session, am, fakes };
}

/** 取参数数组中某 flag 的全部值（如 --skill a --skill b → [a, b]） */
function argValues(args: string[], flag: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === flag && i + 1 < args.length) out.push(args[i + 1]);
	}
	return out;
}

/** 慢启动工厂：start 延迟 ms 毫秒（并发 / dispose 竞态 / pendingAborts 用） */
function slowFactory(fakes: FakeSessionClient[], ms: number) {
	return (o: RpcClientOpts) => {
		const fake = new FakeSessionClient(o);
		fake.start = async () => {
			await new Promise((r) => setTimeout(r, ms));
			fake.started = true;
		};
		fakes.push(fake);
		return fake as unknown as RpcClient;
	};
}

// ─── 创建 / 缓存 / 生命周期 ─────────────────────────────────────────────────

test("ensureStarted 创建 pi rpc client 并传入会话参数（--session / --system-prompt）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	expect(fakes).toHaveLength(1);
	expect(fakes[0].started).toBe(true);
	const args = fakes[0].opts.args ?? [];
	expect(argValues(args, "--session")).toEqual([session.piSessionFile]);
	expect(argValues(args, "--system-prompt")).toEqual([
		syspromptPath(session.id),
	]);
	expect(args).toContain("--offline");
	// bridge 上下文已注册（宿主工具经 wa-pi-bridge 扩展回调 kernel）
	expect(getBridgeSession(session.id)).toBeDefined();
});

test("ensureStarted 注入 WA_PI_SCHEDULER_PROJECT_ID（定时任务归属当前会话项目）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes[0].opts.env?.WA_PI_SCHEDULER_PROJECT_ID).toBe(project.id);
});

test("ensureStarted 注入 WA_PI_SCHEDULER_AGENT_ID（定时任务默认继承当前会话角色）", async () => {
	const { project, session, am, fakes } = await setup({ agentName: "产品经理" });
	await am.ensureStarted(project.id, "产品经理", session.id);
	expect(fakes[0].opts.env?.WA_PI_SCHEDULER_AGENT_ID).toBe("产品经理");
});

test("ensureStarted 无显式 tools 时不传 --tools、用 --exclude-tools 排除 subagent（off 档现状）", async () => {
	const { project, session, am, fakes } = await setup({
		codemodeLevelLoader: async () => "off",
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const args = fakes[0].opts.args ?? [];
	expect(args).not.toContain("--tools");
	const excluded = argValues(args, "--exclude-tools").flatMap((v) =>
		v.split(","),
	);
	expect(excluded).toContain("subagent");
});

test("ensureStarted 默认档（compat）：排除式会话注入 --tools +codemode", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const args = fakes[0].opts.args ?? [];
	expect(argValues(args, "--tools")).toEqual(["+codemode"]);
});

test("ensureStarted 使用 agent 显式配置的 tools（--tools 白名单）", async () => {
	const configStore = {
		getAgent: mock(async () => ({ displayName: "dev", tools: ["read"] })),
	} as any;
	const { project, session, am, fakes } = await setup({ configStore });
	await am.ensureStarted(project.id, "dev", session.id);

	const args = fakes[0].opts.args ?? [];
	const tools = argValues(args, "--tools").flatMap((v) => v.split(","));
	expect(tools).toContain("read");
});

test("ensureStarted 复用已存在的会话（同 sessionId 不重复创建 client）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	await am.ensureStarted(project.id, "dev", session.id);

	expect(fakes).toHaveLength(1);
});

test("ensureStarted 同 sessionId 但 agentName 变化时拆除旧进程并按新 agent 重建（不错误复用旧 agent）", async () => {
	const { project, session, am, fakes } = await setup();
	// 场景：新会话页挂载时 getCommands 兜底已用默认 agent（dev）启动进程
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(1);
	expect((am as any).sessions.get(session.id).meta.agentName).toBe("dev");

	// 用户在 dropdown 切到 qa 后发送 → agent:prompt → ensureStarted(projectId, "qa", sessionId)
	await am.ensureStarted(project.id, "qa", session.id);

	// 旧进程必须被拆除，按新 agent 重建；绝不能复用 dev 进程处理 qa 的消息
	expect(fakes).toHaveLength(2);
	expect((am as any).sessions.get(session.id).meta.agentName).toBe("qa");
});

test("ensureStarted 并发调用同 sessionId 只创建一次（共享创建 Promise）", async () => {
	const fakes: FakeSessionClient[] = [];
	const { project, session, am } = await setup({
		createClientFn: slowFactory(fakes, 60),
	});

	const [a, b] = await Promise.all([
		am.ensureStarted(project.id, "dev", session.id),
		am.ensureStarted(project.id, "dev", session.id),
	]);

	expect(a).toBe(b);
	expect(fakes).toHaveLength(1);
});

test("ensureStarted 创建失败时清理 starting 锁并允许重试", async () => {
	// 第一阶段：工厂始终失败，并发调用共享同一个失败 Promise
	const failFakes: FakeSessionClient[] = [];
	let calls = 0;
	const failingFactory = (o: RpcClientOpts) => {
		calls++;
		const fake = new FakeSessionClient(o);
		fake.start = async () => {
			await new Promise((r) => setTimeout(r, 30));
			throw new Error("创建失败");
		};
		failFakes.push(fake);
		return fake as unknown as RpcClient;
	};
	const { projectStore, project, session, am } = await setup({
		createClientFn: failingFactory,
	});

	const results = await Promise.allSettled([
		am.ensureStarted(project.id, "dev", session.id),
		am.ensureStarted(project.id, "dev", session.id),
	]);
	expect(results[0].status).toBe("rejected");
	expect(results[1].status).toBe("rejected");
	expect(calls).toBe(1);

	// 第二阶段：换正常工厂，同 sessionId 能重新创建（不阻塞在失败的 Promise 上）
	const recoveryFakes: FakeSessionClient[] = [];
	const recovery = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: () => {},
		createClientFn: fakeClientFactory(recoveryFakes),
		mcpAdmin: makeFakeMcpAdmin(),
	});
	managers.push(recovery);
	await recovery.ensureStarted(project.id, "dev", session.id);
	expect(recoveryFakes).toHaveLength(1);
	expect(recoveryFakes[0].started).toBe(true);
});

test("ensureStarted 创建过程中被 dispose 时清理资源并拒绝", async () => {
	const fakes: FakeSessionClient[] = [];
	const { project, session, am } = await setup({
		createClientFn: slowFactory(fakes, 60),
	});

	const startPromise = am.ensureStarted(project.id, "dev", session.id);
	// 在创建完成前 dispose，模拟 session:delete 与 agent:prompt 并发
	await am.disposeSession(session.id);

	await expect(startPromise).rejects.toThrow("会话已清理");
	expect(fakes).toHaveLength(1);
	expect(fakes[0].alive).toBe(false); // client 已被 dispose
});

test("isSessionActive 在 prompt 排队且冷启动期间返回 true（新建会话发送消息场景）", async () => {
	const fakes: FakeSessionClient[] = [];
	const { project, session, am } = await setup({
		createClientFn: slowFactory(fakes, 100),
	});

	// 发起创建但不 await——模拟前端 POST /prompt 后 GET /messages 并发到达 kernel
	const startPromise = am.ensureStarted(project.id, "dev", session.id);

	// 让事件循环进入 _createSession（starting.set 已在 ensureStarted 中同步执行）
	await new Promise((r) => setTimeout(r, 10));

	// 冷启动进行中 + prompt 排队中（agent:prompt 的 _promptLocks 命中）：
	// GET /messages 的 isActive 应返回 true，防止前端 setActiveStatus(false)
	// 错误清除乐观 thinking 状态（新建会话时"正在思考"闪退 bug 的根因）
	expect(am.isSessionActive(session.id, true)).toBe(true);

	// 等待创建完成
	await startPromise;

	// 创建完成后、prompt 之前，busy 恢复 false（_sendPromptNow 尚未调用）
	expect(am.isSessionActive(session.id, true)).toBe(false);
});

test("isSessionActive 在冷启动但无 prompt 排队时返回 false（打开历史会话场景，回归）", async () => {
	const fakes: FakeSessionClient[] = [];
	const { project, session, am } = await setup({
		createClientFn: slowFactory(fakes, 100),
	});

	// 打开历史会话：getCommands / prewarm 触发冷启动（无 prompt 排队），
	// GET /messages 的 isActive 必须为 false——否则前端 setActiveStatus(true)
	// 会把 idle 历史会话误标 thinking，且冷启动完成后无 agent 事件复位，
	// 导致会话列表项永久转圈（回归：da7acb15 用 starting.has 一刀切）
	const startPromise = am.ensureStarted(project.id, "dev", session.id);
	await new Promise((r) => setTimeout(r, 10));

	expect(am.isSessionActive(session.id, false)).toBe(false);

	// 冷启动完成后仍非 busy（无 prompt）
	await startPromise;
	expect(am.isSessionActive(session.id, false)).toBe(false);
});

test("isSessionActive 在 handle.busy 时短路返回 true（即使无 prompt 排队）", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// 手动置 busy 模拟 agent 正在处理（agent_start 后 agent_settled 前）
	const handle = (am as any).sessions.get(session.id);
	handle.busy = true;

	// busy 优先：promptQueued=false 也应返回 true（会话确实在处理中）
	expect(am.isSessionActive(session.id, false)).toBe(true);
	expect(am.isSessionActive(session.id, true)).toBe(true);
});

test("dispose 竞态下 getMessages 失败：不打印「拉取历史消息失败」（预期路径静默）", async () => {
	const fakes: FakeSessionClient[] = [];
	const { project, session, am } = await setup({
		// start 慢 + getMessages 失败：模拟 dispose 打断拉取历史消息的竞态
		createClientFn: (o) => {
			const fake = new FakeSessionClient(o);
			fake.start = async () => {
				await new Promise((r) => setTimeout(r, 60));
				fake.started = true;
			};
			fake.getMessagesError = new Error(
				"pi rpc 进程已退出 (code=null, signal=SIGTERM)",
			);
			fakes.push(fake);
			return fake as unknown as RpcClient;
		},
	});

	const logs: string[] = [];
	const origError = console.error;
	console.error = (...args: unknown[]) => logs.push(String(args[0]));
	try {
		const startPromise = am.ensureStarted(project.id, "dev", session.id);
		await am.disposeSession(session.id);
		await expect(startPromise).rejects.toThrow("会话已清理");
	} finally {
		console.error = origError;
	}

	// 核心断言：dispose 打断 getMessages 是预期路径，不应打印拉取失败日志
	expect(logs.some((l) => l.includes("拉取历史消息失败"))).toBe(false);
});

test("非 dispose 的 getMessages 失败：仍打印「拉取历史消息失败」（真异常保留）", async () => {
	const fakes: FakeSessionClient[] = [];
	const { project, session, am } = await setup({
		createClientFn: (o) => {
			const fake = new FakeSessionClient(o);
			fake.getMessagesError = new Error("进程崩溃");
			fakes.push(fake);
			return fake as unknown as RpcClient;
		},
	});

	const logs: string[] = [];
	const origError = console.error;
	console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
	try {
		// 非 dispose：ensureStarted 应成功（getMessages 兜底 messages=[]），但仍打印拉取失败
		await am.ensureStarted(project.id, "dev", session.id);
	} finally {
		console.error = origError;
	}

	expect(logs.some((l) => l.includes("拉取历史消息失败"))).toBe(true);
	expect(logs.some((l) => l.includes("进程崩溃"))).toBe(true);
});

test("创建期间收到的 abort 在 client 就绪后立即执行（pendingAborts）", async () => {
	const { project, session, am, fakes } = await setup();

	const startPromise = am.ensureStarted(project.id, "dev", session.id);
	// _createSession 尚在 projectStore.load 阶段（client 未注册）→ 走 pendingAborts 标记
	await am.abort(session.id);
	await startPromise;

	expect(fakes).toHaveLength(1);
	expect(fakes[0].aborts).toBe(1);
});

test("disposeSession 清理 client / bridge 上下文 / 系统提示词临时文件 / 脏标记", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const promptFile = syspromptPath(session.id);
	expect(existsSync(promptFile)).toBe(true);

	am.markSkillsDirty();
	expect((am as any).skillDirty.has(session.id)).toBe(true);

	await am.disposeSession(session.id);

	expect(fakes[0].alive).toBe(false);
	expect(getBridgeSession(session.id)).toBeUndefined();
	expect((am as any).sessions.has(session.id)).toBe(false);
	expect((am as any).skillDirty.has(session.id)).toBe(false);
	// promptFile 的 rm 是 fire-and-forget，轮询等待落地
	const deadline = Date.now() + 2000;
	while (existsSync(promptFile) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 20));
	}
	expect(existsSync(promptFile)).toBe(false);
});

test("disposeSession 对运行中（busy）会话先温和 abort 再拆除（删除≠强杀）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	// 模拟 agent 运行中：agent_start 后不 settled（busy=true）
	fakes[0].emit({ type: "agent_start" });
	expect(am.isSessionBusy(session.id)).toBe(true);

	await am.disposeSession(session.id);

	// 先温和停止：client.abort RPC 被调用（清队列 + 停 agent loop + 合成 agent_end）
	expect(fakes[0].aborts).toBe(1);
	// 随后照常拆除：进程 dispose、Map 清理
	expect(fakes[0].alive).toBe(false);
	expect((am as any).sessions.has(session.id)).toBe(false);
});

test("disposeSession 在冷启动窗口调用：启动完成后拆除且先收到 abort（防孤儿进程）", async () => {
	const fakes: FakeSessionClient[] = [];
	const { project, session, am } = await setup({
		createClientFn: slowFactory(fakes, 80),
	});
	const startPromise = am.ensureStarted(project.id, "dev", session.id);
	// handle 提前注册（client.start() 之前）→ 此刻即真实场景的「proc 未就绪」窗口：
	// rpc-client.dispose() 对未就绪 proc 是 no-op，不先 abort 进程就会照常起来跑完任务成孤儿
	await waitFor(() => (am as any).sessions.has(session.id));
	await am.disposeSession(session.id);
	// SESSION_DISPOSED 抛出属预期（dispose 与冷启动并发）
	await startPromise.catch(() => {});

	expect(fakes[0].aborts).toBe(1);
	expect(fakes[0].alive).toBe(false);
	expect((am as any).sessions.has(session.id)).toBe(false);
});

test("disposeSession：abort RPC 无响应时超时强杀兜底（删除不卡死 + 合成 agent_end）", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({
		abortTimeoutMs: 50,
		events,
	});
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].emit({ type: "agent_start" });
	fakes[0].hangAbort = true; // 模拟 pi agent loop 卡死：abort RPC 永不响应

	await am.disposeSession(session.id); // 应在超时后返回，不悬挂

	expect(fakes[0].alive).toBe(false);
	expect((am as any).sessions.has(session.id)).toBe(false);
	// 超时强杀路径合成 message_end(error) + agent_end：其他端/视图退出思考态
	const types = events
		.filter((e) => e.sessionId === session.id)
		.map((e) => e.e.type);
	expect(types).toContain("agent_end");
});

// ─── prompt / 模型 / thinking ───────────────────────────────────────────────

test("prompt — 未选择模型时抛错", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	await expect(am.prompt(session.id, "你好")).rejects.toThrow();
	expect(await errorCodeOf(am.prompt(session.id, "你好"))).toBe(
		"model.notSelected",
	);
});

test("prompt — agent 空闲且无排队 → 直接 prompt", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	await am.prompt(session.id, "你好", { model: MODEL });

	expect(fakes[0].prompted).toEqual(["你好"]);
});

// ─── /compact 压缩上下文命令 ───────────────────────────────────────────────
// 背景：pi RPC 模式不解析内置斜杠命令（只有交互模式解析，见 pi.dev/docs/latest/rpc），
// /compact 文本若按普通 prompt 发出会被当作 user 消息发给 LLM，压缩从不发生。
// kernel 必须拦截 /compact 前缀并显式转 compact RPC。

test("prompt — /compact 文本 → 调 compact RPC 而非 prompt（RPC 模式不解析内置斜杠命令）", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);

	await am.prompt(session.id, "/compact", { model: MODEL });

	expect(fakes[0].prompted).toEqual([]); // 绝不能当普通消息发给 LLM
	expect(fakes[0].compacted).toEqual([{ customInstructions: undefined }]);
	// 压缩不产生 agent_start/agent_end：kernel 需合成 agent_end 让前端退出思考态 + 刷新 token
	const types = events.map((x) => x.e.type);
	expect(types).toContain("agent_end");
	// 合成事件必须带 synthetic 标记：前端据此跳过「任务完成」音效/青蛙（否则 /compact 也叫一声）
	const compactEnd = events.find((x) => x.e.type === "agent_end")!;
	expect((compactEnd.e as { synthetic?: boolean }).synthetic).toBe(true);
});

test("prompt — /compact 带自定义指令 → customInstructions 透传", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	await am.prompt(session.id, "/compact 只保留关键决策", { model: MODEL });

	expect(fakes[0].prompted).toEqual([]);
	expect(fakes[0].compacted).toEqual([{ customInstructions: "只保留关键决策" }]);
});

test("prompt — 非 /compact 前缀（如 /compactify）不受影响，正常走 prompt", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	await am.prompt(session.id, "/compactify 代码", { model: MODEL });

	expect(fakes[0].compacted).toEqual([]);
	expect(fakes[0].prompted).toEqual(["/compactify 代码"]);
});

test("prompt — 压缩完成后 drain 压缩期间排队消息（合成 agent_settled）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	// 预热：触发命令清单拉取，避免与 /compact 的 _fetchCommands 竞态
	await am.prompt(session.id, "预热", { model: MODEL });
	fake.compactDelayMs = 30; // 模拟长压缩：挂起 30ms，期间用户消息排队

	const p1 = am.prompt(session.id, "/compact", { model: MODEL });
	await am.prompt(session.id, "压缩完再答", { model: MODEL });
	await p1;
	// 压缩完成后合成 agent_settled 触发 drain（发送前自动压缩检查引入异步延迟，轮询等待）
	await waitFor(() => fake.prompted.length === 2);

	expect(fake.compacted).toEqual([{ customInstructions: undefined }]);
	expect(fake.prompted).toEqual(["预热", "压缩完再答"]);
});

test("prompt — compact 失败 → 只合成 agent_end（退出思考态），失败文案由前端 compaction_end 展示", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].nextCompactError = new Error(
		"Nothing to compact (session too small)",
	);

	await am.prompt(session.id, "/compact", { model: MODEL });

	// 失败详情由 pi 的 compaction_end{errorMessage} 事件负责展示（前端 compaction_end case），
	// kernel 不再合成 message_end 错误（避免同一失败两条消息）
	const msgEnd = events.find(
		(x) => x.e.type === "message_end" && x.e.message?.stopReason === "error",
	);
	expect(msgEnd).toBeUndefined();
	// 仅合成 agent_end 退出思考态
	const types = events.map((x) => x.e.type);
	expect(types).toContain("agent_end");
	expect(types).not.toContain("agent_settled");
	// 合成事件必须带 synthetic 标记（前端不播完成音效）
	const failEnd = events.find((x) => x.e.type === "agent_end")!;
	expect((failEnd.e as { synthetic?: boolean }).synthetic).toBe(true);
	expect(fakes[0].prompted).toEqual([]);
});

test("prompt — 未启动的会话入 pending WAL（不抛错不丢消息）", async () => {
	const { am } = await setup();
	// 2026-10-08 P0 修复：handle 不存在（冷启动/重建交接窗口）时不再 throw——
	// 旧行为抛错意味着消息无落盘、无重试（事故静默丢失缺口之一）。改为先落
	// pending WAL，进程 ready 后由 _createSession 末尾的 drain 自动重投。
	tmpPaths.push(pendingFile("nonexistent"));
	await expect(
		am.prompt("nonexistent", "你好", { model: MODEL }),
	).resolves.toBeUndefined();
	const pendings = await listPending("nonexistent");
	expect(pendings).toHaveLength(1);
	expect(pendings[0].text).toBe("你好");
});

test("prompt — 「provider/modelId」按第一个 / 拆分调 setModel", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	await am.prompt(session.id, "你好", { model: "anthropic/claude-x" });
	expect(fakes[0].models.at(-1)).toEqual({
		provider: "anthropic",
		modelId: "claude-x",
	});

	// modelId 允许含 "/"
	await am.prompt(session.id, "你好", { model: "openai/gpt-4o/2024" });
	expect(fakes[0].models.at(-1)).toEqual({
		provider: "openai",
		modelId: "gpt-4o/2024",
	});
});

test("prompt — 裸 modelId 经 get_available_models 解析 provider", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].availableModels = [{ id: "deepseek-chat", provider: "deepseek" }];

	await am.prompt(session.id, "你好", { model: "deepseek-chat" });
	expect(fakes[0].models.at(-1)).toEqual({
		provider: "deepseek",
		modelId: "deepseek-chat",
	});

	await expect(
		am.prompt(session.id, "你好", { model: "no-such-model" }),
	).rejects.toThrow();
	expect(
		await errorCodeOf(am.prompt(session.id, "你好", { model: "no-such-model" })),
	).toBe("model.parseFailed");
});

test("prompt — thinking level 映射（default→medium，disabled→off，max→xhigh）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const cases: Array<[ThinkingLevel, string]> = [
		["default", "medium"],
		["disabled", "off"],
		["high", "high"],
		["max", "xhigh"],
	];
	for (const [input, expected] of cases) {
		await am.prompt(session.id, "你好", { model: MODEL, thinking: input });
		expect(fakes[0].thinkingLevels.at(-1)).toBe(expected);
	}
});

// ─── 附件构建 prompt 文本 ───────────────────────────────────────────────────

test("prompt — 图片附件转为 ImageContent 并经 client.prompt(text, { images }) 发送", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const imgPath = `/tmp/wa-pi-img-${Date.now()}.png`;
	tmpPaths.push(imgPath);
	writeFileSync(imgPath, Buffer.from("fake-image-bytes"));

	await am.prompt(session.id, "描述这张图", {
		model: MODEL,
		attachments: [{ kind: "image", path: imgPath, name: "示例.png", size: 0 }],
	});

	expect(fakes[0].prompted).toHaveLength(1);
	const text = fakes[0].prompted[0];
	expect(text).toContain("描述这张图");
	expect(text).toContain("Attachments:");
	expect(text).toContain(`path:${imgPath}`);
	// 图片必须真正发给 pi：作为 ImageContent 传给 client.prompt(text, { images })
	expect(fakes[0].promptImages).toHaveLength(1);
	expect(fakes[0].promptImages[0]).toEqual([
		{
			type: "image",
			mimeType: "image/png",
			data: Buffer.from("fake-image-bytes").toString("base64"),
		},
	]);
});

test("prompt — 图片附件读取失败时降级为纯文本引用，不阻塞发送", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const imgPath = `/tmp/wa-pi-img-missing-${Date.now()}.png`;
	tmpPaths.push(imgPath);

	await am.prompt(session.id, "描述这张图", {
		model: MODEL,
		attachments: [{ kind: "image", path: imgPath, name: "示例.png", size: 0 }],
	});

	expect(fakes[0].prompted).toHaveLength(1);
	// 文件不存在：images 为空数组（不传图片），但消息正常发送
	expect(fakes[0].promptImages[0]).toEqual([]);
});

test("prompt — 单张图片超过 3.5MB 上限回退为附件，不内联", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// 一张 4MB 的图：超过单张 3.5MB 上限
	const imgPath = `/tmp/wa-pi-img-oversize-${Date.now()}.png`;
	tmpPaths.push(imgPath);
	const fd = openSync(imgPath, "w");
	ftruncateSync(fd, 4 * 1024 * 1024);
	closeSync(fd);

	await am.prompt(session.id, "描述这张图", {
		model: MODEL,
		attachments: [
			{ kind: "image", path: imgPath, name: "大图.png", size: 4 * 1024 * 1024 },
		],
	});

	expect(fakes[0].prompted).toHaveLength(1);
	// 文本引用保留，但 images 为空（不内联）
	expect(fakes[0].prompted[0]).toContain(`path:${imgPath}`);
	expect(fakes[0].promptImages[0]).toEqual([]);
});

test("prompt — 超过 3.5MB 但 ≤30MB 的真实图片用 bun:image 压缩为 webp 内联", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// 生成一张真实可解码的 >3.5MB JPEG：本测试 fixtures 里的超高清壁纸（3840x2160）作源图，
	// 放大编码成 JPEG 后尾部补零到 4MB——JPEG 解码器忽略 EOI 后的填充字节，Bun.Image 仍可解码并压缩。
	// 路径用相对路径（测试自身 fixtures），不跨包依赖 desktop 资源，也不依赖平台绝对路径——
	// 原实现硬编码 Windows 绝对路径（H:/workspace/...）导致 mac/Linux 上 ENOENT。
	const srcImg = join(import.meta.dir, "fixtures/test-wallpaper.jpg");
	const imgPath = `/tmp/wa-pi-img-compress-${Date.now()}.jpg`;
	tmpPaths.push(imgPath);
	const raw = await Bun.file(srcImg).bytes();
	const small = await new Bun.Image(raw)
		.resize(2000, 2000, { fit: "inside" })
		.jpeg({ quality: 90 })
		.bytes();
	writeFileSync(imgPath, small);
	// 尾部补零到 4MB > 3.5MB 单张上限（仍可解码）。
	// 用追加写而非 ftruncate：Windows 对 "a" 模式 fd 的 ftruncate 报 EPERM。
	const pad = 4 * 1024 * 1024 - small.length;
	if (pad > 0) writeFileSync(imgPath, Buffer.alloc(pad), { flag: "a" });

	await am.prompt(session.id, "压缩这张大图", {
		model: MODEL,
		attachments: [
			{ kind: "image", path: imgPath, name: "大图.jpg", size: 4 * 1024 * 1024 },
		],
	});

	expect(fakes[0].prompted).toHaveLength(1);
	// 文本仍保留 path: 路径 引用
	expect(fakes[0].prompted[0]).toContain(`path:${imgPath}`);
	// 图片被压缩为 webp 内联（mimeType 变为 image/webp，data 为 base64）
	expect(fakes[0].promptImages[0]).toHaveLength(1);
	const img = fakes[0].promptImages[0][0];
	expect(img.type).toBe("image");
	expect(img.mimeType).toBe("image/webp");
	expect(typeof img.data).toBe("string");
	// 压缩后 base64 解码的字节应远小于原始 4MB（≤3MB 目标）
	const decoded = Buffer.from(img.data, "base64");
	expect(decoded.length).toBeLessThanOrEqual(3 * 1024 * 1024);
});

test("prompt — 超过 30MB 的图片直接降级为附件，不做无谓压缩", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// 一张 31MB 的零填充 PNG：超过 30MB 压缩源上限，直接降级
	const imgPath = `/tmp/wa-pi-img-huge-${Date.now()}.png`;
	tmpPaths.push(imgPath);
	const fd = openSync(imgPath, "w");
	ftruncateSync(fd, 31 * 1024 * 1024);
	closeSync(fd);

	await am.prompt(session.id, "描述这张超大的图", {
		model: MODEL,
		attachments: [
			{ kind: "image", path: imgPath, name: "超大图.png", size: 31 * 1024 * 1024 },
		],
	});

	expect(fakes[0].prompted).toHaveLength(1);
	expect(fakes[0].prompted[0]).toContain(`path:${imgPath}`);
	// 直接降级：images 为空
	expect(fakes[0].promptImages[0]).toEqual([]);
});

test("prompt — 图片累计大小超过上限时，超出部分回退为附件（path: 路径 引用）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// 4 张 3MB 的图：单张 < 3.5MB 上限通过，但累计 12MB > 10MB 总量上限
	const mkImg = (tag: string) => {
		const p = `/tmp/wa-pi-img-${tag}-${Date.now()}.png`;
		tmpPaths.push(p);
		const fd = openSync(p, "w");
		ftruncateSync(fd, 3 * 1024 * 1024);
		closeSync(fd);
		return p;
	};
	const paths = [mkImg("a"), mkImg("b"), mkImg("c"), mkImg("d")];

	await am.prompt(session.id, "看这些图", {
		model: MODEL,
		attachments: paths.map((path, i) => ({
			kind: "image" as const,
			path,
			name: `图${i + 1}.png`,
			size: 3 * 1024 * 1024,
		})),
	});

	expect(fakes[0].prompted).toHaveLength(1);
	// 4 张图全部保留 path: 路径 文本引用（无论是否内联）
	const text = fakes[0].prompted[0];
	for (const p of paths) {
		expect(text).toContain(`path:${p}`);
	}
	// 前三张（9MB ≤ 10MB）内联为 ImageContent，第四张超累计上限回退为附件
	expect(fakes[0].promptImages[0]).toHaveLength(3);
	for (const img of fakes[0].promptImages[0]) {
		expect(img).toEqual({
			type: "image",
			mimeType: "image/png",
			data: expect.any(String),
		});
	}
});

test("prompt — agent 运行中排队消息携带图片，agent_settled 后 drain 仍携带 images", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;

	await am.prompt(session.id, "第一条", { model: MODEL });
	expect(fake.prompted).toEqual(["第一条"]);

	const imgPath = `/tmp/wa-pi-img-queue-${Date.now()}.png`;
	tmpPaths.push(imgPath);
	writeFileSync(imgPath, Buffer.from("queue-image"));
	await am.prompt(session.id, "第二条", {
		model: MODEL,
		attachments: [{ kind: "image", path: imgPath, name: "队列图.png", size: 0 }],
	});
	expect(fake.prompted).toEqual(["第一条"]); // busy 中不直接 prompt，进队列

	fake.emit({ type: "agent_settled" });
	await waitFor(() => fake.prompted.length === 2);
	expect(fake.prompted[1]).toContain("第二条");
	expect(fake.promptImages[1]).toEqual([
		{
			type: "image",
			mimeType: "image/png",
			data: Buffer.from("queue-image").toString("base64"),
		},
	]);
});

test("prompt — snippet 附件内容直接内联", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	await am.prompt(session.id, "总结这段代码", {
		model: MODEL,
		attachments: [{ kind: "snippet", name: "代码片段", content: "const x = 1;" }],
	});

	expect(fakes[0].prompted).toHaveLength(1);
	expect(fakes[0].prompted[0]).toContain("[片段: 代码片段]\nconst x = 1;");
	expect(fakes[0].prompted[0]).toContain("总结这段代码");
});

// ─── kernel 队列语义（steer / followUp） ────────────────────────────────────

test("prompt — agent 运行中 → 进本地 followUpList，agent_settled 后 drain", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;

	await am.prompt(session.id, "第一条", { model: MODEL });
	expect(fake.prompted).toEqual(["第一条"]);

	await am.prompt(session.id, "第二条", { model: MODEL });
	// busy 中不直接 prompt，进本地 followUpList
	expect(fake.prompted).toEqual(["第一条"]);

	// agent_settled → drain 一条（发送前自动压缩检查引入异步延迟，轮询等待）
	fake.emit({ type: "agent_settled" });
	await waitFor(() => fake.prompted.length === 2);
	expect(fake.prompted).toEqual(["第一条", "第二条"]);
});

test("steerMessage — busy 时调 pi steer()，空闲时降级为 prompt()", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];

	// 空闲 → prompt()
	await am.steerMessage(session.id, "空闲引导");
	expect(fake.prompted).toEqual(["空闲引导"]);
	expect(fake.steered).toEqual([]);

	// busy → steer()
	fake.autoSettle = false;
	await am.prompt(session.id, "进行中", { model: MODEL });
	await am.steerMessage(session.id, "引导消息");
	expect(fake.steered).toEqual(["引导消息"]);
});

test("abort 中断当前运行但保留排队列表（队列暂停，不自动续跑）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;

	await am.prompt(session.id, "进行中", { model: MODEL });
	// 忙时发送排队消息
	await am.prompt(session.id, "排队A", { model: MODEL });
	await am.prompt(session.id, "排队B", { model: MODEL });

	await am.abort(session.id);
	expect(fake.aborts).toBe(1);
	// 2026-11-18 语义修正：停止只中断当前轮，排队消息保留（丢队列归「清空」管）
	const handle = (am as any).sessions.get(session.id);
	expect(handle.followUpList.map((e: any) => e.text)).toEqual([
		"排队A",
		"排队B",
	]);
});

test("用户主动停止：pi 的真实 agent_end 被标 synthetic（前端不响完成音效、不蹦青蛙）", async () => {
	// 真实管道时序：pi 的 abort RPC 响应（waitForIdle 返回）在被中止轮 agent_end 之后
	// 才写入同一 stdout 管道，所以标记必须发生在 abort 结算前——事件先到、响应后到。
	let releaseAbort!: () => void;
	const gate = new Promise<void>((r) => (releaseAbort = r));
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;
	fake.abortGate = gate;

	await am.prompt(session.id, "跑一个长任务", { model: MODEL });
	const aborting = am.abort(session.id);
	await waitFor(() => fake.aborts > 0); // abort RPC 已发出（userAborted 已置位）

	// pi 在响应 abort 前广播被中止轮的真实 agent_end（willRetry:false）——必须标 synthetic，
	// 否则前端按「任务完成」播提示音 + 蹦青蛙
	fake.emit({ type: "agent_end", messages: [], willRetry: false });
	const endedBeforeSettle = events.filter((e) => e.e.type === "agent_end");
	releaseAbort();
	await aborting;

	expect(endedBeforeSettle).toHaveLength(1);
	expect(endedBeforeSettle[0].e.synthetic).toBe(true);
});

test("停止竞态：被中止轮自己的 agent_start 不得清中止标记（agent_end 仍标 synthetic）", async () => {
	// 用户在 pi 回合尚在启动时点停止：pi 仍会广播该轮 agent_start（见 pi _handleAgentEvent
	// 对 _agentRunAbortRequested 的处理：agent_start 到达即再次 abort），随后广播 agent_end。
	// 该 agent_start 属于被中止轮，不得清 userAborted——否则 agent_end 漏标 synthetic，
	// 前端按「任务完成」播青蛙叫（用户报告：主动停止也青蛙叫）。
	let releaseAbort!: () => void;
	const gate = new Promise<void>((r) => (releaseAbort = r));
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;
	fake.abortGate = gate;

	await am.prompt(session.id, "跑一个长任务", { model: MODEL });
	const aborting = am.abort(session.id);
	await waitFor(() => fake.aborts > 0);
	fake.emit({ type: "agent_start" }); // 被中止轮自己的 agent_start（竞态窗口）
	fake.emit({ type: "agent_end", messages: [], willRetry: false });
	const endedBeforeSettle = events.filter((e) => e.e.type === "agent_end");
	releaseAbort();
	await aborting;

	expect(endedBeforeSettle).toHaveLength(1);
	expect(endedBeforeSettle[0].e.synthetic).toBe(true);
});

test("空闲时停止：标记在 abort 结算后清位，下一轮真实完成不误标 synthetic", async () => {
	// pi 空闲时点停止不会有任何 pi agent_end（kernel 合成兑底走 opts.onEvent 直发、
	// 不经 _onSessionEvent 消费标记），标记必须在 abort 结算时清掉——否则泄漏到下一轮
	// 真实完成的 agent_end 被误标 synthetic，真完成被静音。
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;

	await am.prompt(session.id, "跑一个任务", { model: MODEL });
	await am.abort(session.id);
	expect((am as any).sessions.get(session.id)?.userAborted).toBe(false);

	events.length = 0; // 丢弃 abort 兑底合成的 agent_end，只看下一轮
	fake.emit({ type: "agent_start" });
	fake.emit({ type: "agent_end", messages: [], willRetry: false });
	const ended = events.filter((e) => e.e.type === "agent_end");
	expect(ended).toHaveLength(1);
	expect(ended[0].e.synthetic).toBeUndefined();
});

test("正常完成（未 abort）：agent_end 不带 synthetic（照常播提示音 + 蹦青蛙）", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].autoSettle = false;

	await am.prompt(session.id, "跑一个任务", { model: MODEL });
	fakes[0].emit({ type: "agent_end", messages: [], willRetry: false });
	const ended = events.filter((e) => e.e.type === "agent_end");
	expect(ended).toHaveLength(1);
	expect(ended[0].e.synthetic).toBeUndefined();
});

test("abort 级联中止登记的子代理（subagentAborts 全部触发并清空）", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const handle = (am as any).sessions.get(session.id);
	// 模拟一个在跑的子代理派发登记
	const controller = new AbortController();
	handle.subagentAborts.add(controller);

	await am.abort(session.id);
	expect(controller.signal.aborted).toBe(true);
	expect(handle.subagentAborts.size).toBe(0);
});

test("steerMessage — busy 时立即调 pi steer()", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;

	await am.prompt(session.id, "进行中", { model: MODEL }); // busy
	await am.steerMessage(session.id, "引导一下");

	// 新版 steerMessage 直接调 client.steer()，不再经过 kernel 队列
	expect(fake.steered).toEqual(["引导一下"]);
});

test("steerMessage — idle 时直接 prompt 生效", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	am.steerMessage(session.id, "引导一下");
	// client.prompt 为异步链路：轮询等待生效（单跳 sleep 在负载下会偶发不达 → 假红）
	const deadline = Date.now() + 2000;
	while (fakes[0].prompted.length === 0 && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 10));
	}

	expect(fakes[0].prompted).toEqual(["引导一下"]);
});

test("abort 保留 followUpList 并中断当前运行", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;

	await am.prompt(session.id, "进行中", { model: MODEL });
	await am.prompt(session.id, "排队", { model: MODEL });
	expect(am.isSessionStreaming(session.id)).toBe(true);

	await am.abort(session.id);

	expect(fake.aborts).toBe(1);
	expect(am.isSessionStreaming(session.id)).toBe(false);
	// 2026-11-18 语义修正：停止只中断当前轮，排队消息保留（丢队列归「清空」管）
	const handle = (am as any).sessions.get(session.id);
	expect(handle.followUpList.map((e: any) => e.text)).toEqual(["排队"]);
});

test("abort RPC 无响应时 abort() 不再自动强杀：进程存活、无合成 agent_end，等用户显式强行停止", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({
		events,
		abortTimeoutMs: 50,
	});
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.emit({ type: "agent_start" }); // 运行中（已收到 agent_start，避开 prompt 后 50ms 的「未启动」兑底）
	fake.hangAbort = true; // 模拟 abort 不应答（LLM 挂住 / 冷启动 preflight 很慢）
	expect(am.isSessionStreaming(session.id)).toBe(true);

	// 不 await：abort() 不得挂死，也不得自行强杀（用户停止路径不设自动超时）
	const pendingAbort = am.abort(session.id);
	await new Promise((r) => setTimeout(r, 150));
	// 已超过旧 abortTimeoutMs 仍不杀：进程存活、会话在 Map、无合成终态
	expect(fake.aborts).toBe(1);
	expect(fake.alive).toBe(true);
	expect((am as any).sessions.has(session.id)).toBe(true);
	expect(events.filter((c) => c.e.type === "agent_end")).toHaveLength(0);

	// 用户显式强行停止：立即杀进程 + 合成终态
	await am.forceStop(session.id);
	expect(fake.alive).toBe(false);
	expect((am as any).sessions.has(session.id)).toBe(false);
	expect(am.isSessionStreaming(session.id)).toBe(false);
	const ends = events.filter((c) => c.e.type === "agent_end");
	expect(ends).toHaveLength(1);
	expect((ends[0]!.e as any).synthetic).toBe(true);
	const msgEnd = events.find((c) => c.e.type === "message_end");
	expect((msgEnd!.e as any).message.errorMessage).toContain("已强行停止");

	// 挂起的 abort 随进程退出 reject 后续跑：守卫保证不再合成第二个 agent_end
	await pendingAbort;
	expect(events.filter((c) => c.e.type === "agent_end")).toHaveLength(1);
});

test("forceStop() 可直接调用（无在途 abort）：立即杀进程 + 合成 agent_end", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].emit({ type: "agent_start" });
	expect(am.isSessionStreaming(session.id)).toBe(true);

	await am.forceStop(session.id);

	expect(fakes[0].alive).toBe(false);
	expect((am as any).sessions.has(session.id)).toBe(false);
	expect(events.filter((c) => c.e.type === "agent_end")).toHaveLength(1);
});

test("forceStop() 打在 starting 窗口：进程就绪后立即拆除（SESSION_DISPOSED），不跑排队消息", async () => {
	// 用门闸把 client.start() 挂住，模拟冷启动 2-5s 内进程尚未就绪
	let releaseStart!: () => void;
	const startGate = new Promise<void>((r) => {
		releaseStart = r;
	});
	const fakes: FakeSessionClient[] = [];
	const { project, session, am } = await setup({
		createClientFn: (opts) => {
			const fake = fakeClientFactory(fakes)(opts) as unknown as FakeSessionClient;
			const realStart = fake.start.bind(fake);
			fake.start = async () => {
				await startGate;
				await realStart();
			};
			return fake as any;
		},
	});
	const starting = am.ensureStarted(project.id, "dev", session.id);
	// 此时 client.start() 仍挂起：forceStop 无 handle 可杀，只能登记待拆
	await am.forceStop(session.id);
	releaseStart();
	await expect(starting).rejects.toMatchObject({ code: "SESSION_DISPOSED" });
	expect(fakes[0].alive).toBe(false);
	expect((am as any).sessions.has(session.id)).toBe(false);
});

test("forceStop() 打在 start() 在飞窗口（handle 已注册、进程未就绪）：标记 disposed，就绪后以 SESSION_DISPOSED 退出、不重投排队消息", async () => {
	// 与上一例不同：等到 _createSession 已把 handle 放进 Map、正卡在 client.start() 时再强停。
	// 这是冷启动 2-5s 内用户点「强行停止」的真实主窗口（走 forceStop 的 handle 分支）。
	let releaseStart!: () => void;
	const startGate = new Promise<void>((r) => {
		releaseStart = r;
	});
	const fakes: FakeSessionClient[] = [];
	const { project, session, am } = await setup({
		createClientFn: (opts) => {
			const fake = fakeClientFactory(fakes)(opts) as unknown as FakeSessionClient;
			const realStart = fake.start.bind(fake);
			fake.start = async () => {
				await startGate;
				await realStart();
			};
			return fake as any;
		},
	});
	const starting = am.ensureStarted(project.id, "dev", session.id);
	await waitFor(() => (am as any).sessions.has(session.id));
	await am.forceStop(session.id);
	expect(fakes[0].alive).toBe(false);
	expect((am as any).sessions.has(session.id)).toBe(false);

	// start() 迟到返回：若未标记 disposed，_createSession 会继续 drain 排队消息并 resolve；
	// 标记后在 disposed 检查处以 SESSION_DISPOSED 干净退出。
	releaseStart();
	await expect(starting).rejects.toMatchObject({ code: "SESSION_DISPOSED" });
	expect((am as any).sessions.has(session.id)).toBe(false);
});

test("forceStop 后 isUserForceStopped 为 true（供 ws-server 静默「启动失败」误报），下次 ensureStarted 复位", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	expect(am.isUserForceStopped(session.id)).toBe(false);
	fakes[0].emit({ type: "agent_start" });
	await am.forceStop(session.id);
	expect(am.isUserForceStopped(session.id)).toBe(true);
	// 下次使用会话必须复位：否则之后真实的启动失败也会被静默
	await am.ensureStarted(project.id, "dev", session.id);
	expect(am.isUserForceStopped(session.id)).toBe(false);
});

test("forceStop() 打在空闲会话：不抛错、进程退出", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	expect(am.isSessionStreaming(session.id)).toBe(false);
	await am.forceStop(session.id);
	expect(fakes[0].alive).toBe(false);
	expect((am as any).sessions.has(session.id)).toBe(false);
});

// ─── 事件转发 ───────────────────────────────────────────────────────────────

test("onEvent 把 pi 事件转发给上层并携带 sessionId/projectId/agentName 上下文", async () => {
	const received: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events: received });
	await am.ensureStarted(project.id, "dev", session.id);

	fakes[0].emit({ type: "turn_start" });

	expect(received).toHaveLength(1);
	expect(received[0]).toMatchObject({
		sessionId: session.id,
		projectId: project.id,
		agentName: "dev",
	});
	expect(received[0].e).toEqual({ type: "turn_start" });
});

test("message_end 事件把消息追加进历史快照", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	fakes[0].emit({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "回复" }] },
	});

	const msgs = am.getMessages(session.id);
	expect(msgs).toHaveLength(1);
	expect(msgs[0].role).toBe("assistant");
});

test("agent_end 附加整轮耗时（成功轮：user 落盘 → agent_end 真实时间）", async () => {
	const received: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events: received });
	await am.ensureStarted(project.id, "dev", session.id);

	// user 经 message_end 落进 handle.messages 时记录 turnUserAt（kernel 侧 Date.now()）；
	// agent_end 时 elapsedMs = Date.now() − turnUserAt。真实流逝约 50ms。
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "user",
			content: [{ type: "text", text: "问题" }],
			timestamp: 1000,
		},
	});
	await new Promise((r) => setTimeout(r, 50));
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "回答" }],
			timestamp: 5000,
			stopReason: "end_turn",
		},
	});
	fakes[0].emit({
		type: "agent_end",
		willRetry: false,
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: "回答" }],
				timestamp: 5000,
				stopReason: "end_turn",
			},
		],
	});

	const ae = received.find((x) => x.e.type === "agent_end");
	expect(typeof ae?.e.elapsedMs).toBe("number");
	expect(ae!.e.elapsedMs).toBeGreaterThanOrEqual(40); // ≥ 实际流逝的 50ms（宽松下限）
	expect(ae!.e.elapsedMs).toBeLessThan(5000);
});

test("agent_end 失败回合不附加 elapsedMs", async () => {
	const received: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events: received });
	await am.ensureStarted(project.id, "dev", session.id);

	fakes[0].emit({
		type: "message_end",
		message: {
			role: "user",
			content: [{ type: "text", text: "问题" }],
			timestamp: 1000,
		},
	});
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "报错" }],
			timestamp: 2000,
			stopReason: "error",
		},
	});
	fakes[0].emit({
		type: "agent_end",
		willRetry: false,
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: "报错" }],
				timestamp: 2000,
				stopReason: "error",
			},
		],
	});

	const ae = received.find((x) => x.e.type === "agent_end");
	expect(ae?.e.elapsedMs).toBeUndefined();
});

test("handle.messages 无 user 时不附加 elapsedMs", async () => {
	const received: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events: received });
	await am.ensureStarted(project.id, "dev", session.id);

	// 只有 assistant（无 user 消息进入 handle.messages）：找不到起点，不附加
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "回答" }],
			timestamp: 2000,
			stopReason: "end_turn",
		},
	});
	fakes[0].emit({
		type: "agent_end",
		willRetry: false,
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: "回答" }],
				timestamp: 2000,
				stopReason: "end_turn",
			},
		],
	});

	const ae = received.find((x) => x.e.type === "agent_end");
	expect(ae?.e.elapsedMs).toBeUndefined();
});

test("agent_end 后超出续跑窗口的无 user 轮不附加跨轮耗时（窗口=0）", async () => {
	const received: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({
		events: received,
		turnResumeWindowMs: 0,
	});
	await am.ensureStarted(project.id, "dev", session.id);

	// 第一轮：user → assistant → agent_end（成功，附加 elapsedMs）
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "user",
			content: [{ type: "text", text: "问题" }],
			timestamp: 1000,
		},
	});
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "回答一" }],
			timestamp: 2000,
			stopReason: "end_turn",
		},
	});
	fakes[0].emit({
		type: "agent_end",
		willRetry: false,
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: "回答一" }],
				timestamp: 2000,
				stopReason: "end_turn",
			},
		],
	});

	// 第二轮：无 user 的新轮（agent_start 表明是新一轮），但续跑窗口为 0 → 丢弃上一轮起点，
	// 不拿第一轮的旧值算出跨轮时长。
	fakes[0].emit({ type: "agent_start" });
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "回答二" }],
			timestamp: 3000,
			stopReason: "end_turn",
		},
	});
	fakes[0].emit({
		type: "agent_end",
		willRetry: false,
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: "回答二" }],
				timestamp: 3000,
				stopReason: "end_turn",
			},
		],
	});

	const ends = received.filter((x) => x.e.type === "agent_end");
	expect(ends).toHaveLength(2);
	expect(typeof ends[0].e.elapsedMs).toBe("number"); // 第一轮正常附加
	expect(ends[1].e.elapsedMs).toBeUndefined(); // 第二轮不附加跨轮时长
});

test("goal 自动续跑：无 user 的续跑段结算后，elapsedMs 覆盖任务全程", async () => {
	const received: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events: received });
	await am.ensureStarted(project.id, "dev", session.id);

	// 第一段：user 落盘 → 回答 → agent_end（真实流逝约 50ms）
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "user",
			content: [{ type: "text", text: "目标" }],
			timestamp: 1000,
		},
	});
	await new Promise((r) => setTimeout(r, 50));
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "第一段" }],
			timestamp: 2000,
			stopReason: "end_turn",
		},
	});
	fakes[0].emit({
		type: "agent_end",
		willRetry: false,
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: "第一段" }],
				timestamp: 2000,
				stopReason: "end_turn",
			},
		],
	});

	// 续跑段：goal 用 custom 消息触发下一段（没有新的 user 落盘），间隔在续跑窗口内 → 起点接上
	fakes[0].emit({ type: "agent_start" });
	await new Promise((r) => setTimeout(r, 50));
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "第二段" }],
			timestamp: 3000,
			stopReason: "end_turn",
		},
	});
	fakes[0].emit({
		type: "agent_end",
		willRetry: false,
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: "第二段" }],
				timestamp: 3000,
				stopReason: "end_turn",
			},
		],
	});

	const ends = received.filter((x) => x.e.type === "agent_end");
	expect(ends).toHaveLength(2);
	const first = ends[0].e.elapsedMs as number;
	const second = ends[1].e.elapsedMs as number;
	// 第二段要覆盖任务全程（≈ 两段共 100ms），而不是只剩最后一段的 ~50ms
	expect(first).toBeGreaterThanOrEqual(40);
	expect(second).toBeGreaterThanOrEqual(first + 40);
});

test("getMessages 在 session 不存在时返回空数组", async () => {
	const { am } = await setup();
	expect(am.getMessages("不存在的-session")).toEqual([]);
});

// ─── dirty / skillDirty 标脏重建 ────────────────────────────────────────────

test("markAllDirty 后 idle 命中缓存 → 热重载（不重建进程、调 reloadExtensions、同 handle），并清脏", async () => {
	const { project, session, am, fakes } = await setup();
	const first = await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(1);
	fakes[0].commandsToReturn = [{ name: "__!wa_pi_reload", source: "extension" }];

	am.markAllDirty();
	const second = await am.ensureStarted(project.id, "dev", session.id);

	// 扩展 dirty 走热重载：进程不重建，reloadExtensions 被调，返回同 handle
	expect(fakes).toHaveLength(1);
	expect(fakes[0].alive).toBe(true);
	expect(fakes[0].reloaded).toBe(1);
	expect(second).toBe(first);

	// 清脏后再次命中不再热重载
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes[0].reloaded).toBe(1);
});

test("未标脏的会话命中缓存时不重建", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(1);
});

test("markSkillsDirty 后 idle 命中缓存 → 整进程重建（skillDirty 改 agent 定义层，热重载不够）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	am.markSkillsDirty();
	await am.ensureStarted(project.id, "dev", session.id);

	// skillDirty：整进程重建，不走热重载
	expect(fakes).toHaveLength(2);
	expect(fakes[0].alive).toBe(false);
	expect(fakes[0].reloaded).toBe(0); // 未走热重载路径

	// 清脏后不再重建
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(2);
});

test("markProvidersDirty 后 idle 命中缓存 → 整进程重建（provider-extension 经 -e 固化，热重载不重读）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	am.markProvidersDirty();
	await am.ensureStarted(project.id, "dev", session.id);

	// provider 变更走 skillDirty 通道：整进程重建，不走热重载（否则旧模型注册表残留 → Model not found）
	expect(fakes).toHaveLength(2);
	expect(fakes[0].alive).toBe(false);
	expect(fakes[0].reloaded).toBe(0);

	// 清脏后不再重建
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(2);
});

test("busy 时标脏不热重载，agent_settled（对话结束）后自动补热重载", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;
	fake.commandsToReturn = [{ name: "__!wa_pi_reload", source: "extension" }];
	await am.prompt(session.id, "进行中", { model: MODEL }); // busy

	am.markAllDirty();
	await am.ensureStarted(project.id, "dev", session.id); // busy → 跳过
	expect(fakes[0].reloaded).toBe(0);

	// 对话结束（agent_settled）：无排队消息 → 自动补热重载
	fake.emit({ type: "agent_settled" });
	await new Promise((r) => setTimeout(r, 10));
	expect(fakes[0].reloaded).toBe(1);
	expect(fakes).toHaveLength(1); // 仍未重建进程
	expect(fakes[0].alive).toBe(true);
});

test("扩展 dirty 热重载前发 extension_ui_reset 清前端残留（活跃插件由 session_start 重放恢复）", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].commandsToReturn = [{ name: "__!wa_pi_reload", source: "extension" }];
	events.length = 0;

	am.markAllDirty();
	await am.ensureStarted(project.id, "dev", session.id);

	// 热重载前发 extension_ui_reset 清前端 UI 残留（含被卸载插件的 widget/status）；
	// 随后 session.reload 重放 session_start，仍活跃的扩展重发 UI 自动恢复
	const resets = events.filter((x) => x.e.type === "extension_ui_reset");
	expect(resets).toHaveLength(1);
	expect(resets[0].sessionId).toBe(session.id);

	// 未标脏的再次命中不重载、也不再发 reset
	events.length = 0;
	await am.ensureStarted(project.id, "dev", session.id);
	expect(events.filter((x) => x.e.type === "extension_ui_reset")).toHaveLength(
		0,
	);
});

test("热重载失败（reloadExtensions 抛错）→ 回退整进程重建 + 合成 extension_ui_reset", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].reloadExtensionsError = new Error("命令未注册"); // 注入热重载失败
	events.length = 0;

	am.markAllDirty();
	await am.ensureStarted(project.id, "dev", session.id);

	// 回退整进程重建：旧 client dispose、新建 fakes[1]
	expect(fakes).toHaveLength(2);
	expect(fakes[0].alive).toBe(false);
	const resets = events.filter((x) => x.e.type === "extension_ui_reset");
	expect(resets.length).toBeGreaterThanOrEqual(1);
});

test("__!wa_pi_reload 命令未注册时 → 不调 reloadExtensions（防泄漏），回退整进程重建", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	// commandsToReturn 默认为空——模拟 __!wa_pi_reload 未注册的场景
	events.length = 0;

	am.markAllDirty();
	await am.ensureStarted(project.id, "dev", session.id);

	// 未注册 __!wa_pi_reload → 不能走热重载（否则 prompt("/__!wa_pi_reload")
	// 被 pi 当普通消息发给 LLM，泄漏到会话 transcript）。
	// 应回退整进程重建：旧 client dispose、新建 fakes[1]
	expect(fakes).toHaveLength(2);
	expect(fakes[0].alive).toBe(false);
	expect(fakes[0].reloaded).toBe(0); // 未调 reloadExtensions
});

test("__!wa_pi_reload 命令已注册时 → 走热重载（不重建进程）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	// 模拟命令已注册
	fakes[0].commandsToReturn = [{ name: "__!wa_pi_reload", source: "extension" }];

	am.markAllDirty();
	await am.ensureStarted(project.id, "dev", session.id);

	// 命令已注册 → 安全走热重载
	expect(fakes).toHaveLength(1); // 未重建
	expect(fakes[0].reloaded).toBe(1);
	expect(fakes[0].alive).toBe(true);
});

// ─── switchAgent / renameAgentSessions ──────────────────────────────────────

test("switchAgent: 换体重建，sessionId 不变且 config 取新 agent", async () => {
	const getAgent = mock(async (n: string) => ({
		displayName: n,
		partners: { askTo: [] },
	}));
	const configStore = { getAgent } as any;
	const { projectStore, project, session, am, fakes } = await setup({
		configStore,
	});

	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(1);

	await am.switchAgent(session.id, "pm");

	// 拆除旧 client + 同一 sessionId 重建
	expect(fakes).toHaveLength(2);
	expect(fakes[0].alive).toBe(false);
	expect(getAgent).toHaveBeenCalledWith("pm");
	// ProjectStore 已更新
	const { sessions } = await projectStore.load();
	expect(sessions.find((s) => s.id === session.id)!.primaryAgent).toBe("pm");
	// 重建后命中缓存返回新 handle，不再创建
	await am.ensureStarted(project.id, "pm", session.id);
	expect(fakes).toHaveLength(2);
});

test("switchAgent: 运行中先 abort，abort 失败吞掉不阻塞切换", async () => {
	const { projectStore, project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;
	await am.prompt(session.id, "进行中", { model: MODEL }); // busy
	fake.abort = async () => {
		throw new Error("abort 失败");
	};

	await am.switchAgent(session.id, "pm"); // abort 失败不应抛错阻塞

	expect(fakes).toHaveLength(2);
	const { sessions } = await projectStore.load();
	expect(sessions.find((s) => s.id === session.id)!.primaryAgent).toBe("pm");
});

test("switchAgent: 会话未启动时从 projectStore 降级取 projectId 并直接建会话", async () => {
	const { projectStore, session, am, fakes } = await setup();
	// 未 ensureStarted，直接切换
	await am.switchAgent(session.id, "pm");

	expect(fakes).toHaveLength(1);
	const { sessions } = await projectStore.load();
	expect(sessions.find((s) => s.id === session.id)!.primaryAgent).toBe("pm");
});

test("switchAgent: 会话已被 dispose（空闲回收）后切换不抛「会话已清理」，能重建", async () => {
	// missing 会话典型时序：进程被空闲回收（disposed.add）后，用户点重选 → switchAgent。
	// 与 ensureStarted 对齐：disposed 标记应被清除，重建成功，而不是拆掉新进程抛错。
	const { projectStore, project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	await am.disposeSession(session.id); // 模拟空闲回收：disposed.add + teardown

	await am.switchAgent(session.id, "pm"); // 修复前：抛「会话已清理」

	// 重建成功：新 handle 存活，持久层已更新
	expect(fakes).toHaveLength(2);
	expect(fakes[1].alive).toBe(true);
	const { sessions } = await projectStore.load();
	expect(sessions.find((s) => s.id === session.id)!.primaryAgent).toBe("pm");
});

test("switchAgent: 会话不存在时抛错", async () => {
	const { am } = await setup();
	await expect(am.switchAgent("nope", "pm")).rejects.toThrow();
	expect(await errorCodeOf(am.switchAgent("nope", "pm"))).toBe(
		"session.notFound",
	);
});

test("switchAgent: 持久化更新在拆除前完成，挂起期间 sessions 不为空（消除并发 ensureStarted 竞态）", async () => {
	const { projectStore, project, session, am } = await setup();

	await am.ensureStarted(project.id, "dev", session.id);
	expect((am as any).sessions.get(session.id)).toBeDefined();

	// 用 deferred 挂起 setSessionAgent，复现「切换角色后立即发消息」的竞态窗口
	let resolveSetAgent!: () => void;
	const deferred = new Promise<void>((r) => {
		resolveSetAgent = r;
	});
	(projectStore as any).setSessionAgent = mock(async () => {
		await deferred;
	});

	// 不 await：switchAgent 同步执行到 setSessionAgent 挂起点
	const switchPromise = am.switchAgent(session.id, "pm");

	// 修复后：setSessionAgent 移到 teardown 之前，挂起期间旧 handle 仍在 sessions；
	// 修复前：teardown 已同步删除 sessions，此处拿到 undefined → 并发 ensureStarted 会二次创建
	expect((am as any).sessions.get(session.id)).toBeDefined();

	resolveSetAgent();
	await switchPromise;
	expect((am as any).sessions.get(session.id).meta.agentName).toBe("pm");
});

test("renameAgentSessions: meta 更新 + 标 skillDirty，下次 ensureStarted 用新名重建", async () => {
	const { project, session, am, fakes } = await setup({ agentName: "旧名" });
	await am.ensureStarted(project.id, "旧名", session.id);
	expect(fakes).toHaveLength(1);

	am.renameAgentSessions("旧名", "新名");

	expect((am as any).sessions.get(session.id).meta.agentName).toBe("新名");
	expect((am as any).skillDirty.has(session.id)).toBe(true);

	await am.ensureStarted(project.id, "新名", session.id);
	expect(fakes).toHaveLength(2);
	expect(fakes[0].alive).toBe(false);
	expect((am as any).sessions.get(session.id).meta.agentName).toBe("新名");
});

test("renameAgentSessions: 不匹配旧名的活跃会话不受影响", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	am.renameAgentSessions("旧名", "新名");

	expect((am as any).sessions.get(session.id).meta.agentName).toBe("dev");
	expect((am as any).skillDirty.has(session.id)).toBe(false);
	// 未标脏：命中缓存不重建
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(1);
});

// ─── listGlobalTools ────────────────────────────────────────────────────────

test("listGlobalTools 返回内置工具集（含 grep/find/ls 与网络工具），不含 subagent", async () => {
	const { am } = await setup();
	const tools = await am.listGlobalTools();
	const names = tools.map((t) => t.name);

	expect(names).toEqual(
		expect.arrayContaining([
			"read",
			"bash",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"wa_web_search",
			"wa_fetch_content",
		]),
	);
	// 工具带 wa_ 前缀避免与插件同名冲突；pi-web-access 已移除（2026-10-18）：
	// get_search_content/source_check 不再提供，旧名不得出现
	expect(names).not.toContain("web_search");
	expect(names).not.toContain("fetch_content");
	expect(names).not.toContain("get_search_content");
	expect(names).not.toContain("source_check");
	expect(names).not.toContain("subagent");
});

test("listGlobalTools 内置工具 source='内置'，非内置工具不应显示泛化'扩展'", async () => {
	const { am } = await setup();
	const tools = await am.listGlobalTools();

	// 所有 DEFAULT_AGENT_TOOLS 中的工具 source 应为 "内置"
	for (const t of tools) {
		if (DEFAULT_AGENT_TOOLS.includes(t.name as any)) {
			expect(t.source).toBe("内置");
		}
	}

	// wa_web_search 是内置工具，不应显示 "扩展" 或 "插件"
	const ws = tools.find((t) => t.name === "wa_web_search");
	expect(ws?.source).toBe("内置");

	// 非内置工具（MCP/动态插件）的 source 应为具体名称，不再是泛化 "扩展"
	const extTools = tools.filter(
		(t) => !DEFAULT_AGENT_TOOLS.includes(t.name as any),
	);
	for (const t of extTools) {
		expect(t.source).not.toBe("扩展");
	}
});

test("listGlobalTools 不再包含 browser_* 工具（浏览器能力改由内置 MCP 提供）", async () => {
	const { am } = await setup();
	const names = (await am.listGlobalTools()).map((t) => t.name);
	expect(names.filter((n) => n.startsWith("browser_"))).toEqual([]);
});

// ─── MCP 工具放行（规格 F4/F7/F10）─────────────────────────────────────────

/** 典型四态：已连的 direct / 已连的 codemode（pi 缺省曝光）/ 已连的 deferred / 未连上的 direct */
const MCP_SERVERS: McpServerReport[] = [
	{
		name: "dbx",
		scope: "global",
		enabled: true,
		exposure: "direct",
		state: "connected",
		tools: ["query", "list"],
	},
	{
		name: "ologs",
		scope: "global",
		enabled: true,
		exposure: "codemode",
		state: "connected",
		tools: ["get_profile"],
	},
	{
		name: "docs",
		scope: "global",
		enabled: true,
		exposure: "deferred",
		state: "connected",
		tools: ["search"],
	},
	{
		name: "off",
		scope: "global",
		enabled: false,
		exposure: "direct",
		state: "disabled",
		tools: ["nope"],
	},
	{
		name: "flaky",
		scope: "global",
		enabled: true,
		exposure: "direct",
		state: "failed",
		tools: [],
	},
];

test("listGlobalTools 含 mcp-admin 枚举出的全部 MCP 工具名与入口工具（source='MCP'）", async () => {
	const { am } = await setup({ mcpAdmin: makeFakeMcpAdmin([...MCP_SERVERS]) });
	const tools = await am.listGlobalTools();

	// 已连服务器的工具名全部进清单（命名恒为 mcp__<server>__<tool>，F4），不看 exposure：
	// pi 的 --tools 决定「注册哪些名字」，按 exposure 过滤会静默丢能力
	for (const name of [
		"mcp__dbx__query",
		"mcp__dbx__list",
		"mcp__ologs__get_profile",
		"mcp__docs__search",
	]) {
		expect(tools.find((t) => t.name === name)?.source).toBe("MCP");
	}
	// 非 direct 工具的入口工具一并放行（规格 §6）：codemode 覆盖 codemode，tool_search 覆盖 deferred
	expect(tools.find((t) => t.name === "codemode")?.source).toBe("MCP");
	expect(tools.find((t) => t.name === "tool_search")?.source).toBe("MCP");
	const names = tools.map((t) => t.name);
	// 未连上 / 已停用的服务器工具名未知，不进清单
	expect(names).not.toContain("mcp__flaky__");
	expect(names).not.toContain("mcp__off__nope");
	// 旧聚合名已随 adapter 退场
	expect(names).not.toContain("mcp");
});

test("受限 agent 只放行勾选的 MCP 工具（工具级开关生效，F4/F7）", async () => {
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			tools: ["read", "mcp__dbx__query"],
		})),
	} as any;
	const { project, session, am, fakes } = await setup({
		configStore,
		mcpAdmin: makeFakeMcpAdmin([...MCP_SERVERS]),
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const args = fakes[0].opts.args ?? [];
	const tools = argValues(args, "--tools").flatMap((v) => v.split(","));
	expect(tools).toContain("read");
	// 勾选的精确工具名放行
	expect(tools).toContain("mcp__dbx__query");
	// 同一服务器里未勾选的工具不放行——这是「工具开关关掉就不可用」的核心
	expect(tools).not.toContain("mcp__dbx__list");
	// 不再整台服务器放行（否则单工具开关形同虚设）
	expect(tools).not.toContain("mcp__dbx__*");
	// 未勾选的服务器一律不放行
	expect(tools).not.toContain("mcp__ologs__get_profile");
	expect(tools).not.toContain("mcp__docs__search");
	// 勾了 MCP 工具就不需要「硬过滤哨兵」（它只用于一个 MCP 工具都没勾的情形）
	expect(tools).not.toContain(MCP_HARD_FILTER_ENTRY);
});

test("受限 agent 勾选 codemode / deferred 服务器的工具：白名单补对应入口工具", async () => {
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			tools: ["read", "mcp__ologs__get_profile", "mcp__docs__search"],
		})),
	} as any;
	const { project, session, am, fakes } = await setup({
		configStore,
		mcpAdmin: makeFakeMcpAdmin([...MCP_SERVERS]),
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const tools = argValues(fakes[0].opts.args ?? [], "--tools").flatMap((v) =>
		v.split(","),
	);
	expect(tools).toContain("mcp__ologs__get_profile");
	expect(tools).toContain("codemode");
	expect(tools).toContain("mcp__docs__search");
	expect(tools).toContain("tool_search");
	// 未勾选的 direct 服务器工具照旧不放行
	expect(tools).not.toContain("mcp__dbx__query");
});

test("受限 agent + codemode 曝光：同服务器只放行勾选的工具，并补 codemode 入口（工具级开关在 codemode 下同样生效）", async () => {
	// codemode 曝光的工具不直接声明给模型，只能由 codemode 脚本调用——此时「关掉的工具」
	// 更依赖白名单真的把它挡在注册之外（否则 codemode 的 ctx.tools 里仍有它）。
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			tools: ["read", "mcp__cm_srv__keep"],
		})),
	} as any;
	const { project, session, am, fakes } = await setup({
		configStore,
		mcpAdmin: makeFakeMcpAdmin([
			{
				name: "cm_srv",
				scope: "global",
				enabled: true,
				exposure: "codemode",
				state: "connected",
				tools: ["keep", "off"],
			},
		]),
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const tools = argValues(fakes[0].opts.args ?? [], "--tools").flatMap((v) =>
		v.split(","),
	);
	// 勾选的精确名 + codemode 入口（非 direct 工具的唯一到达通道）
	expect(tools).toContain("mcp__cm_srv__keep");
	expect(tools).toContain("codemode");
	// 同服务器未勾选的工具不放行，也不再整台服务器通配
	expect(tools).not.toContain("mcp__cm_srv__off");
	expect(tools).not.toContain("mcp__cm_srv__*");
});

test("受限 agent 未勾选任何 MCP 工具：白名单不放任何真实 MCP 工具，但要触发 pi 的 MCP 硬过滤", async () => {
	const configStore = {
		getAgent: mock(async () => ({ displayName: "dev", tools: ["read", "bash"] })),
	} as any;
	const { project, session, am, fakes } = await setup({
		configStore,
		mcpAdmin: makeFakeMcpAdmin([...MCP_SERVERS]),
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const tools = argValues(fakes[0].opts.args ?? [], "--tools").flatMap((v) =>
		v.split(","),
	);
	// 没有任何真实 MCP 工具名（白名单里的 mcp__ 条目只是硬过滤哨兵）
	expect(
		tools.filter((t) => t.startsWith("mcp__") && t !== MCP_HARD_FILTER_ENTRY),
	).toEqual([]);
	// 哨兵必须在：否则 pi 不对 MCP 硬过滤，codemode 工具能调到未点名的 codemode/deferred 工具
	expect(tools).toContain(MCP_HARD_FILTER_ENTRY);
	// 也不需要任何 MCP 入口工具
	expect(tools).not.toContain("tool_search");
});

test("智能体配置保存后 markAgentDirty：该智能体的活跃会话下次 ensureStarted 整进程重建（新工具集生效）", async () => {
	// 工具集是 pi 进程的启动参数，热重载（reloadExtensions）不重读 --tools；
	// 保存后不重建进程，下一次对话仍用旧工具集——「关了开关不生效」的另一半。
	let cfg: any = { displayName: "dev", tools: ["read"] };
	const configStore = { getAgent: mock(async () => cfg) } as any;
	const { project, session, am, fakes } = await setup({
		configStore,
		mcpToolRefreshDelayMs: 60_000,
	});
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(1);
	expect(
		argValues(fakes[0].opts.args ?? [], "--tools").flatMap((v) => v.split(",")),
	).toEqual(["im_push_to", "read", MCP_HARD_FILTER_ENTRY, "codemode"]);

	cfg = { displayName: "dev", tools: ["read", "bash"] };
	am.markAgentDirty("dev");
	await am.ensureStarted(project.id, "dev", session.id);

	// 整进程重建：新起一个 pi client，且用新白名单
	expect(fakes).toHaveLength(2);
	const tools = argValues(fakes[1].opts.args ?? [], "--tools").flatMap((v) =>
		v.split(","),
	);
	expect(tools).toContain("bash");
});

test("MCP 枚举失败（list 抛错）不阻断会话启动：白名单退回基础工具", async () => {
	const broken = makeFakeMcpAdmin();
	broken.list = async () => {
		throw new Error("pi 起不来");
	};
	const configStore = {
		getAgent: mock(async () => ({ displayName: "dev", tools: ["read"] })),
	} as any;
	const { project, session, am, fakes } = await setup({
		configStore,
		mcpAdmin: broken,
	});
	// 不抛错：会话照常启动
	await am.ensureStarted(project.id, "dev", session.id);

	const args = fakes[0].opts.args ?? [];
	const tools = argValues(args, "--tools").flatMap((v) => v.split(","));
	expect(tools).toContain("read");
	// 枚举失败时只退回基础工具 + 硬过滤哨兵（哨兵不是真实工具名，只用来让 pi 硬过滤 MCP）
	expect(
		tools.filter((t) => t.startsWith("mcp__") && t !== MCP_HARD_FILTER_ENTRY),
	).toEqual([]);
});

test("工具清单延时刷新（F10）：会话启动后失效缓存并重算，后续枚举拿到新工具名", async () => {
	const mcpAdmin = makeFakeMcpAdmin([]);
	const { project, session, am } = await setup({
		mcpAdmin,
		mcpToolRefreshDelayMs: 20,
	});
	await am.ensureStarted(project.id, "dev", session.id);

	// 刷新前：清单里没有 MCP 工具
	const before = (await am.listGlobalTools()).map((t) => t.name);
	expect(before).not.toContain("mcp__dbx__query");
	const callsBeforeRefresh = mcpAdmin.listCalls;

	// 模拟 pi 内置 MCP 在会话启动后才异步注册完成
	mcpAdmin.servers = [MCP_SERVERS[0]];
	await new Promise((r) => setTimeout(r, 60));

	// 延时刷新真的跑了：缓存被失效且**重算了一次**（不是等到下次调用才惰性失效）
	expect(mcpAdmin.invalidateCalls).toBe(1);
	expect(mcpAdmin.listCalls).toBe(callsBeforeRefresh + 1);
	const after = (await am.listGlobalTools()).map((t) => t.name);
	expect(after).toContain("mcp__dbx__query");
});

test("disposeAll 清掉延时刷新定时器：销毁后不再失效/枚举（不泄漏 spawn）", async () => {
	const mcpAdmin = makeFakeMcpAdmin([]);
	const { project, session, am } = await setup({
		mcpAdmin,
		mcpToolRefreshDelayMs: 30,
	});
	await am.ensureStarted(project.id, "dev", session.id);

	await am.disposeAll();
	const callsAtDispose = mcpAdmin.listCalls;
	await new Promise((r) => setTimeout(r, 80));

	expect(mcpAdmin.invalidateCalls).toBe(0);
	expect(mcpAdmin.listCalls).toBe(callsAtDispose);
});

test("项目作用域（F11/F12）：受限 agent 用会话/项目 cwd 枚举，受信项目 .pi/mcp.json 的工具可进白名单", async () => {
	// pi 的项目级 MCP 配置是 <cwd>/.pi/mcp.json，cwd 传错就永远枚举不到项目级 server——
	// 后果是白名单里没有它的工具名，pi 静默不放行。
	const projectCwd = mkdtempSync(join(tmpdir(), "wa-pi-am-mcp-proj-"));
	tmpPaths.push(projectCwd);
	// 盘上有 <cwd>/.pi/mcp.json 才会有项目作用域（无文件时复用全局实例，见下一条用例）
	mkdirSync(join(projectCwd, ".pi"), { recursive: true });
	writeFileSync(
		join(projectCwd, ".pi", "mcp.json"),
		JSON.stringify({ mcpServers: {} }),
	);
	const projectAdmin = makeFakeMcpAdmin([
		{
			name: "proj",
			scope: "project",
			enabled: true,
			exposure: "codemode",
			state: "connected",
			tools: ["proj_tool"],
		},
	]);
	const globalAdmin = makeFakeMcpAdmin([
		{
			name: "global",
			scope: "global",
			enabled: true,
			exposure: "deferred",
			state: "connected",
			tools: ["global_tool"],
		},
	]);
	const seenCwds: string[] = [];
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			tools: ["read", "mcp__proj__proj_tool", "mcp__global__global_tool"],
		})),
	} as any;
	const { project, session, am, fakes } = await setup({
		projectCwd,
		configStore,
		// 本用例只关心启动时的枚举，不让延时刷新插一脚
		mcpToolRefreshDelayMs: 60_000,
		mcpAdminFor: (cwd) => {
			seenCwds.push(cwd);
			return cwd === projectCwd ? projectAdmin : globalAdmin;
		},
	});
	await am.ensureStarted(project.id, "dev", session.id);

	// 用的就是本次会话的 cwd（普通项目 = project.cwd）
	expect(seenCwds).toContain(projectCwd);
	const tools = argValues(fakes[0].opts.args ?? [], "--tools").flatMap((v) =>
		v.split(","),
	);
	// 项目作用域枚举出 codemode 服务器 → 入口是 codemode；若错用全局那份枚举，会得到 deferred 的 tool_search
	expect(tools).toContain("mcp__proj__proj_tool");
	expect(tools).toContain("codemode");
	expect(tools).not.toContain("tool_search");
});

test("枚举作用域（F11）：cwd 无 .pi/mcp.json 时复用全局实例，不再为每个会话 cwd 各建一个 McpAdmin", async () => {
	// 枚举会在会话创建路径上真 spawn `pi mcp list`（缺省 30s 上限），而默认工作区（系统项目）
	// 的会话 cwd 是 <workdir>/<createdAt>，每会话唯一——给它建实例就是每开一个会话多一次冷枚举
	// 且缓存永不命中（本用例用一个没有 .pi/mcp.json 的项目 cwd 走同一条分支）。
	const sessionCwd = mkdtempSync(join(tmpdir(), "wa-pi-am-mcp-noproj-"));
	tmpPaths.push(sessionCwd);
	const createdCwds: string[] = [];
	// codemode 曝光的服务器：白名单里的入口工具由枚举结果决定，可用来验证「复用的是全局那份」
	const globalAdmin = makeFakeMcpAdmin([MCP_SERVERS[1]]);
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			tools: ["read", "mcp__ologs__get_profile"],
		})),
	} as any;
	const { project, session, am, fakes } = await setup({
		projectCwd: sessionCwd,
		configStore,
		mcpToolRefreshDelayMs: 60_000,
		mcpAdminFor: (cwd) => {
			createdCwds.push(cwd);
			return globalAdmin;
		},
	});
	await am.ensureStarted(project.id, "dev", session.id);

	// 只建了全局那一个实例：会话 cwd 复用它，没有第二个实例（也就没有第二次 `pi mcp list`）
	expect(createdCwds).toEqual([WA_PI_DIR]);
	// 且白名单真的拿到了全局那份枚举（复用而非空清单）：codemode 入口来自 ologs 的曝光
	const tools = argValues(fakes[0].opts.args ?? [], "--tools").flatMap((v) =>
		v.split(","),
	);
	expect(tools).toContain("mcp__ologs__get_profile");
	expect(tools).toContain("codemode");
});

// ─── MCP 缓存失效（任务 8 裁决 2：含全局那份与所有按 cwd 的实例）─────────────

test("invalidateMcpCaches 失效全局实例与每一个按 cwd 实例（全局那份也登记在 mcpAdmins 里）", async () => {
	// 「全局实例也登记在 mcpAdmins」是隐式约定：漏掉它，全局作用域的 GUI 配置改动就要等到
	// 下次会话启动的延时刷新才进工具清单（Task 7 修过的同类回归）。本用例把它钉成显式契约。
	const projA = mkdtempSync(join(tmpdir(), "wa-pi-am-mcp-inv-a-"));
	const projB = mkdtempSync(join(tmpdir(), "wa-pi-am-mcp-inv-b-"));
	tmpPaths.push(projA, projB);
	for (const cwd of [projA, projB]) {
		// 盘上有 <cwd>/.pi/mcp.json 才会建出项目实例（无该文件时复用全局实例）
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: {} }));
	}
	const byCwd = new Map<string, FakeMcpAdmin>();
	const { am } = await setup({
		projectCwd: projA,
		mcpToolRefreshDelayMs: 60_000,
		mcpAdminFor: (cwd) => {
			const fake = makeFakeMcpAdmin();
			byCwd.set(cwd, fake);
			return fake;
		},
	});
	// 构造时就把全局（WA_PI_DIR）那份登记进 mcpAdmins
	expect([...byCwd.keys()]).toEqual([WA_PI_DIR]);

	// 两个不同 cwd 的项目实例
	const adminA = am.mcpAdminForCwd(projA);
	am.mcpAdminForCwd(projB);
	// 同一 cwd 复用同一实例（缓存命中，不重复建）
	expect(am.mcpAdminForCwd(projA)).toBe(adminA);
	expect(byCwd.size).toBe(3);

	am.invalidateMcpCaches();

	// 三个实例各失效一次（含 WA_PI_DIR 的全局那份）——少一个就会把它的缓存留在旧配置上
	expect(byCwd.get(WA_PI_DIR)!.invalidateCalls).toBe(1);
	expect(byCwd.get(projA)!.invalidateCalls).toBe(1);
	expect(byCwd.get(projB)!.invalidateCalls).toBe(1);
});

// ─── 系统提示词（读 sysprompts/<id>.md 断言组合结果） ───────────────────────

test("系统提示词写入 sysprompts 文件：含 base / delegateRoster / env 约束段", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const prompt = readSysprompt(session.id);
	expect(prompt).toContain("You are an expert coding assistant"); // base 段默认兜底
	expect(prompt).toContain("## Available Subagents"); // delegate-roster 段（内置类型始终列出）
	expect(prompt).toContain(`<builtin>${BUILTIN_SKILLS_DIR}</builtin>`); // env-constraints 段
	// 项目技能目录行紧随内置目录（项目会话 cwd = /tmp，用 join 构造期望以兼容本机分隔符）
	expect(prompt).toContain(`<project>${join("/tmp", ".pi", "skills")}</project>`);
	expect(prompt).toMatch(/internal terminology/i);
});

test("系统提示词 env 约束段：默认工作区（系统项目 cwd）的技能目录行", async () => {
	const { project, session, am } = await setup({ projectCwd: SYSTEM_PROJECT_CWD });
	await am.ensureStarted(project.id, "dev", session.id);

	const prompt = readSysprompt(session.id);
	expect(prompt).toContain(`<builtin>${BUILTIN_SKILLS_DIR}</builtin>`);
	expect(prompt).toContain(
		`<project>${join(SYSTEM_PROJECT_CWD, ".pi", "skills")}</project>`,
	);
});

test("系统提示词含 @use-mcp 常驻段（标记语义 / 三档指引 / 防误判 / 不可达兜底）", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const prompt = readSysprompt(session.id);
	// ① 声明标记可能出现 + ② 语义：显式指定用该 MCP 服务器，优先调用其工具（工具名形态；连字符会被 sanitize 为下划线）
	expect(prompt).toContain("@use-mcp");
	expect(prompt).toContain("优先调用");
	expect(prompt).toContain("mcp__<serverName>__<tool>");
	expect(prompt).toContain("替换为下划线");
	// ③ 三档暴露方式调用指引（默认档 codemode 脚本调；deferred 先 tool_search）
	expect(prompt).toContain("codemode");
	expect(prompt).toContain("tool_search");
	// ④ 防误判：不是智能体引用，不要对其 delegate
	expect(prompt).toContain("不是智能体引用");
	expect(prompt).toContain("不要对其调用 delegate");
	// ⑤ 兜底：不可达/调不到时明确告知用户
	expect(prompt).toContain("明确告知");
});

/** 往真实记忆库（WA_PI_DIR/memories.db）写一条全局记忆，返回清理函数（快照来源已换成 SQLite） */
function seedGlobalMemory(content: string): () => void {
	const dao = new MemoryDao(openMemoryDb(WA_PI_DIR));
	const row = dao.insert({
		kind: "knowledge",
		target: "memory",
		scope: "global",
		projectId: null,
		content,
		source: "test",
	});
	return () => {
		try {
			dao.remove(row.id);
		} catch {
			// 尽力清理，失败静默
		}
	};
}

/**
 * 往真实记忆库写一条 global:profile 摘要文档，返回清理函数。
 * 【任务 6】常驻注入切到 curation/render 后只读 memory_docs，knowledge 行不再注入；
 * 验证注入内容的测试应种子摘要文档而非 memories 行。
 */
function seedGlobalProfileDoc(content: string): () => void {
	const db = openMemoryDb(WA_PI_DIR);
	new CurationStore(db).upsertDoc({
		docKey: "global:profile",
		scope: "global",
		projectId: null,
		content,
		model: "test",
		promptVersion: "test",
	});
	return () => {
		try {
			db.run("DELETE FROM memory_docs WHERE doc_key = 'global:profile'");
		} catch {
			// 尽力清理，失败静默
		}
	};
}

/** 记忆快照临时文件路径（--append-system-prompt 的入参） */
function memorySnapshotPath(sessionId: string) {
	return join(WA_PI_DIR, "tmp", "sysprompts", `${sessionId}-memory.md`);
}

test("系统提示词注入记忆快照（经 --append-system-prompt 独立文件）", async () => {
	// 先向 SQLite 记忆库写入一份唯一内容的画像摘要文档，验证快照写入独立 memory 文件而非 composePrompt。
	// composePrompt 静态化以最大化 LLM 缓存命中率。
	const unique = `测试记忆-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const cleanup = seedGlobalProfileDoc(unique);
	try {
		const { project, session, am } = await setup();
		await am.ensureStarted(project.id, "dev", session.id);

		// composePrompt（--system-prompt）不应包含记忆快照
		const prompt = readSysprompt(session.id);
		expect(prompt).not.toContain(unique);

		// 记忆快照应在 --append-system-prompt 独立文件中
		const memoryFile = memorySnapshotPath(session.id);
		expect(existsSync(memoryFile)).toBe(true);
		const memoryContent = readFileSync(memoryFile, "utf8");
		expect(memoryContent).toContain(unique);
		// 渲染契约（curation/render）：画像标题无元数据，末行为固定检索提示
		expect(memoryContent).toContain("USER PROFILE (who the user is)");
		expect(memoryContent).toContain("[需要更多记忆时用 memory_search 检索]");
		expect(memoryContent).not.toContain("chars]");
	} finally {
		cleanup();
	}
});

test("记忆注入关闭但策略注入开（默认）时：不注快照、仍注策略段", async () => {
	const unique = `测试记忆-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const cleanup = seedGlobalMemory(unique);
	try {
		const { project, session, am } = await setup({
			memoryStore: {
				getConfig: async () => ({
					reviewEnabled: true,
					memoryPolicyStyle: "none" as const,
					// policyEnabled 缺省：老配置/新装 → 视为开
				}),
			},
		});
		await am.ensureStarted(project.id, "dev", session.id);

		const prompt = readSysprompt(session.id);
		// 快照不注入
		expect(prompt).not.toContain(unique);
		expect(existsSync(memorySnapshotPath(session.id))).toBe(false);
		// 策略段仍注入（agent 仍知道要主动查/写记忆）
		expect(prompt).toContain("## Memory Policy");
		expect(prompt).toContain("memory_search");
	} finally {
		cleanup();
	}
});

test("策略注入关闭（policyEnabled=false）时：快照仍注入、策略段整段不出现", async () => {
	const unique = `测试记忆-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const cleanup = seedGlobalProfileDoc(unique);
	try {
		const { project, session, am } = await setup({
			memoryStore: {
				getConfig: async () => ({
					reviewEnabled: true,
					memoryPolicyStyle: "full" as const,
					policyEnabled: false,
				}),
			},
		});
		await am.ensureStarted(project.id, "dev", session.id);

		const prompt = readSysprompt(session.id);
		expect(prompt).not.toContain("## Memory Policy");
		// 快照照旧注入（两个开关彻底解耦）
		expect(existsSync(memorySnapshotPath(session.id))).toBe(true);
		expect(readFileSync(memorySnapshotPath(session.id), "utf8")).toContain(
			unique,
		);
	} finally {
		cleanup();
	}
});

test("记忆库为空时不注入记忆快照（不生成 memory 文件）", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	expect(existsSync(memorySnapshotPath(session.id))).toBe(false);
});

test("注入提示关闭（memoryPolicyStyle=none）时系统提示词不追加记忆快照", async () => {
	const unique = `测试记忆-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const cleanup = seedGlobalMemory(unique);
	try {
		const { project, session, am } = await setup({
			memoryStore: {
				getConfig: async () => ({
					reviewEnabled: true,
					memoryPolicyStyle: "none" as const,
				}),
			},
		});
		await am.ensureStarted(project.id, "dev", session.id);

		const prompt = readSysprompt(session.id);
		expect(prompt).not.toContain(unique);
		expect(existsSync(memorySnapshotPath(session.id))).toBe(false);
		// memory-policy/memory-snapshot 为空被过滤；scheduled-tasks 段始终注入（全局化后
		// 不再判目录存在）且在 im-push 之后，成为最后一段
		expect(prompt.trimEnd()).toContain("定时任务管理");
	} finally {
		cleanup();
	}
});

test("记忆库不可用时降级为 null 而不是抛出（记忆问题不得阻断会话创建）", () => {
	// 目录位于普通文件之下 → mkdirSync/openMemoryDb 抛错，模拟记忆库不可用
	const blocker = join(
		WA_PI_DIR,
		`not-a-dir-${Math.random().toString(36).slice(2)}`,
	);
	tmpPaths.push(blocker);
	writeFileSync(blocker, "x");
	const logged: unknown[] = [];
	const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
		logged.push(a);
	});
	try {
		expect(tryOpenMemoryCtx(join(blocker, "mem"), "/tmp/proj")).toBeNull();
	} finally {
		spy.mockRestore();
	}
	expect(logged.length).toBeGreaterThan(0); // 降级必须留日志，不能静默
});

test("config 有 systemPromptBody 时替代默认 base 提示词", async () => {
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			systemPromptBody: "你是前端开发者角色提示词",
		})),
	} as any;
	const { project, session, am } = await setup({ configStore });
	await am.ensureStarted(project.id, "dev", session.id);

	const prompt = readSysprompt(session.id);
	expect(prompt).toContain("你是前端开发者角色提示词");
	// replace：默认 base 兜底文案不再出现
	expect(prompt).not.toContain("You are an expert coding assistant");
});

test("askTo 非空时 delegate-roster 段含命名智能体与委托引导", async () => {
	const configs: Record<string, unknown> = {
		dev: { displayName: "dev", partners: { askTo: ["代码审查"] } },
		代码审查: {
			displayName: "代码审查",
			description: "评审改动",
			partners: { askTo: [] },
			delegationHints: {
				whenToDelegate: "代码变更需要评审时",
				benefit: "结构化审查反馈",
			},
		},
	};
	const configStore = {
		getAgent: mock(async (n: string) => configs[n] ?? null),
	} as any;
	const { project, session, am } = await setup({ configStore });
	await am.ensureStarted(project.id, "dev", session.id);

	const prompt = readSysprompt(session.id);
	expect(prompt).toContain("代码审查");
	expect(prompt).toContain("评审改动");
	expect(prompt).toContain("代码变更需要评审时");
	expect(prompt).toContain("结构化审查反馈");
});

test("askTo 为空时 roster 段仍含内置 subagent 类型", async () => {
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			partners: { askTo: [] },
		})),
	} as any;
	const { project, session, am } = await setup({ configStore });
	await am.ensureStarted(project.id, "dev", session.id);

	const prompt = readSysprompt(session.id);
	expect(prompt).toContain("## Available Subagents");
	expect(prompt).toContain("general-purpose");
});

// ─── 宿主工具（bridge ctx） ─────────────────────────────────────────────────

test("bridge ctx 的 delegate 工具：不在可调起列表时返回错误", async () => {
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			partners: { askTo: [] },
		})),
	} as any;
	const { project, session, am } = await setup({ configStore });
	await am.ensureStarted(project.id, "dev", session.id);

	const ctx = getBridgeSession(session.id)!;
	const result = await ctx.handleTool(
		"delegate",
		"tc1",
		{ tasks: [{ agent: "不存在的智能体", task: "做点什么" }] },
		new AbortController().signal,
	);
	expect(result.content[0].text).toContain("不在可调起列表中");
});

test("skills 白名单下 delegate 工具仍可用（不因 skill 过滤误关 bridge 扩展）", async () => {
	// agent 有 skills 白名单 → 只排除技能 extension，bridge 扩展应照常加载
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "pm",
			skills: ["chinese-code-review"], // 有白名单
			partners: { askTo: ["代码审查"] },
		})),
	} as any;
	const { project, session, am } = await setup({ configStore });
	await am.ensureStarted(project.id, "pm", session.id);

	// bridge session 应存在（bridge 扩展未被排除）
	const ctx = getBridgeSession(session.id)!;
	expect(ctx).toBeTruthy();

	// delegate 工具应可用
	const result = await ctx.handleTool(
		"delegate",
		"tc1",
		{ tasks: [{ agent: "代码审查", task: "review this" }] },
		new AbortController().signal,
	);
	// 即使 spawn 失败（测试环境无真实子进程），也不应报"工具不存在"
	expect(result.content[0].text).not.toContain("not found");
});

test("自动学习关闭（reviewEnabled=false）时记忆工具返回关闭提示", async () => {
	const { project, session, am } = await setup({
		memoryStore: {
			getConfig: async () => ({
				reviewEnabled: false,
				memoryPolicyStyle: "full" as const,
			}),
		},
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const ctx = getBridgeSession(session.id)!;
	const result = await ctx.handleTool(
		"memory_search",
		"tc1",
		{ target: "memory", scope: "global", query: "任意" },
		new AbortController().signal,
	);
	expect(result.content[0].text).toContain("记忆功能已关闭");
	expect((result.details as any).error).toBe("memory_disabled");
});

test("默认（不传 memoryStore）记忆工具可用", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const ctx = getBridgeSession(session.id)!;
	const result = await ctx.handleTool(
		"memory_search",
		"tc1",
		{ target: "memory", scope: "global", query: "任意" },
		new AbortController().signal,
	);
	expect(result.content[0].text).not.toContain("记忆功能已关闭");
});

// ─── 记忆语义开关：hermes-memory-config.json → 宿主上下文 → memory_search ──────
//
// 证明「写进配置文件的开关真的被宿主消费」。只断言 getConfig 读得对（memory-store.test.ts
// 已覆盖）不够——开关这半边交付物是「工具上下文拿到 false 后走纯词法」。
// 语料与查询刻意无共同 bigram：词法通道对该查询恒 0 命中，故「1 条」只可能来自语义
// 通道、「0 条」只可能是开关把语义通道关掉了——两种取值都有判别力（不会盲绿）。
//
// 模型可用性门（三态）：语义通道产出候选依赖本地 embedding 模型（同 memory-tools.test.ts）。
// broken（声明了模型来源却仍加载失败）时 registerModelGateFailure 会注册一条必定失败的用例
// —— 不再把「embedder 加载路径被改坏」静默成 skip（最终审查 I2）。
const semanticGate = await probeModelAvailability();
registerModelGateFailure(semanticGate, "agent-manager.test 语义开关端到端");
const runSemanticE2E = semanticGate.status === "available";
if (semanticGate.status === "noSource") {
	console.warn(
		`[agent-manager.test] 跳过语义开关端到端用例：${semanticGate.detail}`,
	);
}

/** 经宿主 bridge 上下文调 memory_search 并解析回传 JSON（走完 配置→ctx→工具 全链路） */
async function bridgeMemorySearch(
	sessionId: string,
	params: Record<string, unknown>,
): Promise<{ results: Array<{ snippet: string; score: number }>; totalMatched: number }> {
	const ctx = getBridgeSession(sessionId)!;
	const raw = (await ctx.handleTool(
		"memory_search",
		"tc1",
		params,
		new AbortController().signal,
	)) as { content: Array<{ text: string }> };
	return JSON.parse(raw.content[0].text);
}

test.skipIf(!runSemanticE2E)(
	"语义开关端到端：配置文件 semanticEnabled=false 后 memory_search 只走词法",
	async () => {
		const configFile = join(WA_PI_DIR, "hermes-memory-config.json");
		const store = new MemoryStore({
			waPiDir: WA_PI_DIR,
			projectStore: newProjectStore(),
		});
		// 语料：与查询语义相关、但无共同 bigram 的全局画像（词法通道搜不到）
		const dao = new MemoryDao(openMemoryDb(WA_PI_DIR));
		const row = dao.insert({
			kind: "profile",
			target: "user",
			scope: "global",
			projectId: null,
			content: "发版流程需要先跑单元测试和四层测试",
			source: "test",
		});
		// 回填向量并刷新量化索引（indexPendingMemories 内部在写入后刷新）
		await indexPendingMemories(dao);
		try {
			const { project, session, am, fakes } = await setup({
				memoryStore: store,
			});
			await am.ensureStarted(project.id, "dev", session.id);
			const params = {
				query: "上线前要做什么质量检查",
				scope: "global",
				limit: 3,
			};

			// ① 配置未写该字段（默认启用）→ 语义通道召回到那条无共同关键词的记忆
			const on = await bridgeMemorySearch(session.id, params);
			expect(on.results).toHaveLength(1);
			expect(on.results[0].snippet).toContain("发版流程需要先跑单元测试");

			// ② 把 false 写进真实配置文件，再走既有刷新路径（markAllDirty → 下次
			// ensureStarted 重建）：FakeSessionClient 未注册 __!wa_pi_reload，走整进程重建，
			// _createSession 会重新 getConfig 并重建喂给记忆工具的 ctx。
			await store.setConfig({ semanticEnabled: false });
			expect((await store.getConfig()).semanticEnabled).toBe(false); // 文件确实写进去了
			am.markAllDirty();
			await am.ensureStarted(project.id, "dev", session.id);
			expect(fakes).toHaveLength(2); // 旧 ctx 已被替换（不重建则下面的断言会看到 1 条）

			// ③ 重建后的 ctx 只走词法 → 该查询零命中（语义通道被开关关掉）
			const off = await bridgeMemorySearch(session.id, params);
			expect(off.results).toHaveLength(0);
		} finally {
			try {
				dao.remove(row.id);
			} catch {
				// 尽力清理，失败静默
			}
			rmSync(configFile, { force: true });
		}
	},
);

// ─── 中断清理（askRegistry.cancelAll）接线 ──────────────────────────────────

const askParams: AskParams = {
	questions: [
		{
			question: "Q?",
			header: "h",
			options: [
				{ label: "A", description: "x" },
				{ label: "B", description: "y" },
			],
		},
	],
};

test("abort 取消该 session 的 pending ask（同步 cancelAll）", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const p = askRegistry.ask(
		session.id,
		"tc1",
		askParams,
		new AbortController().signal,
	);
	await am.abort(session.id);
	expect((await p).cancelled).toBe(true);
});

test("abort 取消 pending ask", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const p = askRegistry.ask(
		session.id,
		"tc1",
		askParams,
		new AbortController().signal,
	);
	await am.abort(session.id);
	expect((await p).cancelled).toBe(true);
});

test("disposeSession 取消 pending ask", async () => {
	const { project, session, am } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const p = askRegistry.ask(
		session.id,
		"tc1",
		askParams,
		new AbortController().signal,
	);
	await am.disposeSession(session.id);
	expect((await p).cancelled).toBe(true);
});

// ─── 历史消息 reconcile 兜底 ────────────────────────────────────────────────

test("ensureStarted 对 dangling ask 调用注入 cancelled toolResult（重启兜底）", async () => {
	// 构造一条 dangling ask 调用的历史：assistant 消息含 ask_user_question toolCall，无对应 toolResult
	const danglingMessages = [
		{
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "tc-dangling",
					name: "ask_user_question",
					arguments: askParams,
				},
			],
			model: "test-model",
			stopReason: "tool_use",
			timestamp: 1,
		},
	];
	const fakes: FakeSessionClient[] = [];
	const factory = (o: RpcClientOpts) => {
		const fake = new FakeSessionClient(o);
		fake.messagesToReturn = danglingMessages;
		fakes.push(fake);
		return fake as unknown as RpcClient;
	};
	const { project, session, am } = await setup({ createClientFn: factory });
	await am.ensureStarted(project.id, "dev", session.id);

	const msgs = am.getMessages(session.id);
	expect(msgs.length).toBe(danglingMessages.length + 1);
	const last = msgs[msgs.length - 1];
	expect(last.role).toBe("toolResult");
	expect(last.isError).toBe(false);
	expect(last.toolCallId).toBe("tc-dangling");
});

// ─── skill 路径（--skill 参数） ─────────────────────────────────────────────

function tmpSkillRoot() {
	const root = `/tmp/wa-pi-skill-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	mkdirSync(join(root, "skills"), { recursive: true }); // builtin（空）
	return root;
}
function createSkillAt(dir: string, name: string, desc: string) {
	mkdirSync(join(dir, name), { recursive: true });
	writeFileSync(
		join(dir, name, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n`,
	);
}

test("ensureStarted 把启用 skill 路径作为 --skill 传给 pi", async () => {
	const skillRoot = tmpSkillRoot();
	tmpPaths.push(skillRoot);
	const projectSkills = join(skillRoot, ".pi", "skills");
	createSkillAt(projectSkills, "my-skill", "测试技能");
	const skillManager = new SkillManager(skillRoot);

	const { project, session, am, fakes } = await setup({
		skillManager,
		projectCwd: skillRoot,
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const skills = argValues(fakes[0].opts.args ?? [], "--skill");
	expect(skills).toContain(join(projectSkills, "my-skill"));
});

test("--skill 包含 builtin 来源的 skill（因为已禁用 Pi 默认扫描，必须由 WaPi 显式传入）", async () => {
	const skillRoot = tmpSkillRoot();
	tmpPaths.push(skillRoot);
	createSkillAt(join(skillRoot, "skills"), "builtin-skill", "内置"); // builtin
	const projectSkills = join(skillRoot, ".pi", "skills");
	createSkillAt(projectSkills, "proj-skill", "项目");
	const skillManager = new SkillManager(skillRoot);

	const { project, session, am, fakes } = await setup({
		skillManager,
		projectCwd: skillRoot,
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const args = fakes[0].opts.args ?? [];
	expect(args).toContain("--no-skills");
	const skills = argValues(args, "--skill");
	expect(skills).toContain(join(projectSkills, "proj-skill"));
	expect(skills).toContain(join(join(skillRoot, "skills"), "builtin-skill"));
	// --skill 顺序：项目目录在前（pi 侧同名先到先得，顺序错会让列表与运行时不一致）
	expect(skills.indexOf(join(projectSkills, "proj-skill"))).toBeLessThan(
		skills.indexOf(join(skillRoot, "skills", "builtin-skill")),
	);
});

test("skillManager 为空时仍传 --no-skills 但不传 --skill", async () => {
	const { project, session, am, fakes } = await setup(); // 不传 skillManager
	await am.ensureStarted(project.id, "dev", session.id);

	const args = fakes[0].opts.args ?? [];
	expect(args).toContain("--no-skills");
	expect(args).not.toContain("--skill");
});

test("skillsAllOff=true 时不传任何 --skill（显式全不选，仍传 --no-skills）", async () => {
	const skillRoot = tmpSkillRoot();
	tmpPaths.push(skillRoot);
	const projectSkills = join(skillRoot, ".pi", "skills");
	createSkillAt(projectSkills, "my-skill", "测试技能");
	const skillManager = new SkillManager(skillRoot);

	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			skills: [],
			skillsAllOff: true, // 显式全不选
			partners: { askTo: [] },
		})),
	} as any;
	const { project, session, am, fakes } = await setup({
		skillManager,
		configStore,
		projectCwd: skillRoot,
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const args = fakes[0].opts.args ?? [];
	expect(args).toContain("--no-skills");
	const skills = argValues(args, "--skill");
	// 全不选：即使全局有启用的技能，也不应传入任何 --skill
	expect(skills).toEqual([]);
});

// ─── 进程崩溃 ───────────────────────────────────────────────────────────────

test("进程意外退出 → 合成 message_end 错误事件 + 下次 ensureStarted 重建新 client", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	// 该会话已发过消息（piSessionFile 存在），是正常会话崩溃而非孤儿——不会被回滚删除
	writeFileSync(session.piSessionFile, '{"role":"user","content":"hi"}\n');
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(1);

	fakes[0].simulateCrash(3);

	// 合成错误事件（前端 ⚠️ 渲染管线）
	const crashEvent = events.find(
		(x) => x.e.type === "message_end" && x.e.message?.stopReason === "error",
	);
	expect(crashEvent).toBeDefined();
	expect(crashEvent!.sessionId).toBe(session.id);
	expect(crashEvent!.e.message.errorMessage).toContain("agent 进程意外退出");
	expect(crashEvent!.e.message.errorMessage).toContain("code=3");

	// 崩溃后下次 ensureStarted 拆除重建
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(2);
	expect(fakes[1]).not.toBe(fakes[0]);
	expect(fakes[1].started).toBe(true);
});

test("进程意外退出 → 合成 extension_error 事件（崩溃现场进系统设置-诊断列表）", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	writeFileSync(session.piSessionFile, '{"role":"user","content":"hi"}\n');
	await am.ensureStarted(project.id, "dev", session.id);
	expect(fakes).toHaveLength(1);

	fakes[0].simulateCrash(3);

	// 合成诊断事件：前端既有管线（toast + 诊断列表）零改造接收。
	// event 形如 "crash(code=3)"；extensionPath 恒为 "agent-crash"
	// （前端 extensionNameFromPath 取 basename → 诊断列表展示 "agent-crash"）。
	const diagEvent = events.find((x) => x.e.type === "extension_error");
	expect(diagEvent).toBeDefined();
	expect(diagEvent!.sessionId).toBe(session.id);
	const e = diagEvent!.e as {
		extensionPath: string;
		event: string;
		error: string;
	};
	expect(e.extensionPath).toBe("agent-crash");
	expect(e.event).toContain("crash");
	expect(e.event).toContain("code=3");
	// agentName 必在 error 文本（stderr 为空时 fallback 文案也带）；测试 fake 的
	// getStderrTail 可选链兼容——无 stderr 内容时走 "现场已落盘" 分支
	expect(e.error).toContain("dev");
});

// ─── 孤儿会话回滚（getCommands 兜底创建的 session 无消息文件，进程退出时删除记录）──

test("孤儿会话（piSessionFile 不存在）进程退出 → 用户创建的会话不误删（仅占位记录可清理）", async () => {
	const rollbacks: string[] = [];
	const projectStore = newProjectStore();
	const project = await projectStore.createProject({
		name: "测试",
		cwd: "/tmp",
	});
	const session = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "dev",
	});
	// 故意不创建 piSessionFile 文件（模拟孤儿：getCommands 创建了记录但从未 prompt）
	expect(existsSync(session.piSessionFile)).toBe(false);

	const fakes: FakeSessionClient[] = [];
	const am = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: () => {},
		createClientFn: fakeClientFactory(fakes),
		// MCP 枚举注入 fake：真实 McpAdmin 会 spawn `pi mcp list` 真连服务器
		mcpAdmin: makeFakeMcpAdmin(),
		onSessionRollback: (sid) => rollbacks.push(sid),
	});
	managers.push(am);
	syspromptSessionIds.push(session.id);

	await am.ensureStarted(project.id, "dev", session.id);
	// 模拟进程崩溃退出（非主动 dispose）
	fakes[0].simulateCrash(1);

	// 回滚：新契约下孤儿回滚仅清理预热占位记录（deleteSessionIfPlaceholder），
	// 用户创建的正常会话即使从未 prompt 也不误删（曾致新会话被丢进回收站）
	await new Promise((r) => setTimeout(r, 50)); // 等 fire-and-forget 清理尝试落盘
	const { sessions } = await projectStore.loadActive();
	expect(sessions.find((s) => s.id === session.id)).toBeDefined();
	expect(rollbacks).toEqual([]);
});

test("正常会话（piSessionFile 存在）进程崩溃退出 → 不删除 session 记录", async () => {
	const rollbacks: string[] = [];
	const projectStore = newProjectStore();
	const project = await projectStore.createProject({
		name: "测试",
		cwd: "/tmp",
	});
	const session = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "测试",
	});
	// 创建 piSessionFile 文件（模拟正常会话：已发过消息，pi 落盘了 jsonl）
	writeFileSync(session.piSessionFile, '{"role":"user","content":"hi"}\n');

	const fakes: FakeSessionClient[] = [];
	const am = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: () => {},
		createClientFn: fakeClientFactory(fakes),
		// MCP 枚举注入 fake：真实 McpAdmin 会 spawn `pi mcp list` 真连服务器
		mcpAdmin: makeFakeMcpAdmin(),
		onSessionRollback: (sid) => rollbacks.push(sid),
	});
	managers.push(am);
	syspromptSessionIds.push(session.id);

	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].simulateCrash(1);

	await new Promise((r) => setTimeout(r, 50));
	const { sessions } = await projectStore.load();
	// 正常会话崩溃不删除（只标记 crashed 待重建）
	expect(sessions.find((s) => s.id === session.id)).toBeDefined();
	expect(rollbacks).toEqual([]);
});

test("进程崩溃退出 → 现场落盘 <WA_PI_DIR>/logs/agent-crash.log（session/code 可查）", async () => {
	const { project, session, am, fakes } = await setup({});
	// 正常会话（有消息文件）才走崩溃分支而非孤儿回滚
	writeFileSync(session.piSessionFile, '{"role":"user","content":"hi"}\n');
	await am.ensureStarted(project.id, "dev", session.id);

	fakes[0].simulateCrash(133);

	// logAgentCrash 是 fire-and-forget 追加写，轮询等待落盘
	const logPath = join(WA_PI_DIR, "logs", "agent-crash.log");
	let text = "";
	for (let i = 0; i < 100; i++) {
		try {
			text = readFileSync(logPath, "utf8");
		} catch {
			/* 文件尚未产生，继续等 */
		}
		if (text.includes(`session=${session.id}`)) break;
		await new Promise((r) => setTimeout(r, 20));
	}
	expect(text).toContain(`session=${session.id}`);
	expect(text).toContain("agent=dev");
	expect(text).toContain("code=133");
});

// ─── 静态断言 ───────────────────────────────────────────────────────────────

test("WA_PI_DEFAULT_SYSTEM_PROMPT 含 @[agentName] 委托规则文案", () => {
	// 委托规则在 delegate-mechanism 段（DEFAULT_DELEGATE_MECHANISM_PROMPT）
	const { DEFAULT_DELEGATE_MECHANISM_PROMPT } = require("../src/system-prompt");
	const fullDefault = `${WA_PI_DEFAULT_SYSTEM_PROMPT}\n\n${DEFAULT_DELEGATE_MECHANISM_PROMPT}`;
	// @ 语法两种写法都接受（2026-09-18 委派提示词精简后写作 @agentName，早期为 @[agentName]）
	expect(fullDefault).toMatch(/@\[?agentName\]?/);
	expect(fullDefault).toContain("delegate");
	// Task Contract 小节已按「判定细则收敛到工具描述」的分层移入 DELEGATE_DESCRIPTION
	//（写作「任务自含范围/输出格式/约束」），因此只要求模型可见面上仍有该约定，不锁具体位置与措辞。
	const { DELEGATE_DESCRIPTION } = require("@wa-pi/shared/tool-schemas");
	expect(`${fullDefault}\n${DELEGATE_DESCRIPTION}`).toMatch(
		/Task Contract|任务自含范围/,
	);
});

// ─── 队列：followUpList / steerMessage / abort ────────────────────────────

test("prompt 在 busy 时追加到 followUpList（不直接发送）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// 模拟 agent 运行中
	fakes[0].autoSettle = false;
	fakes[0].prompted = [];

	await am.prompt(session.id, "测试消息1", { model: MODEL });

	// 第一条消息直接发送（agent 尚未 busy）
	expect(fakes[0].prompted).toHaveLength(1);
	expect(fakes[0].prompted[0]).toContain("测试消息1");

	// 模拟 agent 开始运行（busy=true），再发第二条
	fakes[0].emit({ type: "agent_start" });
	fakes[0].prompted = [];

	await am.prompt(session.id, "排队消息2", { model: MODEL });

	// busy 状态时追加到本地列表，不调 prompt
	expect(fakes[0].prompted).toHaveLength(0);

	// 验证 followUpList 内容（对象条目，含文本/images；pendingId 关联 WAL 条目，
	// 投递成功后 ack 用——2026-10-08 pending WAL 修复新增字段）
	const handle = (am as any).sessions.get(session.id);
	expect(handle.followUpList).toEqual([
		{ text: "排队消息2", images: [], pendingId: expect.any(String) },
	]);
});

test("agent_settled 自动 drain followUpList", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// 手动设置 followUpList 内容
	const handle = (am as any).sessions.get(session.id);
	handle.followUpList = [
		{ text: "消息1", images: [] },
		{ text: "消息2", images: [] },
	];
	handle.busy = true;
	fakes[0].autoSettle = false;

	// 注入 agent_settled 事件
	fakes[0].prompted = [];
	fakes[0].emit({ type: "agent_settled" });

	// 第一条消息已被 drain（_sendPromptNow 重设 busy=true；发送前自动压缩检查引入异步延迟，轮询等待）
	await waitFor(() => fakes[0].prompted.length === 1);
	expect(fakes[0].prompted).toHaveLength(1);
	expect(fakes[0].prompted[0]).toBe("消息1");

	// 第二条还在列表
	expect(handle.followUpList).toEqual([{ text: "消息2", images: [] }]);
});

test("steerMessage 空闲时降级为 prompt", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// agent 空闲（默认 autoSettle=true 已 settled）
	fakes[0].steered = [];
	fakes[0].prompted = [];

	await am.steerMessage(session.id, "引导消息");

	// 空闲时降级为 prompt，不走 steer
	expect(fakes[0].steered).toHaveLength(0);
	expect(fakes[0].prompted).toHaveLength(1);
	expect(fakes[0].prompted[0]).toBe("引导消息");
});

test("steerMessage 空闲直发时移除已排队的同文本消息并广播 queue_update（回归：第一条引导后队列不变）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// 阻止 _sendPromptNow 后自动 agent_settled drain B（否则 B 也被自动消费，无法隔离验证「A 被移除」）
	fakes[0].autoSettle = false;

	// 构造 followUpList 有两条排队消息（模拟 agent 运行中连发 A、B 后 idle）
	const handle = (am as any).sessions.get(session.id);
	handle.followUpList = [
		{ text: "排队消息A", images: [] },
		{ text: "排队消息B", images: [] },
	];
	handle.busy = false; // 空闲

	// 用户点第一条 A 的「引导/立即」→ steerMessage(A)
	await am.steerMessage(session.id, "排队消息A");

	// A 已被发送（空闲直发），应从 followUpList 移除，只剩 B
	expect(fakes[0].prompted).toContain("排队消息A");
	expect(handle.followUpList).toEqual([{ text: "排队消息B", images: [] }]);
});

test("steerMessage 运行中时调用 pi steer", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// agent 运行中
	fakes[0].autoSettle = false;
	fakes[0].emit({ type: "agent_start" });
	fakes[0].steered = [];
	fakes[0].prompted = [];

	await am.steerMessage(session.id, "运行中引导");

	// 运行中时走 pi 原生 steer
	expect(fakes[0].steered).toHaveLength(1);
	expect(fakes[0].steered[0]).toBe("运行中引导");
	expect(fakes[0].prompted).toHaveLength(0);
});

test("clearQueue 调 pi clear_queue RPC 并清空双队列 + 推 queue_update", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);

	const handle = (am as any).sessions.get(session.id);
	// 运行中场景：steerList 镜像 pi 侧 steering 队列，followUp 为本地排队
	handle.steerList = [{ text: "运行中引导", images: [] }];
	handle.followUpList = [{ text: "排队消息", images: [] }];
	handle.busy = true;
	// pi 0.84.4 clear_queue 返回被清文本
	fakes[0].clearQueueToReturn = {
		steering: ["运行中引导"],
		followUp: ["排队消息"],
	};

	await am.clearQueue(session.id);

	// pi clear_queue RPC 被调用
	expect(fakes[0].clearQueueCalls).toBe(1);
	// 双队列清空（pi 侧已清，本地镜像同步）
	expect(handle.steerList).toEqual([]);
	expect(handle.followUpList).toEqual([]);
	// 推送 queue_update（双队列空，前端对齐）
	const qu = events.filter((e) => e.e.type === "queue_update").at(-1);
	expect(qu?.e).toMatchObject({ steering: [], followUp: [] });
});

test("clearQueue：pi RPC 失败（旧版 pi 无 clear_queue）→ 兜底仅清本地队列", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	const handle = (am as any).sessions.get(session.id);
	handle.followUpList = [{ text: "排队消息", images: [] }];
	fakes[0].nextClearQueueError = new Error("旧版 pi 无 clear_queue");

	await am.clearQueue(session.id);

	expect(fakes[0].clearQueueCalls).toBe(1);
	expect(handle.followUpList).toEqual([]);
});

test("abort 保留 followUpList 并调用 client.abort", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	const handle = (am as any).sessions.get(session.id);
	handle.followUpList = [{ text: "排队消息", images: [] }];
	handle.busy = true;

	await am.abort(session.id);

	// 2026-11-18 语义修正：停止不再丢队列（「立即」曾在停止后无消息可点）
	expect(handle.followUpList.map((e: any) => e.text)).toEqual(["排队消息"]);
	// busy 归 false
	expect(handle.busy).toBe(false);
	// 调用了 client.abort
	expect(fakes[0].aborts).toBe(1);
});

test("agent skills 白名单：只传 config.skills 指定的技能路径给 pi", async () => {
	const skillRoot = tmpSkillRoot();
	tmpPaths.push(skillRoot);
	createSkillAt(join(skillRoot, "skills"), "skill-a", "A");
	createSkillAt(join(skillRoot, "skills"), "skill-b", "B");
	const projectSkills = join(skillRoot, ".pi", "skills");
	createSkillAt(projectSkills, "skill-c", "C");
	const skillManager = new SkillManager(skillRoot);

	// agent 配置只允许 skill-a 和 skill-c
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "pm",
			skills: ["skill-a", "skill-c"],
			partners: { askTo: [] },
		})),
	} as any;

	const { project, session, am, fakes } = await setup({
		skillManager,
		configStore,
		projectCwd: skillRoot,
	});
	await am.ensureStarted(project.id, "pm", session.id);

	const skills = argValues(fakes[0].opts.args ?? [], "--skill");
	// skill-a 和 skill-c 在列表中，skill-b 不在
	expect(skills.some((s) => s.includes("skill-a"))).toBe(true);
	expect(skills.some((s) => s.includes("skill-c"))).toBe(true);
	expect(skills.some((s) => s.includes("skill-b"))).toBe(false);
});

test("agent skills 空数组 = 全量（不传白名单时所有启用技能都传给 pi）", async () => {
	const skillRoot = tmpSkillRoot();
	tmpPaths.push(skillRoot);
	createSkillAt(join(skillRoot, "skills"), "skill-a", "A");
	createSkillAt(join(skillRoot, "skills"), "skill-b", "B");
	const skillManager = new SkillManager(skillRoot);

	// agent 配置 skills 为空数组 → 全量
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			skills: [],
			partners: { askTo: [] },
		})),
	} as any;

	const { project, session, am, fakes } = await setup({
		skillManager,
		configStore,
	});
	await am.ensureStarted(project.id, "dev", session.id);

	const skills = argValues(fakes[0].opts.args ?? [], "--skill");
	expect(skills.some((s) => s.includes("skill-a"))).toBe(true);
	expect(skills.some((s) => s.includes("skill-b"))).toBe(true);
});

test("message_end 透传 usage 字段到消息历史", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);

	// 模拟 Pi 的 message_end 事件，携带 usage
	const usageData = {
		input: 3200,
		output: 1100,
		cacheRead: 1500,
		cacheWrite: 200,
		totalTokens: 4300,
	};
	fakes[0].emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "hello" }],
			model: "test-model",
			stopReason: "stop",
			timestamp: Date.now(),
			usage: usageData,
		},
	});

	// usage 应被保留在消息历史中
	const messages = am.getMessages(session.id);
	expect(messages.length).toBe(1);
	expect(messages[0].usage).toEqual(usageData);
});

// ─── getCommands：拉取 pi 运行时 slash 命令 ─────────────────────────────────

test("getCommands 转发 pi get_commands 并返回合并的命令清单", async () => {
	const { am, project, session, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	// 预置 pi 返回三类命令（模拟插件 / prompt / skill）
	fakes[0].commandsToReturn = [
		{ name: "goal", description: "设定目标", source: "extension" },
		{ name: "review", description: "代码审查模板", source: "prompt" },
		{ name: "skill:writer", description: "写作技能", source: "skill" },
	];

	const commands = await am.getCommands(session.id);

	// 应原样返回 pi 的三类命令（过滤 skill 是前端 store 的职责，kernel 不过滤）
	expect(commands).toHaveLength(3);
	expect(commands.map((c) => c.name)).toEqual([
		"goal",
		"review",
		"skill:writer",
	]);
	expect(commands[0]).toEqual({
		name: "goal",
		description: "设定目标",
		source: "extension",
	});
});

test("getCommands 无活跃进程时触发冷启动守卫", async () => {
	const { am, session, fakes } = await setup();
	// 不先 ensureStarted，直接调 getCommands → 应触发冷启动（同 reloadSession 守卫）
	// 冷启动是异步的，且 getCommands 在 ensureStarted 完成后立即读 commandsToReturn；
	// 这里只验证冷启动被触发（fake.started=true），命令返回值不依赖时序断言。
	await am.getCommands(session.id).catch(() => {}); // commandsToReturn 默认空，返回 []
	expect(fakes[0].started).toBe(true);
});

test("getCommands 会话不存在时返回空数组（未提供 projectId/agentName）", async () => {
	const { am } = await setup();
	// 无 projectId/agentName 时无法自动创建 session，返回空数组
	const commands = await am.getCommands("不存在的session");
	expect(commands).toEqual([]);
});

test("getCommands 会话不存在时自动创建 session 并返回命令", async () => {
	// 自定义工厂：让新创建的 fake client 预设 commandsToReturn
	const fakes2: FakeSessionClient[] = [];
	const customFactory = (opts: RpcClientOpts) => {
		const fake = new FakeSessionClient(opts);
		fake.commandsToReturn = [
			{ name: "goal", description: "设定目标", source: "extension" },
		];
		fakes2.push(fake);
		return fake as unknown as RpcClient;
	};

	const { am, project } = await setup({ createClientFn: customFactory });

	// session 不存在但有 projectId+agentName → 自动创建 + 启动 pi 进程 + 返回命令
	const commands = await am.getCommands("new-session-id", project.id, "dev");

	expect(commands).toHaveLength(1);
	expect(commands[0].name).toBe("goal");

	// session 已被创建并存到 ProjectStore（预热占位记录：不进侧栏，首条消息时转正）
	const { sessions } = await (am as any).opts.projectStore.load();
	const created = sessions.find((s: any) => s.id === "new-session-id");
	expect(created).toBeTruthy();
	expect(created.placeholder).toBe(true);
});

test("getCommands 附加 packageName 且不产生 tuiOnly 字段", async () => {
	// 造两个临时扩展包：goal-ext / plain-ext（package.json name 即 packageName 来源）
	const root = join(WA_PI_DIR, "tmp", `pkg-name-${Date.now()}`);
	tmpPaths.push(root);
	const goalDir = join(root, "goal-ext");
	mkdirSync(goalDir, { recursive: true });
	writeFileSync(
		join(goalDir, "package.json"),
		JSON.stringify({ name: "goal-ext" }),
	);
	writeFileSync(join(goalDir, "index.ts"), `export const x = 1;\n`);
	const plainDir = join(root, "plain-ext");
	mkdirSync(plainDir, { recursive: true });
	writeFileSync(
		join(plainDir, "package.json"),
		JSON.stringify({ name: "plain-ext" }),
	);
	writeFileSync(join(plainDir, "index.ts"), `export const y = 2;\n`);

	const { am, project, session, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].commandsToReturn = [
		{
			name: "goal",
			source: "extension",
			sourceInfo: { path: join(goalDir, "index.ts") },
		},
		{
			name: "hello",
			source: "extension",
			sourceInfo: { path: join(plainDir, "index.ts") },
		},
		{ name: "orphan", source: "extension" }, // 无 sourceInfo → 原样保留
	];

	const commands = await am.getCommands(session.id);
	expect(commands.map((c) => c.name)).toEqual(["goal", "hello", "orphan"]);
	expect(commands.find((c) => c.name === "goal")?.packageName).toBe("goal-ext");
	expect(commands.find((c) => c.name === "hello")?.packageName).toBe(
		"plain-ext",
	);
	// 无 sourceInfo 的命令原样返回（不附加 packageName）
	expect(commands.find((c) => c.name === "orphan")?.packageName).toBeUndefined();
	// tuiOnly 静态扫描已删除：不再产生 tuiOnly 字段
	expect(commands.every((c) => !("tuiOnly" in c))).toBe(true);
});

test("getCommands 合并 extension 命令开关状态（enabled：命中 toggles 用开关值，未记录缺省 true）", async () => {
	// 造一个临时扩展包：resolvePackageName 从 sourceInfo.path 读 package.json 解析包名
	const root = join(WA_PI_DIR, "tmp", `toggles-merge-${Date.now()}`);
	tmpPaths.push(root);
	const extDir = join(root, "goal-ext");
	mkdirSync(extDir, { recursive: true });
	writeFileSync(
		join(extDir, "package.json"),
		JSON.stringify({ name: "goal-ext" }),
	);
	writeFileSync(join(extDir, "index.ts"), `export const y = 1;\n`);

	const { am, project, session, fakes } = await setup({
		extensionManager: {
			// ensureStarted 会调 listEnabledPackageNames 决定 -e 扩展路径
			listEnabledPackageNames: async () => [],
			getCommandToggles: async () => ({ "goal-ext": { goal: true } }),
		},
	});
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].commandsToReturn = [
		{
			name: "goal",
			source: "extension",
			sourceInfo: { path: join(extDir, "index.ts") },
		},
		{
			name: "hello",
			source: "extension",
			sourceInfo: { path: join(extDir, "index.ts") },
		},
		{ name: "review", description: "代码审查模板", source: "prompt" },
	];

	const commands = await am.getCommands(session.id);

	expect(commands).toHaveLength(3);
	// 开启的命令 → enabled: true
	expect(commands.find((c) => c.name === "goal")?.enabled).toBe(true);
	// 未记录开关的命令 → 缺省 true（附加命令默认全部开启）
	expect(commands.find((c) => c.name === "hello")?.enabled).toBe(true);
	// 非 extension 命令（prompt 来源）→ 不附加 enabled（保持 kernel 不填 enabled 的语义）
	expect(commands.find((c) => c.name === "review")?.enabled).toBeUndefined();
});

// ─── getCommands：dirty 进程（扩展/技能变更待重建）处理 ─────────────────────

test("getCommands 命中 dirty 进程先热重载再取（安装扩展后清单不过期）", async () => {
	const { am, project, session, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].commandsToReturn = [
		{ name: "old-cmd", source: "extension" },
		{ name: "__!wa_pi_reload", source: "extension" },
	];
	expect((await am.getCommands(session.id)).map((c) => c.name)).toEqual([
		"old-cmd",
		"__!wa_pi_reload",
	]);

	am.markAllDirty(); // 模拟安装/卸载扩展
	await am.getCommands(session.id);
	// 扩展 dirty 走热重载：进程不重建，reloadExtensions 被调（真实环境下命令由 session.reload 刷新）
	expect(fakes).toHaveLength(1);
	expect(fakes[0].reloaded).toBe(1);
});

test("getCommands 借用进程时热重载 dirty 进程再取", async () => {
	const { am, project, session, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].commandsToReturn = [
		{ name: "old-cmd", source: "extension" },
		{ name: "__!wa_pi_reload", source: "extension" },
	];

	am.markAllDirty();
	// 「附加命令」弹窗链路：getCommands("") 借用活跃进程
	await am.getCommands("不存在的session");
	// 扩展 dirty 走热重载：进程不重建，reloadExtensions 被调
	expect(fakes).toHaveLength(1);
	expect(fakes[0].reloaded).toBe(1);
});

test("getCommands 借用干净进程不触发重建", async () => {
	const { am, project, session, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].commandsToReturn = [{ name: "goal", source: "extension" }];

	const commands = await am.getCommands("不存在的session");
	expect(fakes).toHaveLength(1); // 无 dirty 标记：直接借用，不重建
	expect(commands.map((c) => c.name)).toEqual(["goal"]);
});

// ─── 扩展命令拦截 prompt 时不卡在 thinking 状态 ─────────────────────────────
// 当扩展命令（如 /goal）拦截 prompt 时，agent_start 不会触发，
// _sendPromptNow 的乐观 busy=true 必须能复位，否则前端永远显示"思考中"。
test("扩展命令拦截 prompt 时不卡在 busy 状态", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);

	// 模拟扩展命令拦截：prompt 返回成功但 agent_start 不触发
	fakes[0].autoSettle = false;

	await am.prompt(session.id, "/goal", { model: MODEL });

	// prompt 返回后乐观 busy=true，等待 _sendPromptNow 内延迟检查复位
	await new Promise((r) => setTimeout(r, 60));

	// session 不应 busy（扩展命令已处理完毕，agent 未启动）
	expect(am.isSessionBusy(session.id)).toBe(false);

	// thinkingSince 也应为 null（没有 agent_start）
	expect(am.getThinkingSince(session.id)).toBeNull();

	// 合成 agent_end：让前端退出 thinking / 清掉 loading 占位
	const syntheticEnd = events.find((x) => x.e.type === "agent_end");
	expect(syntheticEnd).toBeTruthy();
	// 合成事件必须带 synthetic 标记（前端不播完成音效/青蛙）
	expect((syntheticEnd!.e as { synthetic?: boolean }).synthetic).toBe(true);
});

// ─── 扩展 dialog 子协议：_onExtUiRequest 广播契约（前端 Task 4 消费的字段名）───

test("extension dialog 请求广播 extension_dialog 事件，载荷字段齐全（requestId/method/title/message/options/placeholder/prefill）", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);

	// 模拟 pi 扩展发起 select 对话：onUiRequest 挂起等前端应答
	const pending = fakes[0].opts.onUiRequest!({
		type: "extension_ui_request",
		id: "req-1",
		method: "select",
		title: "选择方案",
		message: "请选一个",
		options: ["A", "B"],
		placeholder: "输入…",
		prefill: "预填",
		timeout: 30000,
	});

	const ev = events.find((x) => x.e.type === "extension_dialog");
	expect(ev).toBeTruthy();
	expect(ev!.sessionId).toBe(session.id);
	expect(ev!.projectId).toBe(project.id);
	// 前端 ExtensionDialog 依赖的字段名契约：改名/漏字段会让弹窗拿不到数据
	expect(ev!.e).toEqual({
		type: "extension_dialog",
		requestId: "req-1",
		method: "select",
		title: "选择方案",
		message: "请选一个",
		options: ["A", "B"],
		placeholder: "输入…",
		prefill: "预填",
		timeout: 30000,
	});

	// 前端应答（POST /api/extensions/dialog/respond → extUiRegistry.respond）后 promise 落地
	expect(extUiRegistry.respond("req-1", { value: "A" })).toBe(true);
	await expect(pending).resolves.toEqual({ value: "A" });
});

test("extension dialog 请求 title/message/options 剥离 ANSI 转义；缺省字段为 undefined", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);

	const pending = fakes[0].opts.onUiRequest!({
		type: "extension_ui_request",
		id: "req-2",
		method: "confirm",
		title: "[31m确认删除[0m",
		message: "[1m确定吗？[0m",
	});

	const ev = events.find((x) => x.e.type === "extension_dialog");
	expect(ev!.e.requestId).toBe("req-2");
	expect(ev!.e.method).toBe("confirm");
	expect(ev!.e.title).toBe("确认删除");
	expect(ev!.e.message).toBe("确定吗？");
	// 未提供的字段为 undefined（前端按可选渲染）
	expect(ev!.e.options).toBeUndefined();
	expect(ev!.e.placeholder).toBeUndefined();
	expect(ev!.e.prefill).toBeUndefined();

	extUiRegistry.respond("req-2", { confirmed: true });
	await pending;
});

// ─── 回合看门狗（任务 3：pi 假死自动恢复）───────────────────────────────
// 背景：主会话 busy 复位完全依赖 pi 发 agent_settled。pi 假死（MCP 工具卡死 /
// LLM 流停滞但 TCP 未断 / 扩展死锁）时不退出也不发事件 → busy 永真：前端永久
// 「思考中」、排队消息永不 drain。回合看门狗：busy 期间无任何 pi 事件超过 idleMs
// 强杀进程走崩溃恢复路径。等待用户回答（ask / 扩展 dialog）是正常的长无事件状态，
// 看门狗触发时检查 pending 并跳过重新武装。

test("移除回合看门狗：busy 后无任何事件不再强杀主代理（主代理异常由 pi 自身兑底）", async () => {
	const events: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events });
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;
	await am.prompt(session.id, "你好", { model: MODEL });
	// agent_start 置位 thinkingSince，防 _sendPromptNow 的 50ms 乐观复位清掉 busy
	fake.emit({ type: "agent_start" } as any);
	// 之后无任何事件（模拟 pi 静默/长等待）→ 主代理进程必须保持存活：
	// 回合看门狗已移除，主代理异常由 pi 自身有界重试兑底，不再由 kernel 强杀。
	await new Promise((r) => setTimeout(r, 400));
	expect(fake.alive).toBe(true); // 主代理不被看门狗强杀
	fake.emit({ type: "agent_settled" } as any);
});

test("abort 成功返回后广播 agent_end（前端退出思考态兜底）", async () => {
	// 复现「点击停止后前端永远思考中」：abort RPC 立即成功返回（不 hang），
	// 但 pi 侧不再广播 agent_settled。前端退出 thinking 只能靠额外的 agent_end。
	const received: CapturedEvent[] = [];
	const { project, session, am, fakes } = await setup({ events: received });
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0];
	fake.autoSettle = false;
	// 模拟正在跑的一轮（agent_start 已置位 thinkingSince，busy=true）
	await am.prompt(session.id, "进行中", { model: MODEL });
	fake.emit({ type: "agent_start" } as any);
	// 清掉此前 prompt 可能产生的记录，聚焦 abort 之后的广播
	received.length = 0;

	await am.abort(session.id);
	expect(fake.aborts).toBe(1);

	// abort 成功后必须合成 agent_end 让前端退出思考态
	const types = received.map((r) => r.e?.type);
	expect(types).toContain("agent_end");
	// 合成事件必须带 synthetic 标记：pi 若已广播真实 agent_end（第 1 声），
	// 合成兜底不得再触发音效（第 2 声）——一次完成只叫一声
	const abortEnd = received.find((r) => r.e?.type === "agent_end")!;
	expect((abortEnd.e as { synthetic?: boolean }).synthetic).toBe(true);
});

test("ensureStarted 传入 excludeTools 时并入 --exclude-tools（定时任务排除 ask）", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id, {
		excludeTools: ["ask_user_question"],
	});
	const args = fakes[0].opts.args ?? [];
	const excluded = argValues(args, "--exclude-tools").flatMap((v) =>
		v.split(","),
	);
	expect(excluded).toContain("subagent"); // 既有排除不回归
	expect(excluded).toContain("ask_user_question");
});

// ===== 后台任务工具按会话来源排除（IM 与定时任务不允许） =====

test("IM 会话（source=im）：白名单里的后台任务工具被剔除并进黑名单", async () => {
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			tools: ["read", "bash", "background_run", "background_status", "background_cancel"],
		})),
	} as any;
	const { projectStore, project, am, fakes } = await setup({ configStore });
	const imSession = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "im",
		source: "im",
	});
	await am.ensureStarted(project.id, "dev", imSession.id);
	const args = fakes[0].opts.args ?? [];
	const tools = argValues(args, "--tools").flatMap((v) => v.split(","));
	expect(tools).toContain("read");
	expect(tools).toContain("bash");
	expect(tools).not.toContain("background_run");
	expect(tools).not.toContain("background_status");
	expect(tools).not.toContain("background_cancel");
	const excluded = argValues(args, "--exclude-tools").flatMap((v) =>
		v.split(","),
	);
	expect(excluded).toContain("background_run");
	expect(excluded).toContain("background_cancel");
});

test("定时任务会话（source=scheduler）同样排除后台任务工具", async () => {
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			tools: ["read", "background_run"],
		})),
	} as any;
	const { projectStore, project, am, fakes } = await setup({ configStore });
	const schedSession = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "sched",
		source: "scheduler",
	});
	await am.ensureStarted(project.id, "dev", schedSession.id);
	const args = fakes[0].opts.args ?? [];
	const tools = argValues(args, "--tools").flatMap((v) => v.split(","));
	expect(tools).toContain("read");
	expect(tools).not.toContain("background_run");
	const excluded = argValues(args, "--exclude-tools").flatMap((v) =>
		v.split(","),
	);
	expect(excluded).toContain("background_run");
});

test("普通会话（无 source）：白名单里的后台任务工具保留", async () => {
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			tools: ["read", "bash", "background_run"],
		})),
	} as any;
	const { project, session, am, fakes } = await setup({ configStore });
	await am.ensureStarted(project.id, "dev", session.id);
	const args = fakes[0].opts.args ?? [];
	const tools = argValues(args, "--tools").flatMap((v) => v.split(","));
	expect(tools).toContain("background_run");
	const excluded = argValues(args, "--exclude-tools").flatMap((v) =>
		v.split(","),
	);
	expect(excluded).not.toContain("background_run");
});

test("默认放行模式的 IM 会话：后台任务工具进黑名单", async () => {
	const { projectStore, project, am, fakes } = await setup();
	const imSession = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "im2",
		source: "im",
	});
	await am.ensureStarted(project.id, "dev", imSession.id);
	const args = fakes[0].opts.args ?? [];
	const tools = argValues(args, "--tools").flatMap((v) => v.split(","));
	expect(tools).not.toContain("background_run");
	const excluded = argValues(args, "--exclude-tools").flatMap((v) =>
		v.split(","),
	);
	expect(excluded).toContain("background_run");
	expect(excluded).toContain("background_cancel");
});

test("受限白名单 agent + excludeTools：白名单剔除该工具并进黑名单（无人值守强制排除）", async () => {
	const configStore = {
		getAgent: mock(async () => ({
			displayName: "dev",
			tools: ["read", "ask_user_question"],
		})),
	} as any;
	const { project, session, am, fakes } = await setup({ configStore });
	await am.ensureStarted(project.id, "dev", session.id, {
		excludeTools: ["ask_user_question"],
	});
	const args = fakes[0].opts.args ?? [];
	const tools = argValues(args, "--tools").flatMap((v) => v.split(","));
	expect(tools).toContain("read");
	expect(tools).not.toContain("ask_user_question");
	const excluded = argValues(args, "--exclude-tools").flatMap((v) =>
		v.split(","),
	);
	expect(excluded).toContain("ask_user_question");
});

// ─── listGlobalTools 的工具描述 ─────────────────────────────────────────────

test("listGlobalTools(map) 内置项带中文简介，MCP 项按 map 带描述，查不到的不带字段", async () => {
	const { am } = await setup({ mcpAdmin: makeFakeMcpAdmin([...MCP_SERVERS]) });
	const descriptions = new Map<string, string>([["mcp__dbx__query", "执行 SQL 查询"]]);
	const tools = await am.listGlobalTools(descriptions);

	// 内置工具：本地维护的中文简介
	const read = tools.find((t) => t.name === "read");
	expect(read?.source).toBe("内置");
	expect(read?.description).toBe(BUILTIN_TOOL_DESCRIPTIONS.read!);
	expect(read?.description?.length).toBeGreaterThan(0);

	// MCP 工具：按注册名命中 map
	expect(tools.find((t) => t.name === "mcp__dbx__query")?.description).toBe("执行 SQL 查询");
	// map 里没有的 MCP 工具：不带 description（不是空字符串）
	const list = tools.find((t) => t.name === "mcp__dbx__list");
	expect(list?.source).toBe("MCP");
	expect("description" in (list as object)).toBe(false);
});

test("listGlobalTools() 不传描述索引时不给 MCP 项塞空描述，内置项仍有简介", async () => {
	const { am } = await setup({ mcpAdmin: makeFakeMcpAdmin([...MCP_SERVERS]) });
	const tools = await am.listGlobalTools();

	for (const t of tools) {
		if (t.source === "MCP") expect("description" in t).toBe(false);
		if (t.source === "内置") expect(t.description?.length).toBeGreaterThan(0);
	}
});

// ─── invokeBackgroundNotify（后台任务回写的命令唤起）──────────────────────

test("invokeBackgroundNotify：命令已注册 → prompt(\"/__!wa_pi_bg_notify\") 且返回 true", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].commandsToReturn = [{ name: "__!wa_pi_bg_notify", source: "extension" }];

	const ok = await am.invokeBackgroundNotify(session.id);

	expect(ok).toBe(true);
	expect(fakes[0].prompted).toEqual(["/__!wa_pi_bg_notify"]);
});

test("invokeBackgroundNotify：命令未注册 → 返回 false 且不 prompt", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	// commandsToReturn 默认空——模拟 __!wa_pi_bg_notify 未注册

	const ok = await am.invokeBackgroundNotify(session.id);

	expect(ok).toBe(false);
	expect(fakes[0].prompted).toEqual([]);
});

test("invokeBackgroundNotify：会话 handle 不存在（进程已回收）→ false", async () => {
	const { am } = await setup();
	expect(await am.invokeBackgroundNotify("不存在的-session")).toBe(false);
});

test("invokeBackgroundNotify：getCommands/prompt 抛错 → console.warn 且返回 false，不抛", async () => {
	const { project, session, am, fakes } = await setup();
	await am.ensureStarted(project.id, "dev", session.id);
	fakes[0].commandsToReturn = [{ name: "__!wa_pi_bg_notify", source: "extension" }];
	fakes[0].nextPromptError = new Error("rpc 断开");

	const warns: unknown[][] = [];
	const spy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
		warns.push(args);
	});
	try {
		const ok = await am.invokeBackgroundNotify(session.id);
		expect(ok).toBe(false);
		expect(warns.length).toBeGreaterThan(0);
	} finally {
		spy.mockRestore();
	}
});
