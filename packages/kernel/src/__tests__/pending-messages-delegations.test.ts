// pending-messages-delegations.test.ts — pending WAL 条目保留 @ 智能体直达委派批次
//
// @ 智能体直达委派（任务 4）：prompt 携带的 delegationId/delegations 必须随条目
// 落盘（handle 缺失的冷启动排队、busy 排队、投递失败重试都以 WAL 为账本），
// drain 重投时才能读回并传给 _sendPromptNow——否则委派卡片在交接窗口静默退化为
// 普通消息（委派批次丢失）。
//
// 本文件只验证 WAL 层：enqueue 写入 delegationId/delegations、listAll 原样读回；
// 无委派时不写键（普通消息条目形态不变，旧条目兼容）。
import { afterEach, beforeEach, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { enqueue, listAll, pendingFile } from "../pending-messages";
import type { DelegationSpec } from "@wa-pi/shared";

const DELEGATIONS: DelegationSpec[] = [
	{
		agent: "Explore",
		task: "t",
		model: null,
		thinking: null,
		attachRounds: 0,
		attachments: [],
	},
];

let sessionId: string;
beforeEach(() => {
	sessionId = `s-pm-del-test-${Date.now()}-${Math.random()
		.toString(36)
		.slice(2)}`;
});
afterEach(async () => {
	// 清理该会话的 pending 文件（隔离 WA_PI_DIR 内，不碰生产数据）
	await rm(pendingFile(sessionId), { force: true });
});

it("enqueue 条目保留 delegationId 与 delegations，listAll 读回一致", async () => {
	const e = await enqueue(sessionId, {
		text: "已委派：Explore",
		delegationId: "host_1",
		delegations: DELEGATIONS,
	});
	const all = await listAll(sessionId);
	expect(all).toHaveLength(1);
	expect(all[0].delegationId).toBe("host_1");
	expect(all[0].delegations?.[0].agent).toBe("Explore");
	expect(all[0].id).toBe(e.id);
});

it("无委派批次时不写 delegationId/delegations 键（普通消息条目形态不变）", async () => {
	await enqueue(sessionId, { text: "普通消息" });
	const all = await listAll(sessionId);
	expect(all).toHaveLength(1);
	expect(all[0].delegationId).toBeUndefined();
	expect(all[0].delegations).toBeUndefined();
});
