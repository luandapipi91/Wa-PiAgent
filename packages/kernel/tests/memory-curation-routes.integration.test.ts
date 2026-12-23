// 记忆整理 REST 接口集成（任务 9）：启动完整 kernel 后走真实 HTTP 验证——
// status 默认态与只读提示词、pause 持久化、model 设置读回、DELETE 拒绝（内置不可删）、
// docs/notes 写读、timeline 只读、run/runs/revisions/rollback 通路、提示词无修改接口。
//
// 必须在任何 kernel/shared 代码 import 之前设置 WA_PI_DIR（shared/constants 模块加载时读 env）。
// 本文件启动完整 kernel → 已登记在 scripts/test.ts 的 INTEGRATION_TESTS，单独进程跑。
import { test, expect, afterAll } from "bun:test";
import { rm } from "node:fs/promises";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// 保存原始 env：startKernel 会改 process.env（WA_PI_DIR / 代理），不恢复会污染同 worker
const ORIG_ENV = {
	WA_PI_DIR: process.env.WA_PI_DIR,
	HTTP_PROXY: process.env.HTTP_PROXY,
	HTTPS_PROXY: process.env.HTTPS_PROXY,
	http_proxy: process.env.http_proxy,
	https_proxy: process.env.https_proxy,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	PI_EXPERIMENTAL: process.env.PI_EXPERIMENTAL,
};

const TMP_ROOT = mkdtempSync(join(tmpdir(), "wa-pi-curation-it-"));
// 项目 cwd 用独立真实目录（不落 WA_PI_DIR 下，避免被归一进默认工作区身份）
const PROJECT_CWD = mkdtempSync(join(tmpdir(), "wa-pi-curation-it-proj-"));
mkdirSync(join(TMP_ROOT, "memories", "global"), { recursive: true });
writeFileSync(
	join(TMP_ROOT, "projects.json"),
	JSON.stringify({
		projects: [
			{ id: "proj-it-1", name: "演示项目", cwd: PROJECT_CWD, createdAt: Date.now() },
		],
		sessions: [],
	}),
	"utf8",
);

process.env.WA_PI_DIR = TMP_ROOT;

const { startKernel } = await import("../src/index");

/** 取空闲端口，避免与运行中的 wa-pi（9776）冲突 */
function getFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.unref();
		s.on("error", reject);
		s.listen(0, () => {
			const addr = s.address();
			if (addr && typeof addr === "object") {
				const p = addr.port;
				s.close(() => resolve(p));
			} else {
				s.close();
				reject(new Error("无法获取空闲端口"));
			}
		});
	});
}

let stopHandle: (() => Promise<void>) | null = null;
const BASE = `http://127.0.0.1:__PORT__/api/memories`;

const post = (url: string, body?: unknown) =>
	fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
