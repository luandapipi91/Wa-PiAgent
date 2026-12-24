import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPiCurationModelRunner } from "../src/memory/curation/model-adapter";

describe("createPiCurationModelRunner", () => {
	test("opencode-go 模型请求自动携带 x-opencode-session 路由头", async () => {
		const dir = mkdtempSync(join(tmpdir(), "wapi-curation-adapter-"));
		const authFile = join(dir, "auth.json");
		writeFileSync(authFile, JSON.stringify({ "opencode-go": { type: "api_key", key: "test-key" } }));
		const originalFetch = globalThis.fetch;
		let capturedHeaders: Record<string, string> = {};
		let capturedUrl = "";
		globalThis.fetch = (async (input: any, init: any) => {
			capturedUrl = String(typeof input === "string" ? input : input?.url ?? input);
			const h = new Headers(init?.headers ?? undefined);
			h.forEach((v, k) => { capturedHeaders[k.toLowerCase()] = v; });
			const sse = [
				`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "{\"ok\":true}" }, finish_reason: null }] })}`,
				"",
				`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
				"",
				"data: [DONE]",
				"",
			].join("\n");
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;
		try {
			const runner = createPiCurationModelRunner({ authFile, loadProviders: async () => [], timeoutMs: 15_000 });
			const r = await runner.run({ model: "opencode-go/deepseek-v4.1-flash", system: "只输出 JSON", user: "ping", maxOutputTokens: 64 });
			expect(r.text).toContain("ok");
			expect(capturedUrl).toContain("opencode.ai");
			expect(capturedHeaders["x-opencode-session"]).toBeTruthy();
		} finally {
			globalThis.fetch = originalFetch;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("摘要调用关闭思考：reasoning 模型请求体不带思考开启参数（不出 reasoning_effort/thinking 启用）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "wapi-curation-adapter-"));
		const authFile = join(dir, "auth.json");
		writeFileSync(authFile, JSON.stringify({ "opencode-go": { type: "api_key", key: "test-key" } }));
		const originalFetch = globalThis.fetch;
		let capturedBody: any = {};
		globalThis.fetch = (async (_input: any, init: any) => {
			try {
				capturedBody = JSON.parse(String(init?.body ?? "{}"));
			} catch {
				capturedBody = {};
			}
			const sse = [
				`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "摘要正文" }, finish_reason: null }] })}`,
				"",
				`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
				"",
				"data: [DONE]",
				"",
			].join("\n");
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;
		try {
			const runner = createPiCurationModelRunner({ authFile, loadProviders: async () => [], timeoutMs: 15_000 });
			await runner.run({ model: "opencode-go/deepseek-v4.1-flash", system: "摘要", user: "ping", maxOutputTokens: 64 });
			// 关闭思考：thinkingFormat=deepseek 的模型 off 映射为 null，钳档会把 off 抬成 low；
			// 适配器显式压成 thinking.type=disabled，且不带 reasoning_effort
			expect(capturedBody.thinking?.type).not.toBe("enabled");
			expect(capturedBody.reasoning_effort).toBeUndefined();
		} finally {
			globalThis.fetch = originalFetch;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
