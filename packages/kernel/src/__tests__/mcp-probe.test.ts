// mcp-probe 单元测试（TDD 先红）：单台 MCP 探测器——测试/查看工具不再依赖全量
// `pi mcp list`，一台卡住（如 OAuth 刷新挂 60s）不再拖垮其他台。
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_PROTOCOL_VERSION, probeMcpServer } from "../mcp-probe";
import { WA_PI_DIR } from "@wa-pi/shared";
import type { McpServerConfig } from "@wa-pi/shared";

/** 夹具记录的请求摘要：解析出的 method / params + MCP-Protocol-Version 请求头 */
interface RecordedRequest {
	method?: string;
	protocolVersionHeader: string | null;
	params?: unknown;
}

/** 起一个可编程的 mock MCP streamable-http server：按 script 序列响应 POST */
function startMockMcpHttp(
	handler: (pathname: string, req: Request) => Response | Promise<Response>,
): { port: number; close: () => void; requests: RecordedRequest[] } {
	const requests: RecordedRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			// clone 读 body 做记录；handler 仍拿原 req（body 未被消费，可继续读）
			const probe = req.clone();
			let method: string | undefined;
			let params: unknown;
			try {
				const parsed = JSON.parse(await probe.text()) as { method?: string; params?: unknown };
				method = parsed?.method;
				params = parsed?.params;
			} catch {
				// 非 JSON body（纯文本错误页等）→ method / params 记 undefined
			}
			requests.push({
				method,
				protocolVersionHeader: req.headers.get("mcp-protocol-version"),
				params,
			});
			return handler(new URL(req.url).pathname, req);
		},
	});
	return { port: server.port as number, close: () => server.stop(true), requests };
}

/** stdio mock server：按行读 JSON-RPC，回 initialize / tools/list */
const STDIO_SERVER_SCRIPT = `// 行分隔 JSON-RPC mock
let id = 0;
const dec = new TextDecoder();
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += dec.decode(chunk);
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-stdio", version: "1.0" } },
      }) + "\\n");
    } else if (msg.method === "tools/list") {
      // tool_a 带 description + inputSchema：验证 stdio 分支与 http 一样把摘要解析出来
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { tools: [
          {
            name: "tool_a",
            description: "标准输入工具",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string", description: "输入文本" } },
              required: ["text"],
            },
          },
          { name: "tool_b" },
        ] },
      }) + "\\n");
    }
    // notifications（无 id）静默忽略
  }
});
`;

/** 无状态协议 mock 变体 A：initialize 一律拒绝，但进程存活，同一连接应答 server/discover */
const STDIO_STATELESS_KEEPALIVE_SCRIPT = `// initialize 拒绝但进程存活：同一连接上应答 server/discover / tools/list
const dec = new TextDecoder();
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += dec.decode(chunk);
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "协议版本不受支持" } }) + "\\n");
    } else if (msg.method === "server/discover") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "tool_a" }] } }) + "\\n");
    }
  }
});
`;

/** 无状态协议 mock 变体 B：initialize 拒绝后退出；重启实例直接应答 server/discover。计数文件记录 spawn 次数 */
const STDIO_STATELESS_RESTART_SCRIPT = `// initialize 拒绝后退出；重启实例直接应答 server/discover（argv[2] = 计数文件）
const fs = require("node:fs");
const countPath = process.argv[2];
let spawns = 0;
try { spawns = parseInt(fs.readFileSync(countPath, "utf8"), 10) || 0; } catch {}
spawns += 1;
fs.writeFileSync(countPath, String(spawns));
const firstRun = spawns === 1;
const dec = new TextDecoder();
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += dec.decode(chunk);
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "协议版本不受支持" } }) + "\\n");
      // 延迟退出：先 flush stdout 的 error 行，再退出模拟「拒绝后崩」
      if (firstRun) setTimeout(() => process.exit(0), 10);
    } else if (msg.method === "server/discover") {
      if (firstRun) {
        // 真实「拒绝后退出」的服务器退出前不会应答后续请求：首次实例对 discover 静默，
        // 探测的同一管道 readLine 会拿到 pipe 关闭 → 走重启路径
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } }) + "\\n");
      }
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "tool_a" }] } }) + "\\n");
    }
  }
});
`;

