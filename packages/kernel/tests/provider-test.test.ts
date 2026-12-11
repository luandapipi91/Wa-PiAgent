import { test, expect, mock, afterEach } from "bun:test";
import { testProviderConnection, setTestTimeoutMs } from "../src/provider-test";
import type { ProviderModel } from "@wa-pi/shared";

// mock 全局 fetch
const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

function mockFetch(status: number, body: unknown = {}) {
	globalThis.fetch = mock(
		async () =>
			new Response(JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json" },
			}),
	) as any;
}

const models: ProviderModel[] = [
	{ id: "test-model", contextWindow: 128000, maxTokens: 4096 },
];

test("openai-completions GET /models 2xx 成功", async () => {
	mockFetch(200, { data: [] });
	const result = await testProviderConnection({
		baseUrl: "https://api.deepseek.com/v1",
		apiKey: "sk-test",
		api: "openai-completions",
		models,
	});
	expect(result.ok).toBe(true);
});

test("openai-completions 请求带 Authorization Bearer", async () => {
	const fetchMock = mock(
		async (_input: string, _init?: any) => new Response("{}", { status: 200 }),
	);
	globalThis.fetch = fetchMock as any;
	await testProviderConnection({
		baseUrl: "https://api.deepseek.com/v1",
		apiKey: "sk-test",
		api: "openai-completions",
		models,
	});
	expect(fetchMock).toHaveBeenCalledTimes(1);
	const [url, init] = fetchMock.mock.calls[0];
	expect(String(url)).toBe("https://api.deepseek.com/v1/models");
	expect(init.headers["Authorization"]).toBe("Bearer sk-test");
});

test("openai-completions 非 2xx 失败带状态码", async () => {
	mockFetch(401, { error: "invalid api key" });
	const result = await testProviderConnection({
		baseUrl: "https://api.deepseek.com/v1",
		apiKey: "sk-test",
		api: "openai-completions",
		models,
	});
	expect(result.ok).toBe(false);
	expect(result.error).toContain("401");
	// 结构化失败载荷：code + params 供前端按字典渲染，detail 带上游响应原文
	expect(result.failure).toEqual({
		code: "provider.httpStatus",
		params: { status: 401 },
		detail: expect.stringContaining("invalid api key"),
	});
});

test("anthropic-messages POST /v1/messages 2xx 成功", async () => {
	mockFetch(200, { id: "msg_1", content: [] });
	const result = await testProviderConnection({
		baseUrl: "https://api.anthropic.com",
		apiKey: "sk-ant-test",
		api: "anthropic-messages",
		models,
	});
	expect(result.ok).toBe(true);
});

test("anthropic-messages 带 x-api-key + anthropic-version header", async () => {
	const fetchMock = mock(
		async (_input: string, _init?: any) => new Response("{}", { status: 200 }),
	);
	globalThis.fetch = fetchMock as any;
	await testProviderConnection({
		baseUrl: "https://api.anthropic.com",
		apiKey: "sk-ant-test",
		api: "anthropic-messages",
		models,
	});
	const [url, init] = fetchMock.mock.calls[0];
	// URL 必须是 /v1/messages（与 Anthropic SDK 一致），而非 /messages
	expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
	expect(init.headers["x-api-key"]).toBe("sk-ant-test");
	expect(init.headers["anthropic-version"]).toBe("2023-06-01");
});

test("anthropic-messages Kimi Code baseUrl 不带 /v1 也能拼出正确路径", async () => {
	// 回归测试：anthropic-messages 供应商 baseUrl 不带 /v1 时，探测路径仍拼出 /v1/messages。
	// （历史背景：kimi-coding 旧端点为 https://api.kimi.com/coding 不带 /v1；pi 1.3.0 起
	//  内置 kimi-coding 已切 openai-completions，本用例退化为通用 anthropic 探测行为锁定。）
	const fetchMock = mock(async () => new Response("{}", { status: 200 }));
	globalThis.fetch = fetchMock as any;
	await testProviderConnection({
		baseUrl: "https://api.kimi.com/coding",
		apiKey: "sk-kimi-test",
		api: "anthropic-messages",
		models,
	});
	const [url] = fetchMock.mock.calls[0] as any;
	expect(String(url)).toBe("https://api.kimi.com/coding/v1/messages");
	expect(String(url)).not.toBe("https://api.kimi.com/coding/messages");
});

