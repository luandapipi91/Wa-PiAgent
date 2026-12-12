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
