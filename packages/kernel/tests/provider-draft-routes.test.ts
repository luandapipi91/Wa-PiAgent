// 草稿登录的 REST 契约：新建供应商时登录（draft）、保存时提交 draftId、关闭表单时丢弃。
import { test, expect } from "bun:test";
import { HttpRouter } from "../src/http-router";
import { registerProviderRoutes } from "../src/routes/providers";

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

test("POST login 带 draft:true → 转发 provider:login-start.draft", async () => {
	const { router, calls } = routerWith(() => ({
		body: { type: "provider:login-start", slug: "radius", loginId: "l-1" },
	}));
	await router.handle(
		new Request("http://x/api/providers/radius/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ draft: true }),
		}),
	);
	expect(calls[0]).toEqual({
		type: "provider:login-start",
		slug: "radius",
		draft: true,
	});
});

test("POST login 无 body → 不带 draft（卡片登录原有行为不变）", async () => {
	const { router, calls } = routerWith(() => ({
		body: { type: "provider:login-start", slug: "radius", loginId: "l-1" },
	}));
	await router.handle(
		new Request("http://x/api/providers/radius/login", { method: "POST" }),
	);
	expect(calls[0]).toEqual({ type: "provider:login-start", slug: "radius" });
});

test("POST /api/providers 带 draftId → 转发 provider:save.draftId", async () => {
	const { router, calls } = routerWith();
	const provider = { id: "p1", name: "Radius", slug: "radius" };
	await router.handle(
		new Request("http://x/api/providers", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider, draftId: "d-1" }),
		}),
	);
	expect(calls[0]).toEqual({ type: "provider:save", provider, draftId: "d-1" });
});

test("POST /api/providers 不带 draftId → provider:save 不带该字段", async () => {
	const { router, calls } = routerWith();
	const provider = { id: "p1", name: "X" };
	await router.handle(
		new Request("http://x/api/providers", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider }),
		}),
	);
	expect(calls[0]).toEqual({ type: "provider:save", provider });
});

test("POST /api/providers/draft/:id/discard → 转发 provider:discard-draft", async () => {
	const { router, calls } = routerWith();
	const res = await router.handle(
		new Request("http://x/api/providers/draft/d-1/discard", { method: "POST" }),
	);
	expect(calls[0]).toEqual({ type: "provider:discard-draft", draftId: "d-1" });
	expect(res!.status).toBe(200);
});
