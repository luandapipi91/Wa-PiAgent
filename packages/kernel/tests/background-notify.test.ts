// background-notify.test.ts —— 后台任务结果通知纯逻辑测试（全 fake，无网络）。
//
// 覆盖：buildResultMessage 拼接（多条 \n\n 合一）/ 空数组返回 undefined；
// fetchPendingResults 请求形状（URL/method/header/body token+sessionId）与
// results 透传；超时（AbortSignal）与任何异常 → console.warn + 返回空数组
// （钩子里绝不能抛）。
import { describe, test, expect, spyOn, afterEach } from "bun:test";
import {
	BACKGROUND_RESULT_CUSTOM_TYPE,
	buildResultMessage,
	fetchPendingResults,
} from "../src/background-notify";

const warns: unknown[][] = [];
let warnSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
	warnSpy?.mockRestore();
	warnSpy = undefined;
	warns.length = 0;
});

/** 记录 console.warn 的 spy（断言静默路径不抛） */
function spyWarn() {
	warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
		warns.push(args);
	});
}

describe("BACKGROUND_RESULT_CUSTOM_TYPE", () => {
	test("值为 wa-pi-background-result", () => {
		expect(BACKGROUND_RESULT_CUSTOM_TYPE).toBe("wa-pi-background-result");
	});
});

describe("buildResultMessage", () => {
	test("多条文本用 \\n\\n 拼成一条定制消息（display:false）", () => {
		const msg = buildResultMessage(["结果A", "结果B"]);
		expect(msg).toEqual({
			customType: BACKGROUND_RESULT_CUSTOM_TYPE,
			content: "结果A\n\n结果B",
			display: false,
		});
	});

	test("单条文本原样作为 content", () => {
		const msg = buildResultMessage(["仅一条"]);
		expect(msg?.content).toBe("仅一条");
	});

	test("空数组返回 undefined（无结果时不注入消息）", () => {
		expect(buildResultMessage([])).toBeUndefined();
	});
});

describe("fetchPendingResults", () => {
	test("POST {bridgeUrl}/bridge/background-results，token+sessionId 在 body，返回 results", async () => {
		let captured: { url: string; init: RequestInit } | undefined;
		const fetchFn = (async (url: any, init: any) => {
			captured = { url: String(url), init };
			return new Response(JSON.stringify({ results: ["文本一", "文本二"] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;

		const out = await fetchPendingResults(
			{ bridgeUrl: "http://127.0.0.1:1234", token: "tok-1", fetchFn },
			"s1",
		);

		expect(out).toEqual(["文本一", "文本二"]);
		expect(captured?.url).toBe("http://127.0.0.1:1234/bridge/background-results");
		expect(captured?.init.method).toBe("POST");
		expect((captured?.init.headers as any)["content-type"]).toBe("application/json");
		expect(JSON.parse(String(captured?.init.body))).toEqual({
			token: "tok-1",
			sessionId: "s1",
		});
	});

	test("响应缺 results / 非 2xx → 返回空数组（不抛）", async () => {
		const badJson: typeof fetch = (async () =>
			new Response(JSON.stringify({ nope: 1 }), { status: 200 })) as any;
		expect(
			await fetchPendingResults(
				{ bridgeUrl: "http://x", token: "t", fetchFn: badJson },
				"s1",
			),
		).toEqual([]);

		const notFound: typeof fetch = (async () =>
			new Response("{}", { status: 404 })) as any;
		expect(
			await fetchPendingResults(
				{ bridgeUrl: "http://x", token: "t", fetchFn: notFound },
				"s1",
			),
		).toEqual([]);
	});

	test("请求挂起到超时（AbortSignal）→ console.warn 并返回空数组，绝不抛", async () => {
		spyWarn();
		// 永不 resolve 的 fetch，只响应 signal abort（真实 fetch 的超时路径）
		const hanging: typeof fetch = ((_url: any, init: any) =>
			new Promise((_resolve, reject) => {
				init.signal.addEventListener("abort", () =>
					reject(init.signal?.reason ?? new Error("timeout")),
				);
			})) as unknown as typeof fetch;

		const out = await fetchPendingResults(
			{ bridgeUrl: "http://x", token: "t", fetchFn: hanging, timeoutMs: 30 },
			"s1",
		);
		expect(out).toEqual([]);
		expect(warns.length).toBeGreaterThan(0);
	});

	test("fetch 抛异常 → console.warn 并返回空数组", async () => {
		spyWarn();
		const boom: typeof fetch = (async () => {
			throw new Error("连接失败");
		}) as any;
		const out = await fetchPendingResults(
			{ bridgeUrl: "http://x", token: "t", fetchFn: boom },
			"s1",
		);
		expect(out).toEqual([]);
		expect(warns.length).toBeGreaterThan(0);
	});
});