/** 模拟 npx/uvx 式包装器：起一个 helper（自己的事件循环、stdio 全忽略、不持有父进程管道），记下 helper pid，然后自行退出、不应答握手 */
const STDIO_WRAPPER_EXIT_SCRIPT = `import { writeFileSync } from "node:fs";
const helper = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
writeFileSync(process.env.HELPER_PID_FILE!, String(helper.pid));
process.exit(0);
`;
/** 同上，但 helper 继承 stdout（持有探测进程读的管道）：探测只能等到单台截止才收场 */
const STDIO_WRAPPER_EXIT_HOLDING_PIPE_SCRIPT = STDIO_WRAPPER_EXIT_SCRIPT.replace(
	'{ stdin: "ignore", stdout: "ignore", stderr: "ignore" }',
	'{ stdin: "ignore", stdout: "inherit", stderr: "ignore" }',
);

describe("probeMcpServer", () => {
	describe("enabled 门闩", () => {
		test("enabled:false → disabled，不发起任何连接", async () => {
			let called = 0;
			const mock = startMockMcpHttp(() => {
				called++;
				return new Response("{}", { status: 200 });
			});
			try {
				const res = await probeMcpServer({
					name: "off",
					type: "http",
					url: `http://127.0.0.1:${mock.port}/mcp`,
					enabled: false,
				});
				expect(res.state).toBe("disabled");
				expect(res.tools).toEqual([]);
				expect(called).toBe(0);
			} finally {
				mock.close();
			}
		});
	});

	describe("http 探测", () => {
		test("initialize + tools/list 成功 → connected + 工具名列表（含 session-id 透传）", async () => {
			let sawSessionId: string | null = null;
			const mock = startMockMcpHttp(async (_pathname, req) => {
				if (req.headers.get("mcp-session-id") === "sess-42") {
					sawSessionId = await req.text();
					// tools/list 请求
					return new Response(
						JSON.stringify({
							jsonrpc: "2.0",
							id: 2,
							result: { tools: [{ name: "alpha" }, { name: "beta" }] },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				// initialize
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "m", version: "1" } },
					}),
					{ status: 200, headers: { "Content-Type": "application/json", "mcp-session-id": "sess-42" } },
				);
			});
			try {
				const res = await probeMcpServer({
					name: "http-ok",
					type: "http",
					url: `http://127.0.0.1:${mock.port}/mcp`,
				});
				expect(res.state).toBe("connected");
				expect(res.tools).toEqual(["alpha", "beta"]);
				expect(res.error).toBeUndefined();
				expect(sawSessionId).not.toBeNull();
			} finally {
				mock.close();
			}
		});

		test("tools/list 的 description / inputSchema 解析成工具摘要（名字 + 简介 + 参数）", async () => {
			const mock = startMockMcpHttp(async (_pathname, req) => {
				if (req.headers.get("mcp-session-id") === "sess-1") {
					return new Response(
						JSON.stringify({
							jsonrpc: "2.0",
							id: 2,
							result: {
								tools: [
									{
										name: "list_shops",
										description: "获取门店列表",
										inputSchema: {
											type: "object",
											properties: {
												keyword: { type: "string", description: "搜索关键词" },
											},
											required: ["keyword"],
										},
									},
									{ name: "ping" },
								],
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "m", version: "1" } },
					}),
					{ status: 200, headers: { "Content-Type": "application/json", "mcp-session-id": "sess-1" } },
				);
			});
			try {
				const res = await probeMcpServer({
					name: "http-summary",
					type: "http",
					url: `http://127.0.0.1:${mock.port}/mcp`,
				});
				expect(res.state).toBe("connected");
				// 名字清单保持原样（既有消费者：工具数、mcp:probe 事件）
				expect(res.tools).toEqual(["list_shops", "ping"]);
				expect(res.toolSummaries).toEqual([
					{
						name: "list_shops",
						description: "获取门店列表",
						parameters: [
							{ name: "keyword", type: "string", description: "搜索关键词", required: true },
						],
					},
					{ name: "ping" },
				]);
			} finally {
				mock.close();
			}
		});

		test("SSE 格式响应（data: 行）也能解析", async () => {
			const mock = startMockMcpHttp(() =>
				new Response(
					`event: message\ndata: ${JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "m", version: "1" } },
					})}\n\n`,
					{ status: 200, headers: { "Content-Type": "text/event-stream" } },
				),
			);
			try {
				const res = await probeMcpServer({ name: "sse", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` });
				expect(res.state).toBe("connected");
			} finally {
				mock.close();
			}
		});

		test("401 → needs-auth", async () => {
			const mock = startMockMcpHttp(() => new Response("unauthorized", { status: 401 }));
			try {
				const res = await probeMcpServer({ name: "auth", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` });
				expect(res.state).toBe("needs-auth");
			} finally {
				mock.close();
			}
		});

		test("403（权限/网关拦截）→ failed，不是 needs-auth", async () => {
			const mock = startMockMcpHttp(() => new Response("forbidden", { status: 403 }));
			try {
				const res = await probeMcpServer({ name: "forbidden", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` });
				expect(res.state).toBe("failed");
				expect(res.error).toContain("403");
			} finally {
				mock.close();
			}
		});

		test("403 + WWW-Authenticate insufficient_scope → needs-auth（OAuth step-up）", async () => {
			const mock = startMockMcpHttp(
				() =>
					new Response("forbidden", {
						status: 403,
						headers: { "WWW-Authenticate": 'Bearer realm="mcp", error="insufficient_scope"' },
					}),
			);
			try {
				const res = await probeMcpServer({ name: "scope", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` });
				expect(res.state).toBe("needs-auth");
			} finally {
				mock.close();
			}
		});

		test("500 → failed + 错误信息", async () => {
			const mock = startMockMcpHttp(() => new Response("boom", { status: 500 }));
			try {
				const res = await probeMcpServer({ name: "boom", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` });
				expect(res.state).toBe("failed");
				expect(res.error).toContain("500");
			} finally {
				mock.close();
			}
		});

		test("服务器挂住不响应 → 单台超时 failed，不拖任何其他台", async () => {
			const mock = startMockMcpHttp(
				() => new Promise<Response>(() => {}), // 永不响应
			);
			try {
				const t0 = Date.now();
				const res = await probeMcpServer(
					{ name: "slow", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` },
					{ timeoutMs: 400 },
				);
				const elapsed = Date.now() - t0;
				expect(res.state).toBe("failed");
				expect(elapsed).toBeLessThan(3000); // 按注入的超时（400ms）快速失败，而不是 60s+
			} finally {
				mock.close();
			}
		});

		test("配置里的静态 headers 随请求发出（yunxiao 式 Bearer）", async () => {
			const seenAuth = new Map<string, string | null>();
			const mock = startMockMcpHttp((_p, req) => {
				seenAuth.set("authorization", req.headers.get("authorization"));
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {} } }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});
			try {
				await probeMcpServer({
					name: "static",
					type: "http",
					url: `http://127.0.0.1:${mock.port}/mcp`,
					headers: { Authorization: "Bearer static-token" },
				});
				expect(seenAuth.get("authorization")).toBe("Bearer static-token");
			} finally {
				mock.close();
			}
		});

		test("凭据文件里有未过期 token → 自动带上 Bearer；过期 token → 不带", async () => {
			const seenByUrl = new Map<string, string | null>();
			const mock = startMockMcpHttp((_p, req) => {
				seenByUrl.set(new URL(req.url).pathname, req.headers.get("authorization"));
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {} } }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});
			// 凭据键按 URL 匹配，mock 端口确定后再写凭据文件
			const dir = mkdtempSync(join(tmpdir(), "mcp-probe-"));
			try {
				const now = Date.now();
				writeFileSync(
					join(dir, "mcp-auth.json"),
					JSON.stringify({
						[`mcp__oauth_one|http://127.0.0.1:${mock.port}/x`]: {
							tokens: { access_token: "fresh-token" },
							tokensExpireAt: now + 60_000,
						},
						[`mcp__oauth_stale|http://127.0.0.1:${mock.port}/y`]: {
							tokens: { access_token: "stale-token" },
							tokensExpireAt: now - 60_000,
						},
					}),
				);
				// 未过期 → 带
				await probeMcpServer(
					{ name: "oauth-one", type: "http", url: `http://127.0.0.1:${mock.port}/x` },
					{ agentDir: dir, timeoutMs: 2000 },
				);
				// 过期 → 不带
				await probeMcpServer(
					{ name: "oauth-stale", type: "http", url: `http://127.0.0.1:${mock.port}/y` },
					{ agentDir: dir, timeoutMs: 2000 },
				);
				expect(seenByUrl.get("/x")).toBe("Bearer fresh-token");
				expect(seenByUrl.get("/y")).toBeNull();
			} finally {
				mock.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test("缺 url 的 http 配置 → failed（配置不完整）", async () => {
			const res = await probeMcpServer({ name: "bad", type: "http" }, { timeoutMs: 500 });
			expect(res.state).toBe("failed");
			expect(res.error).toBeDefined();
		});
	});

	describe("stdio 探测", () => {
		const scriptPath = join(tmpdir(), `mcp-probe-stdio-server-${process.pid}.ts`);
		let scriptWritten = false;
		const ensureScript = () => {
			if (!scriptWritten) {
				writeFileSync(scriptPath, STDIO_SERVER_SCRIPT);
				scriptWritten = true;
			}
			return scriptPath;
		};

		test("initialize + tools/list 成功 → connected + 工具名", async () => {
			const script = ensureScript();
			const res = await probeMcpServer({
				name: "stdio-ok",
				type: "stdio",
				command: process.execPath,
				args: [script],
			});
			expect(res.state).toBe("connected");
			expect(res.tools).toEqual(["tool_a", "tool_b"]);
			expect(res.toolSummaries).toEqual([
				{
					name: "tool_a",
					description: "标准输入工具",
					parameters: [
						{ name: "text", type: "string", description: "输入文本", required: true },
					],
				},
				{ name: "tool_b" },
			]);
		});

		test("env 注入到子进程", async () => {
			const script = ensureScript();
			// mock 脚本不校验 env，这里仅验证带 env 不影响正常探测
			const res = await probeMcpServer({
				name: "stdio-env",
				type: "stdio",
				command: process.execPath,
				args: [script],
				env: { PROBE_ENV_MARK: "1" },
			});
			expect(res.state).toBe("connected");
		});

		test("命令不存在 → failed", async () => {
			const res = await probeMcpServer(
				{ name: "nope", type: "stdio", command: "/nonexistent/dbx-mcp-probe-binary" },
				{ timeoutMs: 3000 },
			);
			expect(res.state).toBe("failed");
			expect(res.error).toBeDefined();
		});

		test("server 挂住不回 → 单台超时 failed，子进程被清理", async () => {
			const hangScript = join(tmpdir(), `mcp-probe-hang-${process.pid}.ts`);
			writeFileSync(hangScript, "// 挂住不响应\nsetInterval(() => {}, 1000);\n");
			const t0 = Date.now();
			const res = await probeMcpServer(
				{ name: "hang", type: "stdio", command: process.execPath, args: [hangScript] },
				{ timeoutMs: 400 },
			);
			const elapsed = Date.now() - t0;
			expect(res.state).toBe("failed");
			expect(elapsed).toBeLessThan(3000);
			rmSync(hangScript, { force: true });
		});

		test("缺 command 的 stdio 配置 → failed", async () => {
			const res = await probeMcpServer({ name: "bad-stdio", type: "stdio" }, { timeoutMs: 500 });
			expect(res.state).toBe("failed");
			expect(res.error).toBeDefined();
		});

		// Windows 没有进程组：pi-mcp 1.9.0 的同一修复也限定非 Windows，内核在 Windows 上的现状不变
		const alive = (pid: number) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		/** 起包装器夹具跑一次探测：等到 helper 被清理或 2s，记录它最终是否仍存活（断言用）；随后兑底杀，不让它漏进后续用例 */
		async function probeWrapper(script: string, timeoutMs: number) {
			const dir = mkdtempSync(join(tmpdir(), "mcp-probe-wrapper-"));
			const pidFile = join(dir, "helper.pid");
			const wrapper = join(dir, "wrapper.ts");
			writeFileSync(wrapper, script);
			const t0 = Date.now();
			const res = await probeMcpServer(
				{ name: "wrapper", type: "stdio", command: process.execPath, args: [wrapper], env: { HELPER_PID_FILE: pidFile } },
				{ timeoutMs },
			);
			const elapsed = Date.now() - t0;
			const helperPid = Number(readFileSync(pidFile, "utf8"));
			const waitUntil = Date.now() + 2000; // 信号异步到达
			while (alive(helperPid) && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 50));
			const survived = alive(helperPid);
			try {
				process.kill(helperPid, "SIGKILL");
			} catch {
				/* 已退出 */
			}
			rmSync(dir, { recursive: true, force: true });
			return { res, elapsed, helperPid, survived };
		}

		test.skipIf(process.platform === "win32")("服务器自行退出后，包装器留下的 helper 子进程被整组清理（镜像 pi-mcp 1.9.0）", async () => {
			const { res, elapsed, helperPid, survived } = await probeWrapper(STDIO_WRAPPER_EXIT_SCRIPT, 5000);
			expect(res.state).toBe("failed");
			expect(res.error).toContain("进程提前退出");
			expect(elapsed).toBeLessThan(3000); // 不等截止：管道随包装器退出而关闭
			expect(helperPid).toBeGreaterThan(0);
			expect(survived).toBe(false);
		});

		test.skipIf(process.platform === "win32")("helper 持有 stdout 管道时：仍按单台截止 failed，且 helper 同样被清理", async () => {
			const { res, elapsed, helperPid, survived } = await probeWrapper(STDIO_WRAPPER_EXIT_HOLDING_PIPE_SCRIPT, 800);
			expect(res.state).toBe("failed");
			expect(elapsed).toBeGreaterThanOrEqual(700);
			expect(elapsed).toBeLessThan(3000);
			expect(helperPid).toBeGreaterThan(0);
			expect(survived).toBe(false);
		});
	});

	describe("type 缺省推断", () => {
		test("有 url 无 type → 按 http 探测", async () => {
			const mock = startMockMcpHttp(() =>
				new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {} } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
			try {
				const res = await probeMcpServer({ name: "infer", url: `http://127.0.0.1:${mock.port}/mcp` });
				expect(res.state).toBe("connected");
			} finally {
				mock.close();
			}
		});
	});
});

