// model:presets 的真实处理器契约（路由 → ws-server.handle）：预设只收 API Key 能用的供应商。
import { test, expect } from "bun:test";
import { WSServer } from "../src/ws-server";

function makeStubServer(): WSServer {
	return new WSServer({
		configStore: {},
		projectStore: {},
		providerStore: {},
		skillManager: {},
		extensionManager: {},
		memoryStore: {},
		agentManager: {},
	} as any);
}

test("model:presets：不含仅支持账号登录的两家；API Key 可用的常见家仍在；按 key 排序；每家至少一个模型", async () => {
	const ws = makeStubServer();
	const res = await ws.callApi({ type: "model:presets" });
	expect(res.status).toBe(200);
	const body = (await res.json()) as { presets: Array<{ key: string; models: unknown[] }> };
	const keys = body.presets.map((p) => p.key);
	expect(keys).not.toContain("google-ai-ultra");
	expect(keys).not.toContain("openai-codex");
	for (const k of ["anthropic", "github-copilot", "openai", "deepseek"]) expect(keys).toContain(k);
	expect([...keys].sort((a, b) => a.localeCompare(b))).toEqual(keys);
	for (const p of body.presets) expect(p.models.length).toBeGreaterThan(0);
});

test("model:presets：混用协议的供应商预设优先采用 openai-completions 分节的 api 与 baseUrl", async () => {
	const ws = makeStubServer();
	const res = await ws.callApi({ type: "model:presets" });
	const body = (await res.json()) as {
		presets: Array<{
			key: string;
			api: string;
			baseUrl: string;
			baseUrls?: Record<string, string>;
		}>;
	};
	const byKey = new Map(body.presets.map((p) => [p.key, p]));
	// 目录按 api 分节排列（anthropic-messages 在最前），预设不能因此填成 Anthropic 地址
	expect(byKey.get("opencode-go")?.api).toBe("openai-completions");
	expect(byKey.get("opencode-go")?.baseUrl).toBe(
		"https://opencode.ai/inference/go/openai/v1",
	);
	expect(byKey.get("opencode")?.api).toBe("openai-completions");
	expect(byKey.get("opencode")?.baseUrl).toBe(
		"https://opencode.ai/inference/openai/v1",
	);
	// 前端切 API 格式时要按协议族跟着换 URL：预设带全各分节的 baseUrl
	expect(byKey.get("opencode-go")?.baseUrls?.["openai-completions"]).toBe(
		"https://opencode.ai/inference/go/openai/v1",
	);
	expect(byKey.get("opencode-go")?.baseUrls?.["anthropic-messages"]).toBe(
		"https://opencode.ai/inference/go/anthropic",
	);
	expect(byKey.get("opencode")?.baseUrls?.["anthropic-messages"]).toBe(
		"https://opencode.ai/inference/anthropic",
	);
});

test("model:presets：支持 OAuth 的供应商带 supportsOAuth 标记（供新建表单显示登录入口）", async () => {
	const ws = makeStubServer();
	const res = await ws.callApi({ type: "model:presets" });
	const body = (await res.json()) as {
		presets: Array<{ key: string; supportsOAuth?: boolean }>;
	};
	const byKey = new Map(body.presets.map((p) => [p.key, p]));
	// radius / anthropic 有 oauth 流程
	expect(byKey.get("radius")?.supportsOAuth).toBe(true);
	expect(byKey.get("anthropic")?.supportsOAuth).toBe(true);
	// deepseek 只有 API Key
	expect(byKey.get("deepseek")?.supportsOAuth).toBe(false);
});