const put = (url: string, body: unknown) =>
	fetch(url, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

afterAll(async () => {
	try {
		if (stopHandle) await stopHandle();
	} catch {
		/* 忽略关闭失败 */
	}
	process.env.WA_PI_DIR = ORIG_ENV.WA_PI_DIR ?? "";
	process.env.HTTP_PROXY = ORIG_ENV.HTTP_PROXY ?? "";
	process.env.HTTPS_PROXY = ORIG_ENV.HTTPS_PROXY ?? "";
	process.env.http_proxy = ORIG_ENV.http_proxy ?? "";
	process.env.https_proxy = ORIG_ENV.https_proxy ?? "";
	process.env.PI_CODING_AGENT_DIR = ORIG_ENV.PI_CODING_AGENT_DIR ?? "";
	process.env.PI_EXPERIMENTAL = ORIG_ENV.PI_EXPERIMENTAL ?? "";
	await rm(PROJECT_CWD, { recursive: true, force: true }).catch(() => {});
	await rm(TMP_ROOT, { recursive: true, force: true }).catch(() => {}); // 清理尽力而为（Windows 句柄延迟）
});

test("记忆整理 REST 全链路：status/pause/model/删除拒绝/notes 写读/timeline/run/只读提示词", async () => {
	const port = await getFreePort();
	const base = BASE.replace("__PORT__", String(port));
	const started = await startKernel({ port });
	stopHandle = started.stop;
	expect(typeof started.stop).toBe("function");

	const status = async () => {
		const res = await fetch(`${base}/curation/status`);
		expect(res.status).toBe(200);
		return (await res.json()) as any;
	};

	// ① 默认态：paused=false + 只读提示词文本（version/extraction/consolidation）
	let st = await status();
	expect(st.type).toBe("memory:curation:status:get");
	expect(st.status.paused).toBe(false);
	expect(st.status.prompts.version.length).toBeGreaterThan(0);
	expect(st.status.prompts.extraction.length).toBeGreaterThan(50);
	expect(st.status.prompts.consolidation.length).toBeGreaterThan(50);

	// ② pause 持久化：置 true → 再读仍 true
	let res = await post(`${base}/curation/pause`, { paused: true });
	expect(res.status).toBe(200);
	st = await status();
	expect(st.status.paused).toBe(true);

	// ③ model 设置/读回/清空
	res = await put(`${base}/curation/model`, { model: "prov-it/m1" });
	expect(res.status).toBe(200);
	st = await status();
	expect(st.status.model).toBe("prov-it/m1");
	res = await put(`${base}/curation/model`, { model: null });
	expect(res.status).toBe(200);
	st = await status();
	expect(st.status.model).toBeNull();

	// ④ 删除内置任务：明确拒绝（405 + code），任务仍在（status 仍可读、状态未被动）
	const del = await fetch(`${base}/curation`, { method: "DELETE" });
	expect(del.status).toBe(405);
	const delBody = (await del.json()) as any;
	expect(delBody.code).toBe("memory.curation.builtinUndeletable");
	st = await status();
	expect(st.status.paused).toBe(true);
	// 子路径删除同样拒绝
	const delChild = await fetch(`${base}/curation/runs`, { method: "DELETE" });
	expect(delChild.status).toBe(405);

	// ⑤ docs/notes 写读：全局备注 + 项目备注；不可解析项目 → 400
	res = await put(`${base}/docs/notes`, {
		scope: "global",
		content: "用户偏好 bun 测试",
	});
	expect(res.status).toBe(200);
	res = await put(`${base}/docs/notes`, {
		scope: "project",
		projectId: "proj-it-1",
		content: "项目备注甲",
	});
	expect(res.status).toBe(200);
	const badNotes = await put(`${base}/docs/notes`, {
		scope: "project",
		projectId: "ghost-project",
		content: "x",
	});
	expect(badNotes.status).toBe(400);
	const docsRes = await fetch(`${base}/docs?projectId=proj-it-1`);
	expect(docsRes.status).toBe(200);
	const docs = (await docsRes.json()) as any;
	expect(docs.type).toBe("memory:docs:get");
	expect(docs.docs.global.notes).toBe("用户偏好 bun 测试");
	expect(typeof docs.docs.global.profile).toBe("string");
	expect(docs.docs.project?.notes).toBe("项目备注甲");
	// 不带 projectId：project 段为 null
	const docsNoProj = await (await fetch(`${base}/docs`)).json();
	expect(docsNoProj.docs.project).toBeNull();

	// ⑥ timeline 只读：空库也 200（原料会话摘要 + 旧 execution 行）
	const tlRes = await fetch(`${base}/timeline?projectId=proj-it-1&limit=10&offset=0`);
	expect(tlRes.status).toBe(200);
	const tl = (await tlRes.json()) as any;
	expect(tl.type).toBe("memory:timeline:list");
	expect(Array.isArray(tl.items)).toBe(true);
	expect(tl.hasMore).toBe(false);

	// ⑦ run + runs：无候选（空库）→ manual 运行快速完成（无 provider 时 failed 落库也算通路）
	const runRes = await post(`${base}/curation/run`);
	expect(runRes.status).toBe(200);
	const runBody = (await runRes.json()) as any;
	expect(runBody.type).toBe("memory:curation:run");
	expect(typeof runBody.run.id).toBe("string");
	expect(runBody.run.trigger).toBe("manual");
	expect(["ok", "failed", "held", "skipped"]).toContain(runBody.run.status);
	const runsRes = await fetch(`${base}/curation/runs?limit=5`);
	expect(runsRes.status).toBe(200);
	const runs = (await runsRes.json()) as any;
	expect(runs.type).toBe("memory:curation:runs:list");
	expect(runs.runs.length).toBeGreaterThanOrEqual(1);
	expect(runs.runs[0].trigger).toBe("manual");

	// ⑧ revisions 列表 + 回滚不存在 id → 400（修订不存在）
	const revsRes = await fetch(`${base}/curation/revisions`);
	expect(revsRes.status).toBe(200);
	const revs = (await revsRes.json()) as any;
	expect(revs.type).toBe("memory:curation:revisions:list");
	expect(Array.isArray(revs.revisions)).toBe(true);
	const rb = await post(`${base}/curation/revisions/no-such-id/rollback`);
	expect(rb.status).toBeGreaterThanOrEqual(400);

	// ⑨ 只读提示词没有修改接口：PUT/POST 提示词路径 404/405 且内容不变
	const promptsBefore = st.status.prompts;
	const putP = await put(`${base}/curation/prompts`, { extraction: "hack" });
	expect([404, 405]).toContain(putP.status);
	const postP = await post(`${base}/curation/prompts`, {
		consolidation: "hack",
	});
	expect([404, 405]).toContain(postP.status);
	st = await status();
	expect(st.status.prompts).toEqual(promptsBefore);

	// ⑩ 恢复默认态（暂停置回 false，避免影响同进程后续断言语义）
	res = await post(`${base}/curation/pause`, { paused: false });
	expect(res.status).toBe(200);
}, 60000);