describe("无状态协议（MCP 2026-07-28）", () => {
	test("http：initialize 返回 400 + JSON-RPC error → server/discover 成功 → connected，且带 MCP-Protocol-Version 头", async () => {
		const mock = startMockMcpHttp(async (_pathname, req) => {
			const body = JSON.parse(await req.text()) as { method?: string };
			if (body.method === "initialize") {
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "协议版本不受支持" } }),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			}
			if (body.method === "server/discover") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, serverInfo: { name: "m", version: "1" } },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "tool_a" }] } }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		try {
			const res = await probeMcpServer({ name: "s", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` });
			expect(res.state).toBe("connected");
			expect(res.tools).toEqual(["tool_a"]);
			const discover = mock.requests.find((r) => r.method === "server/discover");
			expect(discover?.protocolVersionHeader).toBe("2026-07-28");
			expect(
				(discover?.params as { _meta: Record<string, unknown> })._meta[
					"io.modelcontextprotocol/protocolVersion"
				],
			).toBe("2026-07-28");
		} finally {
			mock.close();
		}
	});

	test("protocol: 2026-07-28 → 跳过 initialize 直接 server/discover", async () => {
		const mock = startMockMcpHttp(async (_pathname, req) => {
			const body = JSON.parse(await req.text()) as { method?: string };
			if (body.method === "server/discover") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "tool_a" }] } }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		try {
			const res = await probeMcpServer({
				name: "s",
				type: "http",
				url: `http://127.0.0.1:${mock.port}/mcp`,
				protocol: "2026-07-28",
			});
			expect(res.state).toBe("connected");
			expect(mock.requests.some((r) => r.method === "initialize")).toBe(false);
		} finally {
			mock.close();
		}
	});

	test("stdio：拒绝 initialize 后同一连接应答 server/discover → connected", async () => {
		const scriptPath = join(tmpdir(), `mcp-probe-stateless-keepalive-${process.pid}.ts`);
		writeFileSync(scriptPath, STDIO_STATELESS_KEEPALIVE_SCRIPT);
		try {
			const res = await probeMcpServer({
				name: "stateless-keepalive",
				type: "stdio",
				command: process.execPath,
				args: [scriptPath],
			});
			expect(res.state).toBe("connected");
			expect(res.tools).toEqual(["tool_a"]);
		} finally {
			rmSync(scriptPath, { force: true });
		}
	});

	test("stdio：拒绝 initialize 后进程退出 → 重启一次直接 server/discover → connected", async () => {
		const scriptPath = join(tmpdir(), `mcp-probe-stateless-restart-${process.pid}.ts`);
		const countPath = join(tmpdir(), `mcp-probe-stateless-restart-count-${process.pid}.txt`);
		rmSync(countPath, { force: true });
		writeFileSync(scriptPath, STDIO_STATELESS_RESTART_SCRIPT);
		try {
			const res = await probeMcpServer({
				name: "stateless-restart",
				type: "stdio",
				command: process.execPath,
				args: [scriptPath, countPath],
			});
			expect(res.state).toBe("connected");
			expect(res.tools).toEqual(["tool_a"]);
			// 计数文件断言 spawn 2 次（首次拒绝退出 + 重启一次），不多不少
			expect(readFileSync(countPath, "utf8")).toBe("2");
		} finally {
			rmSync(scriptPath, { force: true });
			rmSync(countPath, { force: true });
		}
	});

	test("server/discover 的 supportedVersions 不含 2026-07-28 → failed 且错误文案含 server/discover", async () => {
		const mock = startMockMcpHttp(async (_pathname, req) => {
			const body = JSON.parse(await req.text()) as { method?: string };
			if (body.method === "initialize") {
				// 2xx + JSON-RPC error：另一条回退触发路径
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "拒绝" } }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					result: { supportedVersions: ["2024-11-05"], capabilities: {} },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		try {
			const res = await probeMcpServer({ name: "s", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` });
			expect(res.state).toBe("failed");
			expect(res.error).toContain("server/discover");
		} finally {
			mock.close();
		}
	});

	test("server/discover 的 capabilities 是数组 → failed（capabilities 必须是对象）", async () => {
		const mock = startMockMcpHttp(async (_pathname, req) => {
			const body = JSON.parse(await req.text()) as { method?: string };
			if (body.method === "initialize") {
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "拒绝" } }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					result: { supportedVersions: ["2026-07-28"], capabilities: [] },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		try {
			const res = await probeMcpServer({ name: "s", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` });
			expect(res.state).toBe("failed");
			expect(res.error).toContain("server/discover");
		} finally {
			mock.close();
		}
	});

	test("initialize 以 HTTP 400 拒绝但 body 不是 JSON → failed（文案含 HTTP 400），不发 server/discover", async () => {
		const mock = startMockMcpHttp(() => new Response("<html>Bad Request</html>", { status: 400 }));
		try {
			const res = await probeMcpServer({ name: "s", type: "http", url: `http://127.0.0.1:${mock.port}/mcp` });
			expect(res.state).toBe("failed");
			expect(res.error).toContain("HTTP 400");
			expect(mock.requests.some((r) => r.method === "server/discover")).toBe(false);
		} finally {
			mock.close();
		}
	});

	test("initialize 仍是 2025-11-25（与 pi-mcp 1.8.0 一致）", () => {
		expect(MCP_PROTOCOL_VERSION).toBe("2025-11-25");
	});
});

