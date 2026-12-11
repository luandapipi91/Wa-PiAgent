// steer-failure-broadcast.test.ts — 引导失败错误帧的可诊断性回归
//
// 现场（desktop.log 2026-12-11T09:38Z）：内核 busy 与 pi 实际状态错位时，引导被用
// 普通 prompt 通道发出（不带 streamingBehavior），pi 回
// "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp')..."，
// ws-server catch 后广播固定文案「引导失败」——不带 sessionId/agentName，真正原因
// 只进前端 console，用户和日志都无从判断。
//
// 契约：错误帧必须带上 sessionId（前端精确路由到出错会话）、agentName（不落到 "dev"
// 占位）、params.reason（人话原因，字典插值进主文案）与 detail（原始错误，供排查）。
import { test, expect, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { AgentManager } from "../src/agent-manager";
import { ConfigStore } from "../src/config-store";
import { ProjectStore } from "../src/project-store";
import { ProviderStore } from "../src/provider-store";
import { SkillManager } from "../src/skill-manager";
import { ExtensionManager } from "../src/extension-manager";
import { WSServer } from "../src/ws-server";
import {
	type FakeSessionClient,
	fakeClientFactory,
} from "./fixtures/fake-session-client";

const MODEL = "anthropic/test-model";

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const fn of cleanup.splice(0)) {
		try {
			await fn();
		} catch {
			/* 收尾失败不阻断后续 */
		}
	}
});

const tmp = (s: string) =>
	join(import.meta.dir, ".tmp-steer-fail-" + s + Math.random().toString(36).slice(2));

async function setup() {
	const cfgDir = tmp("cfg");
	const projFile = tmp("proj.json");
	const projectStore = new ProjectStore(projFile);
	const configStore = new ConfigStore(cfgDir);
	const providerStore = new ProviderStore(join(projFile, "..", "providers.json"));
	const skillManager = new SkillManager(join(projFile, "..", "skills"));
	const project = await projectStore.createProject({ name: "P", cwd: "/tmp" });
	const session = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "测试",
	});

	const fakes: FakeSessionClient[] = [];
	const agentManager = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: () => {},
		createClientFn: fakeClientFactory(fakes),
	});
	await agentManager.ensureStarted(project.id, "dev", session.id);

	const server = new WSServer({
		configStore,
		projectStore,
		providerStore,
		skillManager,
		extensionManager: new ExtensionManager(join(projFile, "..")),
		memoryStore: null as any,
		agentManager,
		channelManager: null,
		port: 0,
	});
	await server.start();
	const base = `http://127.0.0.1:${server.actualPort}`;

	cleanup.push(async () => {
		await server.stop();
		await agentManager.disposeAll().catch(() => {});
		rmSync(cfgDir, { recursive: true, force: true });
		rmSync(projFile, { force: true });
	});

	return { base, session, fake: fakes[0] };
}

/** 订阅 /api/events（SSE 单流广播），返回收到的原始分片与中止句柄 */
function startSseCollector(base: string) {
	const chunks: string[] = [];
	const ac = new AbortController();
	const ready = (async () => {
		const res = await fetch(`${base}/api/events`, { signal: ac.signal });
		const reader = res.body!.getReader();
		const dec = new TextDecoder();
		void (async () => {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					chunks.push(dec.decode(value, { stream: true }));
				}
			} catch {
				/* abort 中断，预期 */
			}
		})();
		const deadline = Date.now() + 3000;
		while (!chunks.join("").includes(": connected")) {
			if (Date.now() > deadline) throw new Error("SSE 订阅超时");
			await new Promise((r) => setTimeout(r, 10));
		}
	})();
	return { chunks, ac, ready };
}

/** 轮询收集的 SSE 分片，返回第一条指定 code 的 error 帧 */
async function waitForErrorFrame(chunks: string[], code: string): Promise<any> {
	const deadline = Date.now() + 3000;
	let last = "";
	while (Date.now() < deadline) {
		last = chunks.join("");
		for (const block of last.split("\n\n")) {
			const line = block.split("\n").find((l) => l.startsWith("data: "));
			if (!line) continue;
			try {
				const obj = JSON.parse(line.slice(6));
				if (obj.type === "error" && obj.code === code) return obj;
			} catch {
				/* 心跳/分片帧不参与断言 */
			}
		}
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`未收到 error 帧 code=${code}；已收尾部: ${last.slice(-800)}`);
}

test("[第二层] 引导失败错误帧带 sessionId/agentName/人话原因与原始 detail", async () => {
	const { base, session, fake } = await setup();
	const sse = startSseCollector(base);

	try {
		await sse.ready;
		fake.nextPromptError = new Error(
			"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
		);

		const res = await fetch(`${base}/api/sessions/${session.id}/steer`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: "引导一下" }),
		});
		// 与生产一致：错误只走广播，HTTP 回包仍是 ok（前端靠 SSE 帧渲染）
		expect(res.status).toBe(200);

		const frame = await waitForErrorFrame(sse.chunks, "session.steerFailed");
		expect(frame.sessionId).toBe(session.id);
		expect(frame.agentName).toBe("dev");
		expect(frame.params?.reason).toBe("智能体仍在处理上一条消息，请稍后重试");
		expect(frame.detail).toContain("already processing");
	} finally {
		sse.ac.abort();
	}
});

test("[第二层] 非已知错误保留截断后的原始原因（不吞掉排查线索）", async () => {
	const { base, session, fake } = await setup();
	const sse = startSseCollector(base);

	try {
		await sse.ready;
		fake.nextPromptError = new Error("No API key for provider");

		await fetch(`${base}/api/sessions/${session.id}/steer`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: "引导一下" }),
		});

		const frame = await waitForErrorFrame(sse.chunks, "session.steerFailed");
		expect(frame.params?.reason).toBe("No API key for provider");
		expect(frame.detail).toBe("No API key for provider");
	} finally {
		sse.ac.abort();
	}
});
