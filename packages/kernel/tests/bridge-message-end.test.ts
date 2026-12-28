// bridge-message-end.test.ts —— wa-pi-bridge 扩展的 message_end 工具调用上限防护。
// 事故（2026-12-28）：模型一轮生成 5200 个空参 ask_user_question 并撞上输出 token 上限
// 被截断（stopReason=length）。pi 对截断消息的每个 toolCall 逐条发
// tool_execution_start/end + toolResult 消息事件 → 内核照单广播 → 前端整页崩溃。
// 扩展在 message_end 替换最终消息，把超限调用裁掉（pi 在持久化与 RPC 输出前生效，
// runLoop 也基于替换后的 content 决定执行哪些调用），从根上杜绝事件风暴。
import { test, expect, afterAll, describe } from "bun:test";
import { writeFileSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { generateBridgeExtension } from "../src/bridge-extension";

const tmpFiles: string[] = [];
afterAll(() => {
	for (const f of tmpFiles) rmSync(f, { force: true });
});

async function loadHandlers(): Promise<
	Record<string, ((...args: any[]) => any)[]>
> {
	const copy = (srcRel: string, targetRel: string) => {
		const target = join(import.meta.dir, targetRel);
		copyFileSync(join(import.meta.dir, srcRel), target);
		tmpFiles.push(target);
	};
	copy(join("..", "..", "shared", "src", "tool-schemas.ts"), "tool-schemas.ts");
	copy(join("..", "src", "file-snapshot.ts"), "file-snapshot.ts");
	copy(join("..", "src", "date-context.ts"), "date-context.ts");
	copy(join("..", "src", "background-notify.ts"), "background-notify.ts");
	const file = join(
		import.meta.dir,
		`.tmp-bridge-msgend-${Math.random().toString(36).slice(2)}.ts`,
	);
	writeFileSync(file, generateBridgeExtension(), "utf8");
	tmpFiles.push(file);
	const mod = await import(pathToFileURL(file).href);
	const handlers: Record<string, ((...args: any[]) => any)[]> = {};
	mod.default({
		registerTool: () => {},
		registerCommand: () => {},
		on: (event: string, handler: (...args: any[]) => any) => {
			(handlers[event] ??= []).push(handler);
		},
		getAllTools: () => [],
		getToolDefinition: () => undefined,
		sendMessage: async () => {},
	});
	return handlers;
}

const toolCall = (i: number) => ({
	type: "toolCall",
	id: `tc-${i}`,
	name: "ask_user_question",
	arguments: {},
});

describe("message_end 工具调用数量上限", () => {
	test("stopReason=length 的 5200 个空参调用：全部裁掉 + 追加截断说明，原消息不被修改", async () => {
		const handlers = await loadHandlers();
		const endHandlers = handlers["message_end"] ?? [];
		expect(endHandlers.length).toBe(1);
		const content = [
			{ type: "text", text: "我先看看" },
			...Array.from({ length: 5200 }, (_, i) => toolCall(i)),
		];
		const message: any = {
			role: "assistant",
			content,
			stopReason: "length",
			timestamp: 1,
		};
		const replacement = await endHandlers[0]({ type: "message_end", message });
		expect(replacement).toBeTruthy();
		const out = replacement.message;
		expect(out.role).toBe("assistant");
		expect(out.stopReason).toBe("length");
		expect(out.content.some((b: any) => b.type === "toolCall")).toBe(false);
		expect(out.content[0]).toEqual({ type: "text", text: "我先看看" });
		expect(out.content.at(-1).type).toBe("text");
		expect(out.content.at(-1).text).toContain("5200");
		expect(out.content.at(-1).text).toContain("token 上限");
		// 返回新消息、不原地改传进来的 content（pi 负责用返回值原地替换最终消息）
		expect(content.filter((b: any) => b.type === "toolCall")).toHaveLength(5200);
	});

	test("正常完成但超限（tool_use）：超过 256 才收敛，保留前 256 个调用，其余拒绝并说明数量", async () => {
		const handlers = await loadHandlers();
		const message: any = {
			role: "assistant",
			content: Array.from({ length: 300 }, (_, i) => toolCall(i)),
			stopReason: "tool_use",
			timestamp: 1,
		};
		const out = (
			await handlers["message_end"][0]({ type: "message_end", message })
		).message;
		const calls = out.content.filter((b: any) => b.type === "toolCall");
		expect(calls).toHaveLength(256);
		expect(calls[0].id).toBe("tc-0");
		expect(calls[255].id).toBe("tc-255");
		const notice = out.content.at(-1);
		expect(notice.type).toBe("text");
		expect(notice.text).toContain("300");
		expect(notice.text).toContain("44");
	});

	test("正常并行（40 个调用，length 或 tool_use）不被当成异常：不替换，保持 pi 原行为", async () => {
		const handlers = await loadHandlers();
		for (const stopReason of ["length", "tool_use"] as const) {
			const message: any = {
				role: "assistant",
				content: Array.from({ length: 40 }, (_, i) => toolCall(i)),
				stopReason,
				timestamp: 1,
			};
			const ret = await handlers["message_end"][0]({
				type: "message_end",
				message,
			});
			expect(ret).toBeUndefined();
		}
	});

	test("边界：恰好 256 个调用不替换", async () => {
		const handlers = await loadHandlers();
		const message: any = {
			role: "assistant",
			content: Array.from({ length: 256 }, (_, i) => toolCall(i)),
			stopReason: "length",
			timestamp: 1,
		};
		const ret = await handlers["message_end"][0]({
			type: "message_end",
			message,
		});
		expect(ret).toBeUndefined();
	});

	test("非 assistant / 无 content 消息直接忽略", async () => {
		const handlers = await loadHandlers();
		const h = handlers["message_end"][0];
		expect(
			await h({
				type: "message_end",
				message: { role: "user", content: [{ type: "text", text: "hi" }] },
			}),
		).toBeUndefined();
		expect(
			await h({ type: "message_end", message: { role: "assistant" } }),
		).toBeUndefined();
	});
});
