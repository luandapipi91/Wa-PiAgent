import { test, expect } from "bun:test";
import { HttpRouter } from "../src/http-router";
import { registerProviderRoutes } from "../src/routes/providers";

/** 假 callApi：记录事件，按类型返回假响应 */
function fakeCallApi(impl: (event: any) => any = () => ({ body: { ok: true } })) {
	const calls: any[] = [];
	const fn = async (event: any) => {
		calls.push(event);
		const r = impl(event);
		return Response.json(r.body, { status: r.status ?? 200 });
	};
	return { fn, calls };
}

function routerWith(impl?: (event: any) => any) {
	const { fn, calls } = fakeCallApi(impl);
	const router = new HttpRouter();
	registerProviderRoutes(router, fn as any, {} as any);
	return { router, calls };
}

test("POST /api/providers/:name/login 翻译为 provider:login-start", async () => {
	const { router, calls } = routerWith(() => ({
		body: { type: "provider:login-start", slug: "radius", loginId: "login-1" },
	}));
	const res = await router.handle(
		new Request("http://x/api/providers/radius/login", { method: "POST" }),
	);
	expect(calls[0]).toEqual({ type: "provider:login-start", slug: "radius" });
	expect(res!.status).toBe(200);
	expect((await res!.json()).loginId).toBe("login-1");
});

test("POST answer 缺 promptId → 400 且不转发", async () => {
	const { router, calls } = routerWith();
	const res = await router.handle(
		new Request("http://x/api/providers/radius/login/login-1/answer", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ value: "device-code" }),
		}),
	);
	expect(res!.status).toBe(400);
	expect(calls.length).toBe(0);
});

test("POST answer 正常透传 loginId/promptId/value", async () => {
	const { router, calls } = routerWith();
	await router.handle(
		new Request("http://x/api/providers/radius/login/login-1/answer", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ promptId: "p-1", value: "device-code" }),
		}),
	);
	expect(calls[0]).toEqual({
		type: "provider:login-answer",
		slug: "radius",
		loginId: "login-1",
		promptId: "p-1",
		value: "device-code",
	});
});

test("POST cancel 翻译为 provider:cancel-login（幂等由 LoginManager 保证）", async () => {
	const { router, calls } = routerWith();
	await router.handle(
		new Request("http://x/api/providers/radius/login/login-1/cancel", { method: "POST" }),
	);
	await router.handle(
		new Request("http://x/api/providers/radius/login/login-1/cancel", { method: "POST" }),
	);
	expect(calls).toEqual([
		{ type: "provider:cancel-login", slug: "radius", loginId: "login-1" },
		{ type: "provider:cancel-login", slug: "radius", loginId: "login-1" },
	]);
});

test("POST logout 翻译为 provider:logout 并回传 authStatuses", async () => {
	const { router, calls } = routerWith(() => ({
		body: {
			type: "provider:logout",
			slug: "radius",
			authStatuses: { radius: { provider: "radius", kind: "none", configured: false } },
		},
	}));
	const res = await router.handle(
		new Request("http://x/api/providers/radius/logout", { method: "POST" }),
	);
	expect(calls[0]).toEqual({ type: "provider:logout", slug: "radius" });
	const body = await res!.json();
	expect(body.authStatuses.radius.kind).toBe("none");
});

test("GET /api/providers 原样透传 authStatuses", async () => {
	const { router } = routerWith(() => ({
		body: {
			type: "provider:list",
			providers: [],
			authStatuses: { radius: { provider: "radius", kind: "oauth", configured: true } },
		},
	}));
	const res = await router.handle(new Request("http://x/api/providers"));
	const body = await res!.json();
	expect(body.authStatuses.radius.kind).toBe("oauth");
});
