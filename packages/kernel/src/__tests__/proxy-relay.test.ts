// proxy-relay 中继测试：真实 socket 验证「上游可用时转发、不可用时直接失败」。
//
// 拓扑：
//   client → relay(127.0.0.1:R) → [upstream 假代理(127.0.0.1:U)] → target 回显服务(127.0.0.1:T)
// 假代理收到 CONNECT 后记录请求行/鉴权头，回 200 并把隧道 pipe 到 target；
// target 是 TCP 回显服务。client 发 "ping" 应收 "ping"（经谁转发由假代理的记录判断）。
// 上游不可达时中继直接回 502（**不回退直连**）。
//
// isDirectHost 语义：回环/内网目标（127.0.0.1、localhost、私网段）始终直连、不送上游。
// 因此「经上游」用例的 CONNECT 目标用公网保留地址 203.0.113.1（RFC 5737），
// 假代理回连统一重写到 127.0.0.1（真实目标服务都在本机）。

import { describe, test, expect, afterEach } from "bun:test";
import { createServer, Socket, type Server } from "node:net";
import { createServer as httpCreateServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ProxyRelay, isDirectHost } from "../proxy-relay";

interface FakeUpstream {
	server: Server;
	port: number;
	/** 收到的 CONNECT 请求头原文（每次隧道一条） */
	connectRequests: string[];
	/** 被尝试连接的总次数（含最终失败的） */
	attempts: number;
	close: () => Promise<void>;
}

interface RunningTarget {
	server: Server;
	port: number;
	close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

/** TCP 回显服务（充当 LLM API 目标） */
async function startTarget(): Promise<RunningTarget> {
	const server = createServer((sock) => sock.pipe(sock));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	const close = () => new Promise<void>((r) => server.close(() => r()));
	cleanups.push(close);
	return { server, port, close };
}

/**
 * 假 HTTP 代理：记录 CONNECT 请求，回 200 后把隧道 pipe 到真实目标。
 * port 传 0 = 随机端口；传固定端口用于「先关后开」模拟代理恢复。
 * 测试替身约定：CONNECT 目标 host 只用于断言中继是否把请求送上游
 * （经上游用例用公网保留地址 203.0.113.1，绕开 isDirectHost 内网直连判定）；
 * 真实目标服务都在本机 127.0.0.1，回连统一重写到这里。
 */
async function startFakeUpstream(port = 0): Promise<FakeUpstream> {
	const state: FakeUpstream = {
		server: null as unknown as Server,
		port: 0,
		connectRequests: [],
		attempts: 0,
		close: () => Promise.resolve(),
	};
	const server = createServer((client) => {
		state.attempts++;
		let buf = Buffer.alloc(0);
		const onData = (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			const end = buf.indexOf("\r\n\r\n");
			if (end === -1) return;
			client.off("data", onData);
			const headerText = buf.slice(0, end).toString("latin1");
			state.connectRequests.push(headerText);
			const m = headerText.match(/^CONNECT\s+(\S+):(\d+)\s/i);
			if (!m) {
				client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
				return;
			}
			const target = new Socket();
			target.connect(Number(m[2]), "127.0.0.1", () => {
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				const rest = buf.slice(end + 4);
				if (rest.length) target.write(rest);
				client.pipe(target).pipe(client);
			});
			target.on("error", () => client.destroy());
		};
		client.on("data", onData);
		client.on("error", () => {});
	});
	await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
	state.server = server;
	state.port = (server.address() as AddressInfo).port;
	state.close = () => new Promise<void>((r) => server.close(() => r()));
	cleanups.push(state.close);
	return state;
}

/** 挂起型上游：接受 TCP 连接但从不应答 CONNECT（模拟代理进程活着但出口卡死） */
async function startHangingUpstream(): Promise<{
	port: number;
	attempts: () => number;
}> {
	let n = 0;
	const socks: Socket[] = [];
	const server = createServer((sock) => {
		n++;
		socks.push(sock);
		sock.on("error", () => {});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	cleanups.push(async () => {
		for (const s of socks) s.destroy();
		await new Promise<void>((r) => server.close(() => r()));
	});
	return { port, attempts: () => n };
}

/** 向中继发 CONNECT，返回 { statusLine, socket }（已建立隧道）。timeoutMs 兜底防止挂起。 */
function connectViaRelay(
	relayPort: number,
	targetHost: string,
	targetPort: number,
	timeoutMs = 5000,
): Promise<{ statusLine: string; socket: Socket }> {
	return new Promise((resolve, reject) => {
		const socket = new Socket();
		let buf = Buffer.alloc(0);
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`connectViaRelay timeout ${timeoutMs}ms`));
		}, timeoutMs);
		socket.connect(relayPort, "127.0.0.1", () => {
			socket.write(
				`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`,
			);
		});
		const onData = (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			const end = buf.indexOf("\r\n\r\n");
			if (end === -1) return;
			clearTimeout(timer);
			socket.off("data", onData);
			const statusLine = buf.slice(0, end).toString("latin1").split("\r\n")[0];
			resolve({ statusLine, socket });
		};
		socket.on("data", onData);
		socket.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
	});
}

