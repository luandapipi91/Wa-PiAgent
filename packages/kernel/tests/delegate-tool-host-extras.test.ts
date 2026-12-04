// delegate-tool-host-extras.test.ts — 宿主直传通道（@ 智能体卡片 → kernel）：
// execute 内部参数（DelegateExecuteArgs）新增的 model/promptText/images 逐项透传给 spawn：
// - 第 6 参 thinking、第 7 参 extra { model, images }；
// - spawn 收到的 task 文本用 promptText（父会话摘录 + 原文）；
// - 写入的 SubagentMeta.task 仍为原文（审计/弹窗展示用原文，摘录只进子代理 prompt）。
// 仅内部类型：LLM 用的 DelegateParamsSchema 不变（宿主直传，不经模型参数校验）。
import { test, expect, mock } from "bun:test";
import { makeDelegateTool } from "../src/delegate-tool";
import { readMeta } from "../src/subagent-instance-store";

const SID = "s-delegate-host-extras";

const askTo = [{ name: "Explore", description: "探索" }];

/** 从返回文本里取某个任务的 agentId（agentId 随机生成，逐块取避免多项串位） */
function agentIdAt(text: string, index: number): string {
	const m = new RegExp(
		`<index>${index}</index><agent_id>([^<]*)</agent_id>`,
	).exec(text);
	if (!m) throw new Error(`找不到 index=${index} 的 agent_id：${text}`);
	return m[1]!;
}

test("delegate: 卡片级 model/promptText/images 透传 spawn 第 6/7 参，meta.task 仍为原文", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc1", {
		tasks: [
			{
				agent: "Explore",
				task: "原文",
				thinking: "high",
				model: "card/m",
				promptText: "<父会话摘录 轮数=1>…</父会话摘录>\n\n原文",
				images: [{ type: "image", data: "…", mimeType: "image/png" }],
			},
		],
	});
	expect(res.isError).toBe(false);
	// 第 5 参转录路径（agentId 随机）、第 6 参 thinking、第 7 参 extra；
	// task 传 promptText（摘录 + 原文），不是原文本身
	expect(spawn).toHaveBeenCalledWith(
		"Explore",
		"<父会话摘录 轮数=1>…</父会话摘录>\n\n原文",
		"tc1",
		0,
		expect.any(String),
		"high",
		{ model: "card/m", images: [{ type: "image", data: "…", mimeType: "image/png" }] },
	);
	// meta.task 仍是原文（摘录不进 meta）
	const agentId = agentIdAt(res.content[0].text, 0);
	const meta = await readMeta(SID, agentId);
	expect(meta?.task).toBe("原文");
});

test("delegate resume: promptText/extra 同样透传（第 2 参 task 文本 + 第 6/7 参），meta.task 仍为原文", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	// 先新建实例（无 extras：旧 5 参形状），拿 agentId 供 resume
	const first = await tool.execute("tc-r0", {
		tasks: [{ agent: "Explore", task: "首派原文" }],
	});
	expect(first.isError).toBe(false);
	const agentId = agentIdAt(first.content[0].text, 0);
	// resume 同一实例：带 promptText + thinking/model/images（与新建路径对称）
	const res = await tool.execute("tc-r1", {
		tasks: [
			{
				agent: "Explore",
				resume: agentId,
				task: "续聊原文",
				thinking: "high",
				model: "card/m",
				promptText: "<父会话摘录 轮数=2>…</父会话摘录>\n\n续聊原文",
				images: [{ type: "image", data: "…", mimeType: "image/png" }],
			},
		],
	});
	expect(res.isError).toBe(false);
	// resume 的 spawn 调用（第 2 次）：第 2 参为 promptText、第 6 参 thinking、第 7 参 extra
	expect(spawn).toHaveBeenNthCalledWith(
		2,
		"Explore",
		"<父会话摘录 轮数=2>…</父会话摘录>\n\n续聊原文",
		"tc-r1",
		0,
		expect.any(String),
		"high",
		{ model: "card/m", images: [{ type: "image", data: "…", mimeType: "image/png" }] },
	);
	// resume 覆写后的 meta.task 仍为本次原文（摘录不进 meta）
	const meta = await readMeta(SID, agentId);
	expect(meta?.task).toBe("续聊原文");
	expect(meta?.resumeCount).toBe(1);
});
