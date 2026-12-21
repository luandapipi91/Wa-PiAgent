// frontend-ready 单元测试:mock fetchImpl,不依赖真实端口/网络
import { describe, test, expect } from "bun:test";
import {
  isFrontendReady,
  waitFrontendReady,
  parseViteLocalPort,
} from "./frontend-ready";

/** 由简化 impl 构造类型干净的 fetch mock */
const makeFetch = (impl: (url: string) => Promise<Response>): typeof fetch =>
  ((input: RequestInfo | URL) => impl(String(input))) as typeof fetch;

const okFetch = makeFetch(async () => new Response("ok"));
const failFetch = makeFetch(async () => {
  throw new Error("ECONNREFUSED");
});

describe("isFrontendReady", () => {
  test("HTTP 有响应 → 就绪", async () => {
    expect(await isFrontendReady(5180, okFetch)).toBe(true);
  });

  test("连接拒绝 → 未就绪", async () => {
    expect(await isFrontendReady(5180, failFetch)).toBe(false);
  });

  test("探测 URL 指向 localhost 目标端口", async () => {
    let seen = "";
    await isFrontendReady(
      5180,
      makeFetch(async (url) => {
        seen = url;
        return new Response("ok");
      }),
    );
    expect(seen).toBe("http://localhost:5180/");
  });
});

describe("waitFrontendReady", () => {
  test("前几次失败后成功 → 返回 true,不等满超时", async () => {
    let calls = 0;
    const flaky = makeFetch(async () => {
      if (++calls < 3) throw new Error("not yet");
      return new Response("ok");
    });
    const t0 = Date.now();
    const ok = await waitFrontendReady(5180, {
      timeoutMs: 5000,
      intervalMs: 10,
      fetchImpl: flaky,
    });
    expect(ok).toBe(true);
    expect(calls).toBe(3);
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  test("一直失败 → 超时返回 false,onPoll 有回调", async () => {
    let polls = 0;
    const ok = await waitFrontendReady(5180, {
      timeoutMs: 120,
      intervalMs: 30,
      fetchImpl: failFetch,
      onPoll: () => polls++,
    });
    expect(ok).toBe(false);
    expect(polls).toBeGreaterThan(0);
  });

  test("onPoll 入参为已耗时毫秒", async () => {
    const seen: number[] = [];
    await waitFrontendReady(5180, {
      timeoutMs: 100,
      intervalMs: 25,
      fetchImpl: failFetch,
      onPoll: (ms) => seen.push(ms),
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1]).toBeLessThan(200);
  });
});

describe("parseViteLocalPort", () => {
  // Vite 8.3.1 真实输出字节（FORCE_COLOR 下抓取）：bold("Local") 与 ":" 之间夹 \x1b[22m，端口被 \x1b[1m…\x1b[22m 包着
  const colored =
    "\x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5180\x1b[22m/\x1b[39m";

  test("带 ANSI 色码的 localhost 行 → 解析出端口", () => {
    expect(parseViteLocalPort(colored)).toBe(5180);
  });

  test("无色码的 localhost 行 → 解析出端口", () => {
    expect(parseViteLocalPort("  ➜  Local:   http://localhost:5180/")).toBe(5180);
  });

  test("bun run --filter 加了包名前缀的整行 → 仍能解析", () => {
    expect(parseViteLocalPort("@wa-pi/frontend dev: " + colored)).toBe(5180);
  });

  test("Vite 换端口 → 解析出新端口", () => {
    expect(parseViteLocalPort("  ➜  Local:   http://127.0.0.1:5181/")).toBe(5181);
  });

  test("带色码的 127.0.0.1 行（vite.config 显式 host 后的形态）→ 解析出端口", () => {
    expect(
      parseViteLocalPort(
        "\x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://127.0.0.1:\x1b[1m5180\x1b[22m/\x1b[39m",
      ),
    ).toBe(5180);
  });

  test("Network 行 / 其它输出 → null", () => {
    expect(parseViteLocalPort("  ➜  Network: use --host to expose")).toBeNull();
    expect(parseViteLocalPort("VITE v8.3.1 ready in 1023 ms")).toBeNull();
  });
});