/**
 * 等服务端断开（close）或出错（error），带兜底超时——Bun 下对端 destroy 时
 * 个别时序可能只触发其一；兜底后由调用方按已收到的字节断言。
 */
function waitSocketGone(socket: Socket, timeoutMs = 1500): Promise<void> {
	return new Promise((resolve) => {
		let settled = false;
		const done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(done, timeoutMs);
		socket.once("close", done);
		socket.once("error", done);
	});
}

/** 隧道上发 data 并等回显 */
function echo(socket: Socket, data: string): Promise<string> {
	return new Promise((resolve, reject) => {
		socket.once("data", (chunk) => resolve(chunk.toString()));
		socket.once("error", reject);
		socket.write(data);
	});
}

/**
 * 以 absolute-form 向中继发普通 HTTP GET（模拟 fetch 经代理访问 http:// 目标），
 * 返回 `HTTP <status> <body>`。用原始 socket 而非 node:http 客户端——全量测试
 * 同进程跑 100+ 文件时 Bun 的 node:http 客户端行为会被其他文件污染（真实复现），
 * 原始 TCP 不受全局状态影响。按 Content-Length 收齐 body 即 resolve，不等连接关闭。
 */
function rawHttpGet(relayPort: number, absoluteUrl: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = new Socket();
		let buf = Buffer.alloc(0);
		let expected = -1; // 头部结束位置 + Content-Length
		const onData = (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			const headEnd = buf.indexOf("\r\n\r\n");
			if (headEnd === -1) return;
			if (expected === -1) {
				const head = buf.slice(0, headEnd).toString("latin1");
				const m = head.match(/content-length:\s*(\d+)/i);
				// 无 Content-Length（如 502 直接 end）：头部收齐即算完
				expected = m ? headEnd + 4 + Number(m[1]) : headEnd + 4;
			}
			if (buf.length >= expected) {
				socket.off("data", onData);
				const statusLine = buf.slice(0, buf.indexOf("\r\n")).toString("latin1");
				const body = buf.slice(headEnd + 4, expected).toString("utf8");
				socket.destroy();
				resolve(`${statusLine} ${body}`);
			}
		};
		socket.connect(relayPort, "127.0.0.1", () => {
			socket.write(
				`GET ${absoluteUrl} HTTP/1.1\r\nHost: ${new URL(absoluteUrl).host}\r\n\r\n`,
			);
		});
		socket.on("data", onData);
		socket.on("error", reject);
	});
}

