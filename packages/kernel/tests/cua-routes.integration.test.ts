// 内置「自动化控制」扩展 REST 接口集成测试（第三层：真实 HTTP + 真实 WSServer）
//
// 覆盖：
//   GET  /api/extensions                  → 列表含 @wa-pi/cua（source=local、enabled）
//   GET  /api/extensions/cua              → installed 状态
//   POST /api/extensions/uninstall        → 写卸载标记、列表移除
//   POST /api/extensions/cua/reinstall    → 写回 packages、清除标记
//
// 结构照抄 provider-routes.integration.test.ts：进程内 startKernel，监听自由端口。
import { test, expect, afterAll } from "bun:test";
import { createServer } from "node:net";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readLanguage } from "../src/cua.extension";

const ORIG_ENV = {
	WA_PI_DIR: process.env.WA_PI_DIR,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	HTTP_PROXY: process.env.HTTP_PROXY,
	HTTPS_PROXY: process.env.HTTPS_PROXY,
	http_proxy: process.env.http_proxy,
	https_proxy: process.env.https_proxy,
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

const ready = (async () => {
	const port = await getFreePort();
	kernel = await startKernel({ port });
	base = `http://127.0.0.1:${kernel.port}`;
})();

afterAll(async () => {
	await ready.catch(() => {});
	await kernel?.stop?.();
	for (const [k, v] of Object.entries(ORIG_ENV)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

const CUA = "@wa-pi/cua";

test("GET /api/extensions 列出 @wa-pi/cua（source=local、enabled）", async () => {
	await ready;
	const res = await fetch(`${base}/api/extensions`);
	expect(res.status).toBe(200);
	const data = (await res.json()) as {
		packages: Array<Record<string, unknown>>;
	};
	const pkg = data.packages.find((p) => p.name === CUA);
	expect(pkg).toMatchObject({ source: "local", enabled: true });
});

test("卸载 → 写卸载标记、列表移除、installed:false；重装 → 恢复", async () => {
	await ready;
	expect(
		((await (await fetch(`${base}/api/extensions/cua`)).json()) as { installed: boolean })
			.installed,
	).toBe(true);

	const un = await fetch(`${base}/api/extensions/uninstall`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: CUA }),
	});
	expect(un.ok).toBe(true);
	expect(existsSync(join(process.env.WA_PI_DIR!, ".wa-pi-uninstalled-cua"))).toBe(true);
	expect(
		((await (await fetch(`${base}/api/extensions/cua`)).json()) as { installed: boolean })
			.installed,
	).toBe(false);

	const re = await fetch(`${base}/api/extensions/cua/reinstall`, { method: "POST" });
	expect(await re.json()).toMatchObject({ ok: true, installed: true });
	const list = (await (await fetch(`${base}/api/extensions`)).json()) as {
		packages: Array<{ name: string }>;
	};
	expect(list.packages.some((p) => p.name === CUA)).toBe(true);
});

test("PUT /api/settings/language 写入 settings.json，扩展按同一文件读到新语言（en ↔ zh）", async () => {
	await ready;
	const put = (language: string) =>
		fetch(`${base}/api/settings/language`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ language }),
		});
	const res = await put("en");
	expect(res.ok).toBe(true);
	expect(await res.json()).toEqual({ language: "en" });
	expect(readLanguage(process.env.WA_PI_DIR!)).toBe("en");
	const back = await put("zh");
	expect(back.ok).toBe(true);
	expect(readLanguage(process.env.WA_PI_DIR!)).toBe("zh");
});
