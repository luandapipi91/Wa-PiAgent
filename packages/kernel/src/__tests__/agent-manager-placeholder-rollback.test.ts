// agent-manager-placeholder-rollback.test.ts — 预热占位会话在主动关闭路径上的回滚
//
// 背景：getCommands 兜底创建的预热占位记录（title 空、placeholder=true）原本只在进程
// 意外崩溃（_onProcessExit，disposed=false）时回滚；而空闲回收 reapIdleSessions 与应用
// 退出 disposeAll 都走 disposeSession 主动关闭（disposed=true）→ _onProcessExit 首行直接
// return → 回滚被跳过 → 占位记录永久残留，之后被自动归档扫进回收站显示为空白行。
// 本测试锁定：disposeSession 对「仍是占位且从未写入消息文件」的会话同样执行回滚。
//
// 构造方式同 agent-manager-host-prompt.test.ts：ProjectStore 临时文件 + FakeSessionClient
// 注入 createClientFn。FakeSessionClient 不写 jsonl，故 handle.piSessionFile 指向的文件
// 不存在，正好命中「从未写入消息文件」的回滚条件。
import { test, expect, afterEach } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { AgentManager } from "../agent-manager";
import { ProjectStore } from "../project-store";
import {
	FakeSessionClient,
	fakeClientFactory,
} from "../../tests/fixtures/fake-session-client";
import { makeFakeMcpAdmin } from "../../tests/helpers/fake-mcp-admin";

const managers: AgentManager[] = [];
const tmpFiles: string[] = [];

afterEach(async () => {
	for (const am of managers.splice(0)) await am.disposeAll().catch(() => {});
	for (const f of tmpFiles.splice(0)) {
		try {
			rmSync(f, { force: true });
		} catch {
			// 尽力清理，失败不阻断
		}
	}
});

/** 造项目 + 一条会话记录 + 注入 fake client 的 AgentManager，并完成 ensureStarted（handle 就绪） */
async function setup(input: { title: string; placeholder?: boolean }) {
	const tmpFile = join(
		tmpdir(),
		`wa-pi-am-ph-rollback-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
	);
	tmpFiles.push(tmpFile);
	const projectStore = new ProjectStore(tmpFile);
	const project = await projectStore.createProject({ name: "测试", cwd: "/tmp" });
	const session = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: input.title,
		...(input.placeholder ? { placeholder: true } : {}),
	});
	const fakes: FakeSessionClient[] = [];
	const am = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: () => {},
		mcpAdmin: makeFakeMcpAdmin(),
		createClientFn: fakeClientFactory(fakes),
	});
	managers.push(am);
	await am.ensureStarted(project.id, "dev", session.id);
	return { project, session, am, projectStore, fake: fakes[0] };
}

test("disposeSession 回滚：预热占位且从未写入消息文件 → 记录被物理移除", async () => {
	const { session, am, projectStore, fake } = await setup({ title: "", placeholder: true });
	expect(fake).toBeTruthy();
	await am.disposeSession(session.id);
	// 物理移除而非软删：记录不应出现在全量数据里，更不该进归档区
	const data = await projectStore.load();
	expect(data.sessions.find((x) => x.id === session.id)).toBeUndefined();
	expect((await projectStore.loadTrash()).total).toBe(0);
});

test("disposeSession 不误伤：无 placeholder 标记的会话（消息文件同样不存在）记录保留", async () => {
	// 「用户创建后还没来得及发消息」的正常会话：placeholder 已清，不得被当作占位垃圾清理
	const { session, am, projectStore } = await setup({ title: "用户创建后还没发消息" });
	await am.disposeSession(session.id);
	const data = await projectStore.load();
	expect(data.sessions.find((x) => x.id === session.id)).toBeDefined();
	expect(data.sessions.find((x) => x.id === session.id)!.deletedAt).toBeUndefined();
});