describe("ProxyRelay", () => {
	test("上游可用 → CONNECT 经上游建隧道，数据正常往返", async () => {
		const target = await startTarget();
		const upstream = await startFakeUpstream();
		const relay = new ProxyRelay({
			upstream: `http://127.0.0.1:${upstream.port}`,
		});
		await relay.start();
		cleanups.push(() => relay.close());

		// 公网保留地址：isDirectHost=false → 经上游
		const { statusLine, socket } = await connectViaRelay(
			relay.port,
			"203.0.113.1",
			target.port,
		);
		expect(statusLine).toContain("200");
		expect(await echo(socket, "ping")).toBe("ping");
		expect(upstream.connectRequests.length).toBe(1);
		expect(upstream.connectRequests[0]).toContain(
			`CONNECT 203.0.113.1:${target.port}`,
		);
		socket.destroy();
	});

	test("上游带 user:pass → CONNECT 注入 Proxy-Authorization", async () => {
		const target = await startTarget();
		const upstream = await startFakeUpstream();
		const relay = new ProxyRelay({
			upstream: `http://alice:s3cret@127.0.0.1:${upstream.port}`,
		});
		await relay.start();
		cleanups.push(() => relay.close());

		const { socket } = await connectViaRelay(
			relay.port,
			"203.0.113.1",
			target.port,
		);
		expect(await echo(socket, "ping")).toBe("ping");
		const expected = `Basic ${Buffer.from("alice:s3cret").toString("base64")}`;
		expect(upstream.connectRequests[0]).toContain(
			`Proxy-Authorization: ${expected}`,
		);
		socket.destroy();
	});

	test("上游端口无监听：回环目标直连不受影响", async () => {
		const target = await startTarget();
		// 起一个上游再立刻关掉，拿到一个确定无监听的端口
		const dead = await startFakeUpstream();
		const deadPort = dead.port;
		await dead.close();

		const relay = new ProxyRelay({
			upstream: `http://127.0.0.1:${deadPort}`,
			connectTimeoutMs: 500,
		});
		await relay.start();
		cleanups.push(() => relay.close());

		// 回环目标被 isDirectHost 判定直连，根本不经上游——死上游不影响本机请求
		const { statusLine, socket } = await connectViaRelay(
			relay.port,
			"127.0.0.1",
			target.port,
		);
		expect(statusLine).toContain("200");
		expect(await echo(socket, "ping")).toBe("ping");
		socket.destroy();
	});

		test("上游连接超时：直接 502，且每条请求都会重新试探上游（无冷却）", async () => {
		const target = await startTarget();
		// 挂起型上游：接受 TCP 但从不应答 CONNECT（模拟代理进程活着但出口卡死）
		const hanging = await startHangingUpstream();

		const relay = new ProxyRelay({
			upstream: `http://127.0.0.1:${hanging.port}`,
			connectTimeoutMs: 200,
		});
		await relay.start();
		cleanups.push(() => relay.close());

		// 第一次：公网目标 → 上游不应答 CONNECT → 超时 → 直接 502（不回退直连）
		const first = await connectViaRelay(relay.port, "203.0.113.1", target.port);
		expect(first.statusLine).toContain("502");
		first.socket.destroy();
		expect(hanging.attempts()).toBe(1);

		// 没有冷却：第二条仍然真的去试上游（代价是再等一次超时），
		// 这样代理软件恢复后下一条就能立刻接上，不用干等
		const second = await connectViaRelay(relay.port, "203.0.113.1", target.port);
		expect(second.statusLine).toContain("502");
		second.socket.destroy();
		expect(hanging.attempts()).toBe(2);

		// 上游换成健康假代理：setUpstream 立即应用（保存设置契约，同步生效），
		// 下一条立刻成功（无冷却：每条请求都真试上游）
		const alive = await startFakeUpstream();
		relay.setUpstream(`http://127.0.0.1:${alive.port}`);
		const third = await connectViaRelay(relay.port, "203.0.113.1", target.port);
		expect(await echo(third.socket, "c")).toBe("c");
		third.socket.destroy();
		expect(alive.connectRequests.length).toBe(1);
	});

	test("端口无监听（ECONNREFUSED）：代理恢复后下一条请求立刻成功", async () => {
		const target = await startTarget();
		// 先占一个端口再释放，拿到确定无监听的端口，后续可在同一端口「复活」
		const dead = await startFakeUpstream();
		const port = dead.port;
		await dead.close();

		const relay = new ProxyRelay({
			upstream: `http://127.0.0.1:${port}`,
			connectTimeoutMs: 500,
		});
		await relay.start();
		cleanups.push(() => relay.close());

		// 第一次：端口拒绝 → 直接 502
		const first = await connectViaRelay(relay.port, "203.0.113.1", target.port);
		expect(first.statusLine).toContain("502");
		first.socket.destroy();

		// 代理软件重新打开（同端口复活）：下一条立刻走回上游
		const alive = await startFakeUpstream(port);
		const second = await connectViaRelay(relay.port, "203.0.113.1", target.port);
		expect(await echo(second.socket, "c")).toBe("c");
		second.socket.destroy();
		expect(alive.connectRequests.length).toBe(1);
	});

	test("无上游（upstream 空）→ 直接直连", async () => {
		const target = await startTarget();
		const relay = new ProxyRelay({ upstream: "" });
		await relay.start();
		cleanups.push(() => relay.close());

		const { statusLine, socket } = await connectViaRelay(
			relay.port,
			"127.0.0.1",
			target.port,
		);
		expect(statusLine).toContain("200");
		expect(await echo(socket, "ping")).toBe("ping");
		socket.destroy();
	});

	test('setUpstream("") 切直连：模拟用户关闭代理后存量进程继续可用', async () => {
		const target = await startTarget();
		const upstream = await startFakeUpstream();
		const relay = new ProxyRelay({
			upstream: `http://127.0.0.1:${upstream.port}`,
		});
		await relay.start();
		cleanups.push(() => relay.close());

		// 关闭代理前：公网目标经上游
		const before = await connectViaRelay(relay.port, "203.0.113.1", target.port);
		expect(await echo(before.socket, "x")).toBe("x");
		before.socket.destroy();
		expect(upstream.connectRequests.length).toBe(1);

		// 用户关闭代理 → 清上游 → 后续回环请求直连（不再碰上游）
		relay.setUpstream("");
		const after = await connectViaRelay(relay.port, "127.0.0.1", target.port);
		expect(await echo(after.socket, "y")).toBe("y");
		after.socket.destroy();
		expect(upstream.connectRequests.length).toBe(1);
	});

	test("目标不可达 → 502", async () => {
		const relay = new ProxyRelay({ upstream: "" });
		await relay.start();
		cleanups.push(() => relay.close());

		// 1 端口几乎不可能有监听
		const { statusLine, socket } = await connectViaRelay(
			relay.port,
			"127.0.0.1",
			1,
		);
		expect(statusLine).toContain("502");
		socket.destroy();
	});

	test("隧道已建立后目标 RST：只断开连接，不往隧道注入 502 明文（避免客户端 TLS 报 EPROTO）", async () => {
		// 目标：收到数据回 "WORLD"，随后 RST（模拟对端连接被重置）
		const server = createServer((sock) => {
			sock.on("error", () => {});
			sock.once("data", () => {
				sock.write("WORLD");
				setTimeout(() => sock.resetAndDestroy(), 20);
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const targetPort = (server.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

		const relay = new ProxyRelay({ upstream: "" });
		await relay.start();
		cleanups.push(() => relay.close());

		const { statusLine, socket } = await connectViaRelay(
			relay.port,
			"127.0.0.1",
			targetPort,
		);
		expect(statusLine).toContain("200");

		const chunks: string[] = [];
		socket.on("data", (d: Buffer) => chunks.push(d.toString("latin1")));
		socket.on("error", () => {});
		socket.write("ping");
		await waitSocketGone(socket);

		const all = chunks.join("");
		expect(all).toContain("WORLD");
		// 隧道建立（200 已回）后目标再出错，只能断开连接；
		// 若往隧道里写 HTTP 502 明文，TLS 客户端会把它当非法 TLS 记录 →
		// Bun 报 EPROTO「The TLS handshake failed...」且不可重试，整轮对话失败。
		expect(all).not.toContain("HTTP/1.1");
		expect(all).not.toContain("502");
	});

	test("普通 HTTP GET（absolute-form）：无上游直连，目标收到 origin-form", async () => {
		// 目标是 HTTP 服务，记录请求行
		let seenUrl = "";
		const httpTarget = httpCreateServer((req, res) => {
			seenUrl = req.url ?? "";
			res.end("ok-direct");
		});
		await new Promise<void>((r) => httpTarget.listen(0, "127.0.0.1", r));
		const tPort = (httpTarget.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((r) => httpTarget.close(() => r())));

		const relay = new ProxyRelay({ upstream: "" });
		await relay.start();
		cleanups.push(() => relay.close());

		// 代理语义：客户端向中继发 absolute-form 请求
		const raw = await rawHttpGet(
			relay.port,
			`http://127.0.0.1:${tPort}/api/chat?q=1`,
		);
		expect(raw).toContain("200");
		expect(raw).toContain("ok-direct");
		expect(seenUrl).toBe("/api/chat?q=1");
	});

	test("普通 HTTP GET（absolute-form）：经上游转发并保持 absolute-form + 鉴权头", async () => {
		// 上游是 HTTP 服务：记录请求行与 proxy-authorization，直接回 200
		let seenUrl = "";
		let seenAuth = "";
		const fakeHttpUpstream = httpCreateServer((req, res) => {
			seenUrl = req.url ?? "";
			seenAuth = String(req.headers["proxy-authorization"] ?? "");
			res.end("ok-upstream");
		});
		await new Promise<void>((r) => fakeHttpUpstream.listen(0, "127.0.0.1", r));
		const uPort = (fakeHttpUpstream.address() as AddressInfo).port;
		cleanups.push(
			() => new Promise<void>((r) => fakeHttpUpstream.close(() => r())),
		);

		const relay = new ProxyRelay({
			upstream: `http://alice:s3cret@127.0.0.1:${uPort}`,
		});
		await relay.start();
		cleanups.push(() => relay.close());

		const raw = await rawHttpGet(
			relay.port,
			"http://example.com:8080/api/chat?q=1",
		);
		expect(raw).toContain("ok-upstream");
		expect(seenUrl).toBe("http://example.com:8080/api/chat?q=1");
		expect(seenAuth).toBe(
			`Basic ${Buffer.from("alice:s3cret").toString("base64")}`,
		);
	});

	test("普通 HTTP 转发：响应已开始后目标 RST，不往响应体注入 502 明文", async () => {
		// 目标：先回响应头 + 部分 body，随后 RST（模拟对端连接被重置）
		const targetServer = createServer((sock) => {
			sock.on("error", () => {});
			sock.once("data", () => {
				sock.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial-");
				setTimeout(() => sock.resetAndDestroy(), 20);
			});
		});
		await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
		const tPort = (targetServer.address() as AddressInfo).port;
		cleanups.push(
			() => new Promise<void>((r) => targetServer.close(() => r())),
		);

		const relay = new ProxyRelay({ upstream: "" });
		await relay.start();
		cleanups.push(() => relay.close());

		const socket = new Socket();
		const chunks: Buffer[] = [];
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("forwardPlain raw socket connect timeout")),
				5000,
			);
			socket.on("connect", () => {
				clearTimeout(timer);
				resolve();
				socket.write(
					`GET http://127.0.0.1:${tPort}/api HTTP/1.1\r\nHost: 127.0.0.1:${tPort}\r\n\r\n`,
				);
			});
			socket.on("data", (d: Buffer) => chunks.push(d));
			socket.on("error", () => {});
			socket.connect(relay.port, "127.0.0.1");
		});
		await waitSocketGone(socket);

		const all = Buffer.concat(chunks).toString("latin1");
		expect(all).toContain("200 OK");
		expect(all).toContain("partial-");
		// 响应已开始回传：后续目标出错只应断开连接，不能把 502 状态行拼进响应体
		expect(all).not.toContain("502 Bad Gateway");
	});

	test("普通 HTTP 转发：上游端口无监听（代理软件被关）→ 直接 502，不回退直连", async () => {
		// 起一个上游再立刻关掉，拿到一个确定无监听的端口（复现死端口 53517）
		const dead = await startFakeUpstream();
		const deadPort = dead.port;
		await dead.close();

		const logs: string[] = [];
		const relay = new ProxyRelay({
			upstream: `http://127.0.0.1:${deadPort}`,
			connectTimeoutMs: 500,
			logger: (line) => logs.push(line),
		});
		await relay.start();
		cleanups.push(() => relay.close());

		// 公网目标（不能是回环/内网，否则 isDirectHost 会直接直连）
		const raw = await rawHttpGet(relay.port, "http://203.0.113.1:8099/api");
		expect(raw).toContain("502");
		// 关键断言：没有发生「上游→直连」的重发（旧行为会多一行 upstream→direct）
		expect(logs.some((l) => l.includes("upstream→direct"))).toBe(false);
		expect(logs.some((l) => l.includes("via=upstream result=fail"))).toBe(true);
	});

	test("普通 HTTP 转发：回环目标（127.0.0.1）不送上上游，始终直连", async () => {
		// 本地 HTTP 服务（模拟 127.0.0.1:9778 的 bridge）
		const httpTarget = httpCreateServer((_req, res) => res.end("ok-bridge"));
		await new Promise<void>((r) => httpTarget.listen(0, "127.0.0.1", r));
		const tPort = (httpTarget.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((r) => httpTarget.close(() => r())));

		// 上游在线且会记录请求——回环请求不应到达它
		let upstreamHits = 0;
		const fakeHttpUpstream = httpCreateServer((_req, res) => {
			upstreamHits++;
			res.end("ok-upstream");
		});
		await new Promise<void>((r) => fakeHttpUpstream.listen(0, "127.0.0.1", r));
		const uPort = (fakeHttpUpstream.address() as AddressInfo).port;
		cleanups.push(
			() => new Promise<void>((r) => fakeHttpUpstream.close(() => r())),
		);

		const relay = new ProxyRelay({
			upstream: `http://127.0.0.1:${uPort}`,
		});
		await relay.start();
		cleanups.push(() => relay.close());

		const raw = await rawHttpGet(
			relay.port,
			`http://127.0.0.1:${tPort}/bridge/tool`,
		);
		expect(raw).toContain("200");
		expect(raw).toContain("ok-bridge");
		expect(upstreamHits).toBe(0);
	});

	test("CONNECT 隧道：内网目标（localhost）不送上上游，始终直连", async () => {
		const target = await startTarget();
		const upstream = await startFakeUpstream();

		const relay = new ProxyRelay({
			upstream: `http://127.0.0.1:${upstream.port}`,
		});
		await relay.start();
		cleanups.push(() => relay.close());

		// localhost 是内网判定的一种：隧道应直接建立，上游零记录
		const { statusLine, socket } = await connectViaRelay(
			relay.port,
			"localhost",
			target.port,
		);
		expect(statusLine).toContain("200");
		socket.write("ping");
		const echoed = await new Promise<string>((r) =>
			socket.once("data", (d) => r(d.toString())),
		);
		expect(echoed).toBe("ping");
		socket.destroy();
		expect(upstream.attempts).toBe(0);
	});
});

describe("isDirectHost 内网/回环判定", () => {
	test("回环与内网地址 → 直连", () => {
		for (const h of [
			"localhost",
			"127.0.0.1",
			"127.0.0.2",
			"::1",
			"[::1]",
			"10.0.0.1",
			"10.255.255.254",
			"172.16.0.1",
			"172.31.255.254",
			"192.168.1.1",
			"169.254.0.1",
			"nas.local",
			"git.internal",
			"fd00::1",
			"fe80::1",
		]) {
			expect(isDirectHost(h)).toBe(true);
		}
	});

	test("公网地址与形似内网的域名 → 走上游", () => {
		for (const h of [
			"example.com",
			"api.deepseek.com",
			"8.8.8.8",
			"172.15.0.1",
			"172.32.0.1",
			"192.167.1.1",
			"10.example.com",
			"192.168.example.com",
			"mylocal.com",
		]) {
			expect(isDirectHost(h)).toBe(false);
		}
	});
});