// ── OpenCode Go/Zen 会话路由头：缺 x-opencode-session 时上游回 400 MissingSessionID，
// 而 pi 本体对 opencode 域名会自动补该头（provider-attribution），故真实对话可用、
// 连通测试却假报 400。判定与 pi 一致：provider slug 或 baseUrl 主机名命中 opencode.ai。

test("anthropic-messages + opencode 域名自动带 x-opencode-session", async () => {
	const fetchMock = mock(async () => new Response("{}", { status: 200 }));
	globalThis.fetch = fetchMock as any;
	await testProviderConnection({
		baseUrl: "https://opencode.ai/zen/go",
		apiKey: "sk-opencode-test",
		api: "anthropic-messages",
		models,
		slug: "opencode-go",
	});
	const [, init] = fetchMock.mock.calls[0] as any;
	expect(String(init.headers["x-opencode-session"] ?? "")).not.toBe("");
	expect(init.headers["x-opencode-client"]).toBe("pi");
});

test("anthropic-messages + 仅 slug 命中 opencode（自建代理域名）也带会话头", async () => {
	const fetchMock = mock(async () => new Response("{}", { status: 200 }));
	globalThis.fetch = fetchMock as any;
	await testProviderConnection({
		baseUrl: "https://my-proxy.example.com/zen/go",
		apiKey: "sk-opencode-test",
		api: "anthropic-messages",
		models,
		slug: "opencode-go",
	});
	const [, init] = fetchMock.mock.calls[0] as any;
	expect(String(init.headers["x-opencode-session"] ?? "")).not.toBe("");
	// pi 1.4.0 起归属头固定带客户端标识（x-opencode-client: pi），与真实请求对齐
	expect(init.headers["x-opencode-client"]).toBe("pi");
});

test("anthropic-messages + 其他供应商不带 opencode 会话头", async () => {
	const fetchMock = mock(async () => new Response("{}", { status: 200 }));
	globalThis.fetch = fetchMock as any;
	await testProviderConnection({
		baseUrl: "https://api.anthropic.com",
		apiKey: "sk-ant-test",
		api: "anthropic-messages",
		models,
		slug: "anthropic",
	});
	const [, init] = fetchMock.mock.calls[0] as any;
	expect(init.headers["x-opencode-session"]).toBeUndefined();
	expect(init.headers["x-opencode-client"]).toBeUndefined();
});

test("网络错误（fetch reject）返回失败", async () => {
	globalThis.fetch = mock(async () => {
		throw new Error("ECONNREFUSED");
	}) as any;
	const result = await testProviderConnection({
		baseUrl: "https://unreachable.example.com/v1",
		apiKey: "sk-test",
		api: "openai-completions",
		models,
	});
	expect(result.ok).toBe(false);
	// error 兜底串改英文（技术兜底，用户可读文案由前端按 failure.code 查字典渲染）
	expect(result.error).toBe("network error");
	expect(result.failure).toEqual({ code: "provider.testNetwork" });
	// 结构化通道不透传原始错误码
	expect(JSON.stringify(result.failure)).not.toContain("ECONNREFUSED");
});

test("baseUrl 结尾无 / 自动补全路径", async () => {
	const fetchMock = mock(async () => new Response("{}", { status: 200 }));
	globalThis.fetch = fetchMock as any;
	await testProviderConnection({
		baseUrl: "https://api.deepseek.com/v1/", // 带尾 /
		apiKey: "sk-test",
		api: "openai-completions",
		models,
	});
	const [url] = fetchMock.mock.calls[0] as any;
	// 不应出现双斜杠
	expect(String(url)).not.toContain("//models");
});

// ── 代理诊断后缀：只服务网络层失败，不再污染上游已应答的错误 ──

const ORIGINAL_HTTPS_PROXY = process.env.HTTPS_PROXY;
const ORIGINAL_HTTP_PROXY = process.env.HTTP_PROXY;

function withProxyEnv(fn: () => Promise<void>) {
	process.env.HTTPS_PROXY = "http://127.0.0.1:61614";
	return async () => {
		try {
			await fn();
		} finally {
			if (ORIGINAL_HTTPS_PROXY === undefined) delete process.env.HTTPS_PROXY;
			else process.env.HTTPS_PROXY = ORIGINAL_HTTPS_PROXY;
			if (ORIGINAL_HTTP_PROXY === undefined) delete process.env.HTTP_PROXY;
			else process.env.HTTP_PROXY = ORIGINAL_HTTP_PROXY;
		}
	};
}