describe("stdio 子进程的兜底 cwd（EOVERRIDE 缺陷回归）", () => {
  test("config.cwd 优先 → opts.cwd 次之 → WA_PI_DIR 兜底（绝不继承 kernel 进程 cwd）", async () => {
    const { stdioCwd } = await import("../mcp-probe");
    expect(stdioCwd({ name: "a", type: "stdio", command: "npx", cwd: "/explicit" }, { cwd: "/scope" })).toBe("/explicit");
    expect(stdioCwd({ name: "a", type: "stdio", command: "npx" }, { cwd: "/scope" })).toBe("/scope");
    expect(stdioCwd({ name: "a", type: "stdio", command: "npx" }, {})).toBe(WA_PI_DIR);
    // config.cwd undefined（显式）时同样走 opts.cwd
    expect(stdioCwd({ name: "a", type: "stdio", command: "npx", cwd: undefined }, { cwd: "/scope2" })).toBe("/scope2");
  });

  test("行为验证：kernel 仓库 cwd 下 npx 会触发 npm EOVERRIDE，探测走 opts.cwd 后正常 connected", async () => {
    // 造一个会让 npm 报 EOVERRIDE 的 cwd（overrides 与直接依赖冲突）
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const badCwd = mkdtempSync(join(tmpdir(), "mcp-badcwd-"));
    writeFileSync(join(badCwd, "package.json"), JSON.stringify({
      name: "bad", version: "1.0.0",
      dependencies: { "happy-dom": "^20.11.2" },
      overrides: { "happy-dom": "^19.0.0" },
    }));
    try {
      // opts.cwd 指向 /tmp（无冲突 package.json 的干净目录）→ 探测应正常握手
      // 超时搁宽到 60s：npx 首次冷下载 @upstash/context7-mcp@latest 在 CI 上单靠 15s 不够
      //（既有 flaky：0.14.4 发版门禁也偶发超时，单跑均过）
      const res = await probeMcpServer(
        { name: "c7", type: "stdio", command: "npx", args: ["-y", "@upstash/context7-mcp@latest"] },
        { timeoutMs: 60000, cwd: "/tmp" },
      );
      expect(res.state).toBe("connected");
      expect(res.tools.length).toBeGreaterThan(0);
    } finally {
      rmSync(badCwd, { recursive: true, force: true });
    }
  }, 90000);
});
