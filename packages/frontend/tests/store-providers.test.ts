import { test, expect, mock, beforeEach } from "bun:test";
import type { ModelProvider } from "@wa-pi/shared";

const calls: { method: string; path: string; body?: any }[] = [];
/** POST 回包：用例按需替换（logout 需要拿到 authStatuses，login 需要 loginId） */
let postResult: any = {};
mock.module("../src/api-client", () => ({
  api: {
    get: (path: string) => { calls.push({ method: "get", path }); return Promise.resolve({}); },
    post: (path: string, body?: any) => { calls.push({ method: "post", path, body }); return Promise.resolve(postResult); },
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
  postResult = {};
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

test("setLoginEvent：ok 清 pending/device/url 并写 authStatus（成功后弹窗能自动关闭）", () => {
  useProvidersStore.getState().login("radius");
  // 先进入配对码态（device 有值）
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "device_code",
    device: { userCode: "U5TL-2BEA", verificationUri: "https://radius.earendil.com/pair" },
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.device).toBeTruthy();

  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "ok",
    authStatus: { provider: "radius", kind: "oauth", configured: true },
  } as any);
  const s = useProvidersStore.getState();
  expect(s.loginStates.radius?.pending).toBeFalsy();
  // 关键：残留的 device 会让 done=false，弹窗不自动关闭
  expect(s.loginStates.radius?.device).toBeUndefined();
  expect(s.loginStates.radius?.url).toBeUndefined();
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

// ===== 登出 / 切换登录方式 / 过期 prompt =====

test("logout：用内核回包整表替换 authStatuses（被删掉的 provider 不能残留在界面上）", async () => {
  useProvidersStore.setState({
    authStatuses: {
      radius: { provider: "radius", kind: "oauth", configured: true },
      deepseek: { provider: "deepseek", kind: "api-key", configured: true },
    },
  });
  // 内核删掉 radius 的凭证后返回全表：radius 已不在其中
  postResult = {
    authStatuses: { deepseek: { provider: "deepseek", kind: "api-key", configured: true } },
  };
  await useProvidersStore.getState().logout("radius");
  const s = useProvidersStore.getState();
  expect(s.authStatuses.radius).toBeUndefined();
  expect(s.authStatuses.deepseek?.configured).toBe(true);
});

test("answer：成功后立刻摘掉已作答的 prompt（旧选项不能再被点成 400）", async () => {
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "prompt",
    prompt: {
      promptId: "p-1", kind: "select", message: "Sign in to Radius:",
      options: [{ id: "browser", label: "b" }, { id: "device-code", label: "d" }],
    },
  } as any);
  await useProvidersStore.getState().answer("radius", "l1", "p-1", "browser");
  expect(useProvidersStore.getState().loginStates.radius?.prompt).toBeUndefined();
});

test("setLoginEvent：拿到授权链接后清掉已作答的选择题", () => {
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "prompt",
    prompt: { promptId: "p-1", kind: "select", message: "Sign in to Radius:" },
  } as any);
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "auth_url",
    url: "https://radius.earendil.com/oauth/authorize?x=1",
  } as any);
  const state = useProvidersStore.getState().loginStates.radius;
  expect(state?.prompt).toBeUndefined();
  expect(state?.url).toContain("oauth/authorize");
});

test("switchMethod：先取消旧会话，再带 prefer 重新发起", async () => {
  useProvidersStore.setState({ loginStates: { radius: { pending: true, loginId: "old" } } });
  postResult = { loginId: "new" };
  await useProvidersStore.getState().switchMethod("radius", "device-code");
  expect(calls).toEqual([
    { method: "post", path: "/api/providers/radius/login/old/cancel", body: undefined },
    { method: "post", path: "/api/providers/radius/login", body: { prefer: "device-code" } },
  ]);
});

test("setLoginEvent：旧 loginId 的迟到事件不污染新会话", () => {
  useProvidersStore.setState({ loginStates: { radius: { pending: true, loginId: "new" } } });
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "old", phase: "error", message: "登录已取消",
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.error).toBeUndefined();
});
