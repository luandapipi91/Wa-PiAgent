// pending-messages.test.ts — pending WAL（消息持久化排队）单元测试
//
// 背景（2026-10-08 P0 事故）：pi 子进程空闲回收 → 重生交接窗口内，用户消息投递
// 既不成功也无失败回执，静默丢失。pending-messages 提供 kernel 侧兜底：
// 消息投递前先落盘 <WA_PI_DIR>/pending/<sessionId>.jsonl，确认消费（RPC resolve）
// 后才删除；投递失败保留并计失败次数；进程重启后可重读重投。
//
// pending-messages 的 API 是无内存状态的模块函数（每次调用直接读写磁盘），
// 「重建 store 实例（模拟进程重启）」= 重新调用读函数：若实现把消息只留在内存
// 或未写盘，重启后的读操作就读不出来。
import { afterEach, beforeEach, expect, test } from "bun:test";
import { open, rm } from "node:fs/promises";
import {
	ack,
	enqueue,
	listAll,
	markFailed,
	pendingFile,
} from "../src/pending-messages";

let sessionId: string;
beforeEach(() => {
	sessionId = `s-pm-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
});
afterEach(async () => {
	// 清理该会话的 pending 文件（隔离 WA_PI_DIR 内，不碰生产数据）
	await rm(pendingFile(sessionId), { force: true });
});

test("写入后未确认 → 重建 store 实例（模拟进程重启）后仍能读出该消息", async () => {
	await enqueue(sessionId, { text: "交接窗口消息" });
	// 模拟进程重启：pending-messages 无内存状态，重启后重建的 store 等价于
	// 「重新调用读函数」——它必须从磁盘读出此前写入的条目
	const entries = await listAll(sessionId);
	expect(entries).toHaveLength(1);
	expect(entries[0].text).toBe("交接窗口消息");
	expect(entries[0].sessionId).toBe(sessionId);
	expect(entries[0].id).toBeTruthy();
	expect(typeof entries[0].createdAt).toBe("number");
	expect(entries[0].failures).toBe(0);
});

test("确认消息 id 后条目被删除", async () => {
	const first = await enqueue(sessionId, { text: "第一条" });
	await enqueue(sessionId, { text: "第二条" });
	await ack(sessionId, first.id);
	const rest = await listAll(sessionId);
	expect(rest.map((e) => e.text)).toEqual(["第二条"]);
});

test("投递抛错 → 条目保留且失败次数 +1", async () => {
	const entry = await enqueue(sessionId, { text: "投递会失败的消息" });
	// agent-manager 在投递（client.prompt/steer）reject 的 catch 里调用 markFailed
	await markFailed(sessionId, entry.id);
	const [after] = await listAll(sessionId);
	expect(after.text).toBe("投递会失败的消息"); // 条目保留
	expect(after.failures).toBe(1);
});

test("并发：ack 与新消息 enqueue 交错时，已确认条目不得复活", async () => {
	// 2026-12-01 事故：会话（pi 子进程）崩溃后重进，已完成的对话被重新发出去跑一遍。
	// 根因：ack 与 enqueue 各自「读全量 → 改 → 整体写回」，模块无串行化。两者并发时
	// 都读到含 A 的旧快照，ack 写回不含 A 的列表、enqueue 随后写回含 A 的列表 →
	// A（早已投递完成）复活在 WAL 里。残留条目在下次进程重建时被 _createSession
	// 末尾的 drain 当新消息重投，模型于是把同一轮再跑一遍。
	for (let i = 0; i < 50; i++) {
		const sid = `s-race-ack-${i}-${Date.now()}`;
		try {
			const done = await enqueue(sid, { text: "早已完成的消息" });
			await Promise.all([ack(sid, done.id), enqueue(sid, { text: "新消息" })]);
			const left = await listAll(sid);
			expect(left.map((e) => e.text)).toEqual(["新消息"]);
		} finally {
			await rm(pendingFile(sid), { force: true });
		}
	}
});

test("并发：markFailed 与新消息 enqueue 交错时不丢新消息", async () => {
	for (let i = 0; i < 50; i++) {
		const sid = `s-race-fail-${i}-${Date.now()}`;
		try {
			const failing = await enqueue(sid, { text: "投递失败的消息" });
			await Promise.all([
				markFailed(sid, failing.id),
				enqueue(sid, { text: "新消息" }),
			]);
			const left = await listAll(sid);
			const failed = left.find((e) => e.id === failing.id);
			expect(failed?.failures).toBe(1);
			expect(left.some((e) => e.text === "新消息")).toBe(true);
		} finally {
			await rm(pendingFile(sid), { force: true });
		}
	}
});

test("Windows 瞬时文件锁（EPERM）：rename 目标被短暂占用时重试后写入成功", async () => {
	// 实测：bun fs.open('r') 占住目标文件 → rename 报 EPERM errno -4048，与生产
	// steerMessage 偶发「followUp drain 失败: EPERM」（Windows 杀毒/索引/前次句柄
	// 短暂锁住 WAL）同一根因。writeAll 的 rename 必须吸收这种瞬时锁。
	const file = pendingFile(sessionId);
	await enqueue(sessionId, { text: "初始条目" }); // 确保目标文件存在
	const handle = await open(file, "r"); // 占住目标句柄
	try {
		// 锁保持 30ms（< 重试总窗口 ~310ms）后释放：写入应在重试窗口内成功
		const writing = enqueue(sessionId, { text: "锁窗口消息" });
		await new Promise((r) => setTimeout(r, 30));
		await handle.close();
		await writing; // 未加重试时此处抛 EPERM
		const entries = await listAll(sessionId);
		expect(entries.map((e) => e.text)).toEqual(["初始条目", "锁窗口消息"]);
	} finally {
		await handle.close().catch(() => {});
	}
});
