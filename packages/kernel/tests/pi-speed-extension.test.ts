// pi-speed 扩展接线集成测试：用假的 ExtensionAPI/ctx 驱动真实事件序列，
// 断言状态栏文案（思考也计入、TTFT 用秒、会话结束清空）。
import { test, expect } from "bun:test";
import piSpeedExtension from "../src/pi-speed.extension";

function fakeApi() {
	const handlers = new Map<string, (event: any, ctx: any) => void>();
	return {
		api: {
			on: (event: string, fn: (event: any, ctx: any) => void) => {
				handlers.set(event, fn);
				return () => {};
			},
			registerTool: () => {},
			registerCommand: () => {},
		},
		fire: (event: string, payload: any, ctx: any) =>
			handlers.get(event)?.(payload, ctx),
	};
}

function fakeCtx(sessionId: string) {
	const statuses: Array<string | undefined> = [];
	return {
		ctx: {
			sessionId,
			model: { provider: "open-design" },
			ui: {
				setStatus: (_key: string, text: string | undefined) => {
					statuses.push(text);
				},
				notify: () => {},
			},
		},
		statuses,
	};
}

test("接线：思考也计入速度，TTFT 用秒", () => {
	let now = 1_000_000;
	const origNow = Date.now;
	Date.now = () => now;
	try {
		const { api, fire } = fakeApi();
		const { ctx, statuses } = fakeCtx("s-int");
		piSpeedExtension(api as never);

		fire("message_start", { message: { role: "user" } }, ctx);
		now += 500;
		fire("message_start", { message: { role: "assistant" } }, ctx);
		// 思考 10s（不计入速度）
		fire("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "思考" } }, ctx);
		now += 10_000;
		// 正文 2 字
		fire("message_update", { assistantMessageEvent: { type: "text_delta", delta: "你好" } }, ctx);

		const streamed = statuses.filter(Boolean).pop()!;
		expect(streamed).toContain("~");
		expect(streamed).toContain("TTFT 0.5s");
		expect(streamed).toContain("tok/s");

		now += 100;
		fire("message_end", { message: { role: "assistant" } }, ctx);
		const ended = statuses.filter(Boolean).pop()!;
		// 思考 2 字 + 正文 2 字共 4 token，跨 10s → 约 0.4（四舍五入 0），不再出现几千
		expect(ended).toContain("~0 tok/s");
		expect(ended).toContain("TTFT 0.5s");
	} finally {
		Date.now = origNow;
	}
});

test("接线：会话结束清空状态条", () => {
	const { api, fire } = fakeApi();
	const { ctx, statuses } = fakeCtx("s-int2");
	piSpeedExtension(api as never);
	fire("message_start", { message: { role: "user" } }, ctx);
	fire("message_start", { message: { role: "assistant" } }, ctx);
	fire("message_update", { assistantMessageEvent: { type: "text_delta", delta: "你好" } }, ctx);
	expect(statuses.filter(Boolean).length).toBeGreaterThan(0);

	fire("session_shutdown", {}, ctx);
	expect(statuses[statuses.length - 1]).toBeUndefined();
});