test(
	"上游已应答的 HTTP 错误（如 401 错误 key）不附带代理诊断",
	withProxyEnv(async () => {
		mockFetch(401, { error: "invalid api key" });
		const result = await testProviderConnection({
			baseUrl: "https://api.z.ai/api/paas/v4",
			apiKey: "wrong-key",
			api: "openai-completions",
			models,
		});
		expect(result.ok).toBe(false);
		expect(result.error).toContain("401");
		expect(result.failure).toEqual({
			code: "provider.httpStatus",
			params: { status: 401 },
			detail: expect.stringContaining("invalid api key"),
		});
		expect(result.error).not.toContain("代理");
		expect(result.error).not.toContain("127.0.0.1");
	}),
);

test(
	"网络层异常返回结构化 failure + 英文兜底串，不透传技术细节与代理信息",
	withProxyEnv(async () => {
		globalThis.fetch = mock(async () => {
			throw new Error("ECONNREFUSED");
		}) as any;
		const result = await testProviderConnection({
			baseUrl: "https://unreachable.example.com/v1",
			apiKey: "sk-test",
			api: "openai-completions",
			models,
		});
		expect(result.ok).toBe(false);
		expect(result.error).toBe("network error");
		expect(result.failure).toEqual({ code: "provider.testNetwork" });
		// 代理与技术细节对用户隐藏
		expect(result.error).not.toContain("代理");
		expect(result.error).not.toContain("127.0.0.1");
		expect(result.error).not.toContain("ECONNREFUSED");
	}),
);

test("超时显示用户可读文案，不附带代理信息", async () => {
	process.env.HTTPS_PROXY = "http://127.0.0.1:61614";
	setTestTimeoutMs(30);
	try {
		// 真实超时路径：fetch 永不 resolve，直到 controller.abort() 触发 signal 才 reject
		globalThis.fetch = mock(
			(_input: any, init?: any) =>
				new Promise((_res, rej) => {
					init?.signal?.addEventListener("abort", () =>
						rej(new DOMException("aborted", "AbortError")),
					);
				}),
		) as any;
		const result = await testProviderConnection({
			baseUrl: "https://slow.example.com/v1",
			apiKey: "sk-test",
			api: "openai-completions",
			models,
		});
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/^timeout after \d+s$/);
		expect(result.failure).toEqual({ code: "provider.testTimeout" });
		expect(result.error).not.toContain("代理");
	} finally {
		delete process.env.HTTPS_PROXY;
		setTestTimeoutMs(10_000);
	}
});

// ===== pi-messages（Radius 等 Pi 网关）=====

test("pi-messages POST /messages 2xx 成功", async () => {
	mockFetch(200, {});
	const result = await testProviderConnection({
		baseUrl: "https://radius.pi.dev/v1",
		apiKey: "pidk-test",
		api: "pi-messages",
		models,
	});
	expect(result.ok).toBe(true);
});

test("pi-messages 请求打 {baseUrl}/messages，Bearer 鉴权，body 带 timestamp", async () => {
	const fetchMock = mock(
		async (_input: string, _init?: any) => new Response("{}", { status: 200 }),
	);
	globalThis.fetch = fetchMock as any;
	await testProviderConnection({
		baseUrl: "https://radius.pi.dev/v1",
		apiKey: "pidk-test",
		api: "pi-messages",
		models,
	});
	const [url, init] = fetchMock.mock.calls[0];
	expect(String(url)).toBe("https://radius.pi.dev/v1/messages");
	expect(init.method).toBe("POST");
	expect(init.headers["authorization"]).toBe("Bearer pidk-test");
	// 不能带 Anthropic 的 header
	expect(init.headers["x-api-key"]).toBeUndefined();
	const body = JSON.parse(init.body);
	expect(body.model).toBe("test-model");
	expect(typeof body.context.messages[0].timestamp).toBe("number");
	expect(body.options.maxTokens).toBeGreaterThan(0);
});

test("pi-messages 402 余额不足时返回失败并透出原始信息", async () => {
	mockFetch(402, {
		error: { message: "insufficient_balance", code: "insufficient_balance" },
	});
	const result = await testProviderConnection({
		baseUrl: "https://radius.pi.dev/v1",
		apiKey: "pidk-test",
		api: "pi-messages",
		models,
	});
	expect(result.ok).toBe(false);
	expect(result.error).toContain("402");
});
