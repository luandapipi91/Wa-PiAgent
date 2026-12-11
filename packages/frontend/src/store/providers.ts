import { create } from "zustand";
import type {
  ModelProvider,
  ProviderApi,
  ProviderAuthStatus,
  ProviderLoginEvent,
  ProviderLoginPrompt,
  ProviderModel,
  ProviderTestFailure,
} from "@wa-pi/shared";
import { api } from "../api-client";

interface TestInput {
  baseUrl: string;
  apiKey: string;
  api: ProviderApi;
  models: ProviderModel[];
  slug?: string;
}

/** 单个供应商的登录会话视图状态（前端展示用，真源在内核） */
export interface ProviderLoginState {
  pending: boolean;
  loginId?: string;
  prompt?: ProviderLoginPrompt;
  url?: string;
  device?: {
    userCode: string;
    verificationUri: string;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  };
  message?: string;
  error?: string;
}

interface ProvidersState {
  providers: ModelProvider[];
  /** provider slug → 鉴权状态（内核实时从 auth.json 计算后下发） */
  authStatuses: Record<string, ProviderAuthStatus>;
  /** provider slug → 登录会话视图状态 */
  loginStates: Record<string, ProviderLoginState>;
  loading: boolean;
  /** 首次 load() 返回合法 providers 数组才为 true（App 首次启动引导据此判定，避免 mount 闪弹/SSE 早到事件误触发） */
  loaded: boolean;
  load: () => void;
  save: (p: ModelProvider) => void;
  remove: (id: string) => void;
  setProviders: (
    ps: ModelProvider[],
    authStatuses?: Record<string, ProviderAuthStatus>,
  ) => void;
  setLoginEvent: (event: ProviderLoginEvent) => void;
  login: (slug: string, prefer?: "browser" | "device-code") => Promise<void>;
  answer: (
    slug: string,
    loginId: string,
    promptId: string,
    value: string,
  ) => Promise<void>;
  cancel: (slug: string, loginId: string) => Promise<void>;
  logout: (slug: string) => Promise<void>;
  test: (
    input: TestInput,
  ) => Promise<{ ok: boolean; error?: string; failure?: ProviderTestFailure }>;
}

const encode = encodeURIComponent;

export const useProvidersStore = create<ProvidersState>((set, get) => ({
  providers: [],
  authStatuses: {},
  loginStates: {},
  loading: false,
  loaded: false,
  load: () => {
    api
      .get("/api/providers")
      .then((data: any) => {
        if (data)
          set({
            providers: data.providers ?? [],
            authStatuses: data.authStatuses ?? {},
            loading: false,
            loaded: Array.isArray(data.providers),
          });
      })
      .catch(() => set({ loading: false }));
  },
  save: (p) => {
    void api.post("/api/providers", { provider: p });
  },
  remove: (id) => {
    void api.del(`/api/providers/${encode(id)}`);
  },
  setProviders: (ps, authStatuses) =>
    set((s) => ({
      providers: ps,
      authStatuses: authStatuses ?? s.authStatuses,
      loading: false,
    })),
  setLoginEvent: (event) => {
    const prev = get().loginStates[event.slug] ?? { pending: true };
    const next: ProviderLoginState = { ...prev };

    if (event.phase === "ok") {
      next.pending = false;
      next.prompt = undefined;
      next.error = undefined;
      set((s) => ({
        loginStates: { ...s.loginStates, [event.slug]: next },
        authStatuses: event.authStatus
          ? { ...s.authStatuses, [event.slug]: event.authStatus }
          : s.authStatuses,
      }));
      return;
    }
    if (event.phase === "error") {
      next.pending = false;
      next.prompt = undefined;
      next.error = event.message ?? "登录失败";
      set((s) => ({ loginStates: { ...s.loginStates, [event.slug]: next } }));
      return;
    }

    next.pending = true;
    if (event.prompt) next.prompt = event.prompt;
    if (event.url) next.url = event.url;
    if (event.device) next.device = event.device;
    if (event.message) next.message = event.message;
    if (event.phase === "device_code") next.prompt = undefined;
    set((s) => ({ loginStates: { ...s.loginStates, [event.slug]: next } }));
  },
  login: async (slug, prefer) => {
    set((s) => ({
      loginStates: {
        ...s.loginStates,
        [slug]: { pending: true, error: undefined },
      },
    }));
    try {
      const res = (await api.post(
        `/api/providers/${encode(slug)}/login`,
        prefer ? { prefer } : undefined,
      )) as { loginId?: string };
      set((s) => ({
        loginStates: {
          ...s.loginStates,
          [slug]: { ...(s.loginStates[slug] ?? { pending: true }), loginId: res?.loginId },
        },
      }));
    } catch (e) {
      set((s) => ({
        loginStates: {
          ...s.loginStates,
          [slug]: {
            pending: false,
            error: e instanceof Error ? e.message : String(e),
          },
        },
      }));
    }
  },
  answer: async (slug, loginId, promptId, value) => {
    await api.post(
      `/api/providers/${encode(slug)}/login/${encode(loginId)}/answer`,
      { promptId, value },
    );
  },
  cancel: async (slug, loginId) => {
    await api.post(`/api/providers/${encode(slug)}/login/${encode(loginId)}/cancel`);
  },
  logout: async (slug) => {
    const res = (await api.post(`/api/providers/${encode(slug)}/logout`)) as {
      authStatuses?: Record<string, ProviderAuthStatus>;
    };
    // 登出只回包不改广播：把最新状态合回本地，否则卡片会一直显示已登录
    if (res?.authStatuses) {
      set((s) => ({ authStatuses: { ...s.authStatuses, ...res.authStatuses } }));
    }
  },
  test: async (input) => {
    const res = (await api.post("/api/providers/test", input)) as {
      ok: boolean;
      error?: string;
      failure?: ProviderTestFailure;
    };
    // failure 透传：前端按 code 查 kernelMsg 字典渲染（优先于 error 兜底串）
    return { ok: res.ok, error: res.error, failure: res.failure };
  },
}));
