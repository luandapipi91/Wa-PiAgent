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
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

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
const { CURATION_PROMPT_VERSION } = await import("../src/memory/curation/prompts");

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

	// ① 默认态：paused=false + 只读摘要提示词文本（version/summary）
	let st = await status();
	expect(st.type).toBe("memory:curation:status:get");
	expect(st.status.paused).toBe(false);
	expect(st.status.prompts.version.length).toBeGreaterThan(0);
	expect(Object.keys(st.status.prompts).sort()).toEqual(["summary", "version"]);
	expect(st.status.prompts.summary.length).toBeGreaterThan(50);

	// ② pause 持久化：置 true → 再读仍 true
	let res = await post(`${base}/curation/pause`, { paused: true });
	expect(res.status).toBe(200);
	st = await status();
	expect(st.status.paused).toBe(true);

	// ③ model 设置/读回；清空（null）被拒绝：模型必选，不再有「跟随默认」
	res = await put(`${base}/curation/model`, { model: "prov-it/m1" });
	expect(res.status).toBe(200);
	st = await status();
	expect(st.status.model).toBe("prov-it/m1");
	res = await put(`${base}/curation/model`, { model: null });
	expect(res.status).toBe(400);
	expect(((await res.json()) as any).code).toBe("memory.curation.modelRequired");
	st = await status();
	expect(st.status.model).toBe("prov-it/m1");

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
	// 2026-12-23：备注超过 800 字符 → 400 memory.notes.tooLong，不落库（800 恰好可过）
	const tooLong = await put(`${base}/docs/notes`, { scope: "global", content: "字".repeat(801) });
	expect(tooLong.status).toBe(400);
	const tooLongBody = (await tooLong.json()) as any;
	expect(tooLongBody.error?.code ?? tooLongBody.code).toBe("memory.notes.tooLong");
	const justFit = await put(`${base}/docs/notes`, { scope: "global", content: "字".repeat(800) });
	expect(justFit.status).toBe(200);
	// 恢复成短备注，避免影响后续 docs 断言
	res = await put(`${base}/docs/notes`, { scope: "global", content: "用户偏好 bun 测试" });
	expect(res.status).toBe(200);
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

	// ⑦ run + runs：种 2 条窗口内 profile 条目 → 无可用模型 → 本次运行 failed，detail.failed[0].docKey = global:profile
	const IT_ENTRY_NOW = Date.now();
	const IT_E1_TS = IT_ENTRY_NOW - 1000;
	const IT_E2_TS = IT_ENTRY_NOW - 500;
	{
		const wdb = new DatabaseSync(join(TMP_ROOT, "memories.db"));
		wdb.exec("PRAGMA busy_timeout = 5000");
		const ins = wdb.prepare(
			`INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags, source, created_at, updated_at, origin, locked)
			 VALUES (?, 'profile', 'user', 'global', NULL, ?, ?, '[]', 'agent', ?, ?, 'auto', 0)`,
		);
		ins.run("it-e1", "集成测试零散画像一", "画像一", IT_E1_TS, IT_E1_TS);
		ins.run("it-e2", "集成测试零散画像二", "画像二", IT_E2_TS, IT_E2_TS);
		wdb.close();
	}
	const runRes = await post(`${base}/curation/run`);
	expect(runRes.status).toBe(200);
	const runBody = (await runRes.json()) as any;
	expect(runBody.type).toBe("memory:curation:run");
	expect(typeof runBody.run.id).toBe("string");
	expect(runBody.run.trigger).toBe("manual");
	expect(runBody.run.status).toBe("failed");
	expect(runBody.run.detail.failed[0].docKey).toBe("global:profile");
	const runsRes = await fetch(`${base}/curation/runs?limit=5`);
	expect(runsRes.status).toBe(200);
	const runs = (await runsRes.json()) as any;
	expect(runs.type).toBe("memory:curation:runs:list");
	expect(runs.runs.length).toBeGreaterThanOrEqual(1);
	expect(runs.runs[0].trigger).toBe("manual");
	// 2026-12-23：每条运行记录都带 detail 字段（null = 无产出 / 旧记录；对象 = 产出明细）
	expect("detail" in runs.runs[0]).toBe(true);
	expect(Array.isArray(runs.runs[0].detail.summaries)).toBe(true);
	expect(Array.isArray(runs.runs[0].detail.failed)).toBe(true);
	expect(Array.isArray(runs.runs[0].detail.windowEmpty)).toBe(true);
	expect(Array.isArray(runs.runs[0].detail.skipped)).toBe(true);

	// ⑦' 指定生成组：group=global 只跑全局组（无可用模型 → failed 仍只含 global:profile）；
	//     group=project+projectId 只跑该项目组（暂无条目/旧摘要 → ok 无产出）；不存在项目 → 400
	const runGlobalRes = await post(`${base}/curation/run`, { group: "global" });
	expect(runGlobalRes.status).toBe(200);
	const runGlobalBody = (await runGlobalRes.json()) as any;
	expect(runGlobalBody.run.status).toBe("failed");
	expect(runGlobalBody.run.detail.failed.map((f: any) => f.docKey)).toEqual(["global:profile"]);
	expect(runGlobalBody.run.detail.summaries).toEqual([]);

	const runProjRes = await post(`${base}/curation/run`, { group: "project", projectId: "proj-it-1" });
	expect(runProjRes.status).toBe(200);
	const runProjBody = (await runProjRes.json()) as any;
	expect(runProjBody.run.status).toBe("ok");
	expect(runProjBody.run.detail.summaries).toEqual([]);
	expect(runProjBody.run.detail.failed).toEqual([]);

	const runGhostRes = await post(`${base}/curation/run`, { group: "project", projectId: "ghost-project" });
	expect(runGhostRes.status).toBe(400);

	// ⑦'' 无变动跳过：种一份原料指纹与当前条目一致的 global:profile 摘要 → group=global 运行 ok、跳过不调模型
	{
		const fp = createHash("sha256")
			.update([`it-e1:${IT_E1_TS}:${IT_E1_TS}`, `it-e2:${IT_E2_TS}:${IT_E2_TS}`].sort().join("\n"))
			.digest("hex");
		const wdb = new DatabaseSync(join(TMP_ROOT, "memories.db"));
		wdb.exec("PRAGMA busy_timeout = 5000");
		wdb.prepare(
			`INSERT INTO memory_docs (doc_key, scope, project_id, content, updated_at, created_at, source_fingerprint, revision, prompt_version)
			 VALUES ('global:profile', 'global', NULL, ?, ?, ?, ?, 1, ?)
			 ON CONFLICT(doc_key) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at, created_at = excluded.created_at, source_fingerprint = excluded.source_fingerprint, prompt_version = excluded.prompt_version`,
		).run("集成测试预置摘要", IT_E1_TS, IT_E1_TS, fp, CURATION_PROMPT_VERSION);
		wdb.close();
	}
	const skipRes = await post(`${base}/curation/run`, { group: "global" });
	expect(skipRes.status).toBe(200);
	const skipBody = (await skipRes.json()) as any;
	expect(skipBody.run.status).toBe("ok");
	expect(skipBody.run.detail.summaries).toEqual([]);
	expect(skipBody.run.detail.failed).toEqual([]);
	expect(skipBody.run.detail.skipped.map((s: any) => s.docKey)).toEqual(["global:profile"]);
	expect(skipBody.run.detail.skipped[0].label).toBe("全局");
	expect(skipBody.run.tokensIn).toBe(0);
	const docsSeeded = (await (await fetch(`${base}/docs`)).json()) as any;
	expect(docsSeeded.docs.global.profile).toBe("集成测试预置摘要");
	expect(docsSeeded.docs.global.profileCreatedAt).toBe(IT_E1_TS);
	expect(docsSeeded.docs.global.profileUpdatedAt).toBe(IT_E1_TS);

	// ⑧ revisions 列表（分页：total/offset/limit）+ 回滚不存在 id → 400（修订不存在）
	const revsRes = await fetch(`${base}/curation/revisions`);
	expect(revsRes.status).toBe(200);
	const revs = (await revsRes.json()) as any;
	expect(revs.type).toBe("memory:curation:revisions:list");
	expect(Array.isArray(revs.revisions)).toBe(true);
	expect(typeof revs.total).toBe("number");
	expect(revs.offset).toBe(0);
	expect(revs.limit).toBe(20);
	const page = (await (await fetch(`${base}/curation/revisions?offset=0&limit=1`)).json()) as any;
	expect(page.revisions.length).toBeLessThanOrEqual(1);
	expect(page.total).toBe(revs.total);
	const rb = await post(`${base}/curation/revisions/no-such-id/rollback`);
	expect(rb.status).toBeGreaterThanOrEqual(400);
	// 2026-12-23：单条修订前后对比；不存在 → 400
	const diff404 = await fetch(`${base}/curation/revisions/no-such-id`);
	expect(diff404.status).toBe(400);
	if (revs.revisions.length > 0) {
		const diffRes = await fetch(`${base}/curation/revisions/${revs.revisions[0].id}`);
		expect(diffRes.status).toBe(200);
		const diff = (await diffRes.json()) as any;
		expect(diff.type).toBe("memory:curation:revision:get");
		expect(diff.diff.id).toBe(revs.revisions[0].id);
		expect(Array.isArray(diff.diff.before.docs)).toBe(true);
		expect(Array.isArray(diff.diff.after.docs)).toBe(true);
		expect(Array.isArray(diff.diff.docsChanged)).toBe(true);
		expect("knowledgeChanges" in diff.diff).toBe(false);
	}

	// 2026-12-23：删除自动摘要并安排重新生成 → 文档清空、记一版 manual（删前快照）→ 回滚找回；非法 scope 400
	// 画像文档没有写接口：用第二个 WAL 连接直接写一行（E2E spec 同款做法）
	const IT_PROFILE = "IT画像：删除前正文（锚点词天琴座）。";
	const IT_CREATED = 1700000001000;
	const IT_UPDATED = 1700000002000;
	{
		const wdb = new DatabaseSync(join(TMP_ROOT, "memories.db"));
		wdb.exec("PRAGMA busy_timeout = 5000");
		wdb.prepare(
			"INSERT OR REPLACE INTO memory_docs (doc_key, scope, project_id, content, updated_at, created_at, revision) VALUES ('global:profile', 'global', NULL, ?, ?, ?, 1)",
		).run(IT_PROFILE, IT_UPDATED, IT_CREATED);
		wdb.close();
	}
	const docsBefore = (await (await fetch(`${base}/docs`)).json()) as any;
	expect(docsBefore.docs.global.profile).toBe(IT_PROFILE);
	expect(docsBefore.docs.global.profileCreatedAt).toBe(IT_CREATED);
	expect(docsBefore.docs.global.profileUpdatedAt).toBe(IT_UPDATED);
	const reset = await post(`${base}/docs/reset`, { scope: "global" });
	expect(reset.status).toBe(200);
	const resetBody = (await reset.json()) as any;
	expect(resetBody.type).toBe("memory:docs:reset");
	expect(resetBody.docKey).toBe("global:profile");
	const docsAfterReset = (await (await fetch(`${base}/docs`)).json()) as any;
	expect(docsAfterReset.docs.global.profile).toBe("");
	expect(docsAfterReset.docs.global.profileCreatedAt).toBeNull();
	expect(docsAfterReset.docs.global.profileUpdatedAt).toBeNull();
	expect(docsAfterReset.docs.global.notes).toBe(docsBefore.docs.global.notes); // 备注不受影响
	const revsAfter = (await (await fetch(`${base}/curation/revisions`)).json()) as any;
	expect(revsAfter.revisions[0].kind).toBe("manual");
	const rb2 = await post(`${base}/curation/revisions/${revsAfter.revisions[0].id}/rollback`);
	expect(rb2.status).toBe(200);
	const docsRestored = (await (await fetch(`${base}/docs`)).json()) as any;
	expect(docsRestored.docs.global.profile).toBe(docsBefore.docs.global.profile);
	expect(docsRestored.docs.global.profileCreatedAt).toBe(IT_CREATED);
	expect(docsRestored.docs.global.profileUpdatedAt).toBe(IT_UPDATED);
	const badReset = await post(`${base}/docs/reset`, { scope: "notes" });
	expect(badReset.status).toBe(400);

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

	// 2026-12-23：status 暴露 running（后端单飞锁实时值），前端以此同步「整理中」
	expect(typeof st.status.running).toBe("boolean");
	expect(st.status.running).toBe(false); // 上面的 run 已结束（无模型 → failed 落库，但锁已释放）

	// ⑩ 恢复默认态（暂停置回 false，避免影响同进程后续断言语义）
	res = await post(`${base}/curation/pause`, { paused: false });
	expect(res.status).toBe(200);
}, 60000);
