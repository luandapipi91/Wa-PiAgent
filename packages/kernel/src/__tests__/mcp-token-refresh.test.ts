// MCP OAuth access token 过期后的自动刷新（2026-12-30）：
// access token 过期但 refresh_token 还在时，不该显示「需登录」——探测前先刷新；
// 只有 refresh token 被服务器拒绝（invalid_grant）才 needs-auth，网络/5xx 都是 failed。
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { refreshExpiredMcpAccessToken } from "../mcp-token-refresh";
import { probeMcpServer } from "../mcp-probe";

function startTokenServer(
  handler: (body: URLSearchParams, req: Request) => Response | Promise<Response>,
): { port: number; close: () => void; calls: { auth: string | null; body: URLSearchParams }[] } {
  const calls: { auth: string | null; body: URLSearchParams }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = new URLSearchParams(await req.text());
      calls.push({ auth: req.headers.get("authorization"), body });
      return handler(body, req);
    },
  });
  return { port: server.port as number, close: () => server.stop(true), calls };
}

function startMcpServer(expectedToken: string): {
  port: number;
  close: () => void;
  auths: (string | null)[];
} {
  const auths: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      auths.push(req.headers.get("authorization"));
      if (req.headers.get("authorization") !== `Bearer ${expectedToken}`) {
        return new Response("unauthorized", { status: 401 });
      }
      const msg = (await req.json()) as { id?: number; method?: string };
      if (msg.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "m", version: "1" } },
        });
      }
      if (msg.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "t1" }] } });
      }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: {} });
    },
  });
  return { port: server.port as number, close: () => server.stop(true), auths };
}

function writeAuth(dir: string, key: string, entry: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  writeFileSync(join(dir, "mcp-auth.json"), JSON.stringify({ [key]: entry, ...extra }, null, 2));
}

function readAuth(dir: string): Record<string, any> {
  return JSON.parse(readFileSync(join(dir, "mcp-auth.json"), "utf8"));
}

function expiredEntry(serverUrl: string, tokenEndpoint: string, overrides: Record<string, unknown> = {}) {
  return {
    serverUrl,
    discovery: {
      authorizationServerUrl: tokenEndpoint.replace(/\/oauth\/token$/, ""),
      authorizationServerMetadata: {
        token_endpoint: tokenEndpoint,
        token_endpoint_auth_methods_supported: ["none"],
      },
      resourceMetadata: { resource: serverUrl },
    },
    clientInformation: { client_id: "mcp_c_test", token_endpoint_auth_method: "none" },
    tokens: { access_token: "old-access", refresh_token: "old-refresh", token_type: "Bearer", expires_in: 7200 },
    tokensExpireAt: Date.now() - 60_000,
    ...overrides,
  };
}

