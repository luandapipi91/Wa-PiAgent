// provider 域 REST 接口集成测试（第三层：真实 HTTP + 真实 WSServer）
//
// 覆盖 OAUTH 登录相关的「不触网」路径：
//   GET  /api/providers                 → 带 authStatuses
//   POST /api/providers/:slug/login/:id/answer（缺 promptId → 400）
//   POST /api/providers/:slug/login/:id/cancel（未知会话 → 幂等 200）
//   POST /api/providers/:slug/logout    （无凭证 → 幂等 200）
//   POST /api/providers/:slug/login     （未知 provider → 失败且不悬挂）
//
// 真实 OAuth 授权（浏览器/配对码）需要外部账号，由手工验证与 E2E 覆盖；
// 这里只钉住「路由 → callApi → handle」的响应码与响应体。
import { test, expect, afterAll } from "bun:test";
import { createServer } from "node:net";

const ORIG_ENV = {
	WA_PI_DIR: process.env.WA_PI_DIR,
	HTTP_PROXY: process.env.HTTP_PROXY,
	HTTPS_PROXY: process.env.HTTPS_PROXY,
	http_proxy: process.env.http_proxy,
	https_proxy: process.env.https_proxy,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	PI_EXPERIMENTAL: process.env.PI_EXPERIMENTAL,
};

const { startKernel } = await import("../src/index");

function getFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.unref();
		s.on("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const addr = s.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			s.close(() => (port ? resolve(port) : reject(new Error("no port"))));
		});
	});
}

let kernel: Awaited<ReturnType<typeof startKernel>> | undefined;
let base = "";

// 只跑一次（bun:test 的 beforeAll 对单个文件即足够）
const ready = (async () => {
	const port = await getFreePort();
	kernel = await startKernel({ port });
	base = `http://127.0.0.1:${kernel.port}`;
})();

test("POST /api/providers/draft/:id/discard → 200（幂等，未知草稿也安全）", async () => {
	await ready;
	for (let i = 0; i < 2; i++) {
		const res = await fetch(`${base}/api/providers/draft/nope/discard`, {
			method: "POST",
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.ok).toBe(true);
	}
});

afterAll(async () => {
	await ready.catch(() => {});
	await kernel?.stop?.();
	for (const [k, v] of Object.entries(ORIG_ENV)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

test("GET /api/providers 带 authStatuses 字段", async () => {
	await ready;
	const res = await fetch(`${base}/api/providers`);
	expect(res.status).toBe(200);
	const body = (await res.json()) as any;
	expect(Array.isArray(body.providers)).toBe(true);
	// 字段存在（可以是空对象）——前端据此渲染登录态
	expect(body.authStatuses).toBeDefined();
	expect(typeof body.authStatuses).toBe("object");
});

test("POST answer 缺 promptId → 400 且带 failure.code", async () => {
	await ready;
	const res = await fetch(`${base}/api/providers/radius/login/whatever/answer`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ value: "browser" }),
	});
	expect(res.status).toBe(400);
	const body = (await res.json()) as any;
	expect(body.failure?.code).toBe("common.missingParam");
});

test("POST cancel 未知会话 → 200（幂等）", async () => {
	await ready;
	for (let i = 0; i < 2; i++) {
		const res = await fetch(`${base}/api/providers/radius/login/nope/cancel`, {
			method: "POST",
		});
		expect(res.status).toBe(200);
	}
});

test("POST logout 无凭证的 provider → 200（幂等）", async () => {
	await ready;
	const res = await fetch(`${base}/api/providers/no-such-provider/logout`, {
		method: "POST",
	});
	expect(res.status).toBe(200);
	const body = (await res.json()) as any;
	expect(body.authStatuses).toBeDefined();
});

test("POST login 未知 provider → 失败但不悬挂（返回 error 报文）", async () => {
	await ready;
	const res = await fetch(`${base}/api/providers/definitely-not-a-provider/login`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({}),
	});
	// 受理成功（登录在后台跑，错误经 SSE 推）；这里只要求接口本身不抛
	expect([200, 202]).toContain(res.status);
	const body = (await res.json()) as any;
	expect(typeof body.loginId === "string" || body.error !== undefined).toBe(true);
});
