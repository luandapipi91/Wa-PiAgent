import { test, expect, mock, beforeEach } from "bun:test";
import type { ModelProvider } from "@wa-pi/shared";

const calls: { method: string; path: string; body?: any }[] = [];
mock.module("../src/api-client", () => ({
  api: {
    get: (path: string) => { calls.push({ method: "get", path }); return Promise.resolve({}); },
    post: (path: string, body?: any) => { calls.push({ method: "post", path, body }); return Promise.resolve({}); },
    put: () => Promise.resolve({}),
    del: (path: string) => { calls.push({ method: "del", path }); return Promise.resolve({}); },
  },
  ApiError: class extends Error { status: number; constructor(m: string, s: number) { super(m); this.status = s; this.name = "ApiError"; } },
}));

const { useProvidersStore } = await import("../src/store/providers");

function sampleProvider(): ModelProvider {
  return {
    id: "p1", name: "Test", baseUrl: "https://api.test.com/v1", apiKey: "sk-test",
    api: "openai-completions",
    models: [{ id: "m1", contextWindow: 128000, maxTokens: 4096 }],
  };
}

beforeEach(() => {
  useProvidersStore.setState(useProvidersStore.getInitialState(), true);
  calls.length = 0;
});

test("load 发 GET /api/providers", () => {
  useProvidersStore.getState().load();
  expect(calls).toEqual([{ method: "get", path: "/api/providers" }]);
});

test("save 发 POST /api/providers", () => {
  const p = sampleProvider();
  useProvidersStore.getState().save(p);
  expect(calls).toEqual([{ method: "post", path: "/api/providers", body: { provider: p } }]);
});

test("remove 发 DELETE /api/providers/:id", () => {
  useProvidersStore.getState().remove("p1");
  expect(calls).toEqual([{ method: "del", path: "/api/providers/p1" }]);
});

test("setProviders 更新本地列表", () => {
  useProvidersStore.getState().setProviders([sampleProvider()]);
  expect(useProvidersStore.getState().providers).toHaveLength(1);
});

// ===== 鉴权状态与登录会话（OAuth）=====

test("login 发 POST /api/providers/:slug/login 并置本地 pending", async () => {
  await useProvidersStore.getState().login("radius");
  expect(calls).toEqual([{ method: "post", path: "/api/providers/radius/login", body: undefined }]);
  expect(useProvidersStore.getState().loginStates.radius?.pending).toBe(true);
});

test("answer / cancel / logout 打到对应端点", async () => {
  await useProvidersStore.getState().answer("radius", "login-1", "p-1", "device-code");
  await useProvidersStore.getState().cancel("radius", "login-1");
  await useProvidersStore.getState().logout("radius");
  expect(calls).toEqual([
    { method: "post", path: "/api/providers/radius/login/login-1/answer", body: { promptId: "p-1", value: "device-code" } },
    { method: "post", path: "/api/providers/radius/login/login-1/cancel", body: undefined },
    { method: "post", path: "/api/providers/radius/logout", body: undefined },
  ]);
});

test("setLoginEvent：device_code 写入 loginStates", () => {
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "device_code",
    device: { userCode: "U5TL-2BEA", verificationUri: "https://radius.earendil.com/pair" },
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.device?.userCode).toBe("U5TL-2BEA");
});

test("setLoginEvent：ok 清 pending 并写 authStatus", () => {
  useProvidersStore.getState().login("radius");
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "ok",
    authStatus: { provider: "radius", kind: "oauth", configured: true },
  } as any);
  const s = useProvidersStore.getState();
  expect(s.loginStates.radius?.pending).toBeFalsy();
  expect(s.authStatuses.radius?.kind).toBe("oauth");
});

test("setLoginEvent：error 写错误文案", () => {
  useProvidersStore.getState().login("radius");
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "error", message: "登录已取消",
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.error).toBe("登录已取消");
});

test("setProviders 合并 authStatuses", () => {
  useProvidersStore.getState().setProviders([], { radius: { provider: "radius", kind: "oauth", configured: true } });
  expect(useProvidersStore.getState().authStatuses.radius?.configured).toBe(true);
});