describe("refreshExpiredMcpAccessToken", () => {
  test("过期 + refresh_token → 用 refresh_token 换新令牌并写回（保留其它条目、轮换 refresh_token）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    const tokenSrv = startTokenServer(() =>
      Response.json({
        access_token: "new-access",
        refresh_token: "new-refresh",
        token_type: "Bearer",
        expires_in: 7200,
      }),
    );
    try {
      const url = `http://127.0.0.1:${tokenSrv.port}/mcp`;
      const key = `mcp__hlk_mcp|${url}`;
      writeAuth(dir, key, expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`), {
        "mcp__other|http://x/mcp": { tokens: { access_token: "keep" } },
      });
      const before = Date.now();
      const out = await refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "hlk_mcp", serverUrl: url });
      expect(out).toEqual({ kind: "refreshed", accessToken: "new-access" });
      // 请求报文：grant_type=refresh_token + 旧 refresh_token + client_id + resource
      expect(tokenSrv.calls).toHaveLength(1);
      const body = tokenSrv.calls[0]!.body;
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("old-refresh");
      expect(body.get("client_id")).toBe("mcp_c_test");
      expect(body.get("resource")).toBe(url);
      // 写回：新 tokens、新的 tokensExpireAt（≈ now + expires_in*1000），其它 server 条目原样
      const after = readAuth(dir);
      expect(after[key].tokens.access_token).toBe("new-access");
      expect(after[key].tokens.refresh_token).toBe("new-refresh");
      expect(after[key].tokensExpireAt).toBeGreaterThanOrEqual(before + 7200 * 1000);
      expect(after["mcp__other|http://x/mcp"]).toEqual({ tokens: { access_token: "keep" } });
    } finally {
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("响应没给 refresh_token → 沿用旧的（RFC 6749 §6）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    const tokenSrv = startTokenServer(() => Response.json({ access_token: "new-access-2", expires_in: 3600 }));
    try {
      const url = `http://127.0.0.1:${tokenSrv.port}/mcp`;
      const key = `mcp__s|${url}`;
      writeAuth(dir, key, expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`));
      const out = await refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "s", serverUrl: url });
      expect(out.kind).toBe("refreshed");
      const after = readAuth(dir);
      expect(after[key].tokens.refresh_token).toBe("old-refresh");
      expect(after[key].tokens.access_token).toBe("new-access-2");
    } finally {
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("invalid_grant（refresh token 失效）→ needs-auth，凭据文件不动", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    const tokenSrv = startTokenServer(() =>
      Response.json({ error: "invalid_grant", error_description: "refresh token expired" }, { status: 400 }),
    );
    try {
      const url = `http://127.0.0.1:${tokenSrv.port}/mcp`;
      writeAuth(dir, `mcp__s|${url}`, expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`));
      const raw = readFileSync(join(dir, "mcp-auth.json"), "utf8");
      const out = await refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "s", serverUrl: url });
      expect(out).toEqual({ kind: "needs-auth" });
      expect(readFileSync(join(dir, "mcp-auth.json"), "utf8")).toBe(raw);
    } finally {
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("token 端点 500 → error（failed，不是需登录）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    const tokenSrv = startTokenServer(() => new Response("boom", { status: 500 }));
    try {
      const url = `http://127.0.0.1:${tokenSrv.port}/mcp`;
      writeAuth(dir, `mcp__s|${url}`, expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`));
      const out = await refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "s", serverUrl: url });
      expect(out.kind).toBe("error");
      if (out.kind === "error") expect(out.error).toContain("500");
    } finally {
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("token 端点连不上 → error（不是需登录）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    try {
      const url = "http://127.0.0.1:9/mcp";
      writeAuth(dir, `mcp__s|${url}`, expiredEntry(url, "http://127.0.0.1:1/oauth/token"));
      const out = await refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "s", serverUrl: url });
      expect(out.kind).toBe("error");
      if (out.kind === "error") expect(out.error).toContain("刷新登录令牌失败");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("没有凭据条目 / 过期但没有 refresh_token → none（不改旧行为）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    try {
      const url = "http://127.0.0.1:9/mcp";
      expect(await refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "s", serverUrl: url })).toEqual({
        kind: "none",
      });
      writeAuth(dir, `mcp__s|${url}`, {
        tokens: { access_token: "stale" },
        tokensExpireAt: Date.now() - 1000,
      });
      expect(await refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "s", serverUrl: url })).toEqual({
        kind: "none",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("token 未过期 → 直接用现有 token，不发刷新请求", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    const tokenSrv = startTokenServer(() => Response.json({ access_token: "x" }));
    try {
      const url = `http://127.0.0.1:${tokenSrv.port}/mcp`;
      writeAuth(dir, `mcp__s|${url}`, {
        ...expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`),
        tokensExpireAt: Date.now() + 60_000,
        tokens: { access_token: "still-valid", refresh_token: "r" },
      });
      const out = await refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "s", serverUrl: url });
      expect(out).toEqual({ kind: "refreshed", accessToken: "still-valid" });
      expect(tokenSrv.calls).toHaveLength(0);
    } finally {
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("probeMcpServer × 过期 access token 自动刷新", () => {
  test("过期但 refresh_token 有效 → 刷新后探测 connected（不再误报 needs-auth）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    const mcp = startMcpServer("new-access");
    const tokenSrv = startTokenServer(() => Response.json({ access_token: "new-access", expires_in: 7200 }));
    try {
      const url = `http://127.0.0.1:${mcp.port}/mcp`;
      writeAuth(dir, `mcp__hlk_mcp|${url}`, expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`));
      const res = await probeMcpServer({ name: "hlk_mcp", type: "http", url }, { agentDir: dir, timeoutMs: 5000 });
      expect(res.state).toBe("connected");
      expect(res.tools).toEqual(["t1"]);
      expect(mcp.auths.every((a) => a === "Bearer new-access")).toBe(true);
      expect(tokenSrv.calls).toHaveLength(1);
    } finally {
      mcp.close();
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("刷新被拒（invalid_grant）→ needs-auth", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    const mcp = startMcpServer("new-access");
    const tokenSrv = startTokenServer(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    try {
      const url = `http://127.0.0.1:${mcp.port}/mcp`;
      writeAuth(dir, `mcp__s|${url}`, expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`));
      const res = await probeMcpServer({ name: "s", type: "http", url }, { agentDir: dir, timeoutMs: 5000 });
      expect(res.state).toBe("needs-auth");
    } finally {
      mcp.close();
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("刷新请求遇网络失败 → failed（连接失败），不是 needs-auth", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
    const mcp = startMcpServer("new-access");
    try {
      const url = `http://127.0.0.1:${mcp.port}/mcp`;
      writeAuth(dir, `mcp__s|${url}`, expiredEntry(url, "http://127.0.0.1:1/oauth/token"));
      const res = await probeMcpServer({ name: "s", type: "http", url }, { agentDir: dir, timeoutMs: 5000 });
      expect(res.state).toBe("failed");
      expect(res.error ?? "").toContain("刷新登录令牌失败");
    } finally {
      mcp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("并发刷新防护", () => {
  test("同进程并发 10 个刷新调用 → single-flight，只发 1 次刷新请求", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-conc-"));
    const tokenSrv = startTokenServer(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 7200 });
    });
    try {
      const url = `http://127.0.0.1:${tokenSrv.port}/mcp`;
      writeAuth(dir, `mcp__hlk_mcp|${url}`, expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`));
      const outs = await Promise.all(
        Array.from({ length: 10 }, () =>
          refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "hlk_mcp", serverUrl: url }),
        ),
      );
      expect(tokenSrv.calls).toHaveLength(1);
      for (const out of outs) expect(out).toEqual({ kind: "refreshed", accessToken: "new-access" });
      expect(readAuth(dir)[`mcp__hlk_mcp|${url}`].tokens.access_token).toBe("new-access");
    } finally {
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("会话（pi）与 MCP 设置页同时刷新：等锁 → 锁内重读用 pi 的新 token，不再发第二次刷新请求", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-conc-"));
    const tokenSrv = startTokenServer(() => Response.json({ access_token: "should-not-be-used" }));
    try {
      const url = `http://127.0.0.1:${tokenSrv.port}/mcp`;
      const key = `mcp__hlk_mcp|${url}`;
      writeAuth(dir, key, expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`));
      // 与 pi 的 McpOAuthCredentialStore 同一把锁：同一路径算法 + 同一 stale
      const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
      const release = await lockfile.lock(join(dir, `mcp-auth-refresh-${hash}`), {
        realpath: false,
        stale: 20_000,
      });
      // 模拟「会话已开 + 同时打开 MCP 设置页」：pi 持锁在刷新，Wa-Pi 探测此时进来
      const pending = refreshExpiredMcpAccessToken({ agentDir: dir, serverName: "hlk_mcp", serverUrl: url });
      await new Promise((r) => setTimeout(r, 250)); // 让它进入锁重试
      // 模拟 pi 刷新完成并写回新 token
      const entry = readAuth(dir)[key];
      entry.tokens = { ...entry.tokens, access_token: "pi-refreshed", refresh_token: "pi-rotated" };
      entry.tokensExpireAt = Date.now() + 7200 * 1000;
      writeAuth(dir, key, entry);
      await release();
      const out = await pending;
      expect(out).toEqual({ kind: "refreshed", accessToken: "pi-refreshed" });
      expect(tokenSrv.calls).toHaveLength(0); // 没有抢着再刷一次（轮换下会丢 grant）
      expect(readAuth(dir)[key].tokens.refresh_token).toBe("pi-rotated");
    } finally {
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("并发 5 个 probeMcpServer 同时探测：刷新只发生 1 次、全部 connected", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-refresh-conc-"));
    const mcp = startMcpServer("new-access");
    const tokenSrv = startTokenServer(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return Response.json({ access_token: "new-access", expires_in: 7200 });
    });
    try {
      const url = `http://127.0.0.1:${mcp.port}/mcp`;
      writeAuth(dir, `mcp__s|${url}`, expiredEntry(url, `http://127.0.0.1:${tokenSrv.port}/oauth/token`));
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          probeMcpServer({ name: "s", type: "http", url }, { agentDir: dir, timeoutMs: 5000 }),
        ),
      );
      expect(tokenSrv.calls).toHaveLength(1);
      for (const r of results) expect(r.state).toBe("connected");
    } finally {
      mcp.close();
      tokenSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
