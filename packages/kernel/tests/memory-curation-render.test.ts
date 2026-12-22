// 常驻注入新渲染（curation/render.ts）单测 —— 生产注入路径（agent-manager.buildMemorySnapshot）
// 切到本渲染后的契约钉子（规格 §4.4.4 读取面 / 简报任务 6）：
// - 只注入摘要文档（全局画像 + 用户备注 / 项目摘要 + 项目备注），execution 原始记录永不进入注入；
// - 单段渲染总长受 INJECTION_MAX_CHARS 硬上限兜底；
// - 记忆策略段（system-prompt.ts）不再包含「任务收尾必写执行记录」要求。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/memory/schema";
import { CurationStore } from "../src/memory/curation/store";
import { renderCurationSnapshot } from "../src/memory/curation/render";
import { INJECTION_MAX_CHARS } from "../src/memory/curation/constants";
import {
	resolveMemoryPolicyPrompt,
	DEFAULT_MEMORY_POLICY_PROMPT,
	COMPACT_MEMORY_POLICY_PROMPT,
} from "../src/system-prompt";

function makeDb(): Database {
	const db = new Database(":memory:");
	db.run(SCHEMA_SQL);
	return db;
}

function seedDoc(
	db: Database,
	docKey: string,
	scope: "global" | "project",
	projectId: string | null,
	content: string,
): void {
	new CurationStore(db).upsertDoc({
		docKey,
		scope,
		projectId,
		content,
		model: "test-model",
		promptVersion: "test-prompt",
	});
}

/** 手写一条旧 memories 行（kind 可为 execution / knowledge，渲染器不应读到它们） */
function seedLegacyMemory(db: Database, id: string, kind: string, content: string): void {
	db.run(
		`INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags, source, created_at, updated_at)
		 VALUES (?, ?, 'memory', 'global', NULL, ?, ?, '', 'agent', 100, 100)`,
		[id, kind, content, content],
	);
}

const HINT = "[需要更多记忆时用 memory_search 检索]";

// ── global 段 ──

test("global 段：注入画像与用户备注，带固定标题与末尾检索提示", () => {
	const db = makeDb();
	try {
		seedDoc(db, "global:profile", "global", null, "用户是重度终端使用者");
		seedDoc(db, "global:notes", "global", null, "用户手写备注：偏好中文回复");
		const out = renderCurationSnapshot(db, { scope: "global", projectId: null });
		expect(out).toContain("USER PROFILE (who the user is)");
		expect(out).toContain("用户是重度终端使用者");
		expect(out).toContain("USER NOTES (user-authored, authoritative)");
		expect(out).toContain("用户手写备注：偏好中文回复");
		expect(out).toContain(HINT);
	} finally {
		db.close();
	}
});

test("global 段：notes 尚无行时只注入画像（不出现 notes 标题）", () => {
	const db = makeDb();
	try {
		seedDoc(db, "global:profile", "global", null, "只有画像");
		const out = renderCurationSnapshot(db, { scope: "global", projectId: null });
		expect(out).toContain("USER PROFILE (who the user is)");
		expect(out).not.toContain("USER NOTES");
		expect(out).toContain(HINT);
	} finally {
		db.close();
	}
});

// ── project 段 ──

test("project 段：注入项目摘要与项目备注，其他项目不串", () => {
	const db = makeDb();
	try {
		seedDoc(db, "project:p1:summary", "project", "p1", "项目摘要正文");
		seedDoc(db, "project:p1:notes", "project", "p1", "项目用户备注");
		seedDoc(db, "project:p2:summary", "project", "p2", "别的项目的摘要");
		const out = renderCurationSnapshot(db, { scope: "project", projectId: "p1" });
		expect(out).toContain("PROJECT MEMORY");
		expect(out).toContain("项目摘要正文");
		expect(out).toContain("项目用户备注");
		expect(out).not.toContain("别的项目的摘要");
		expect(out).toContain(HINT);
	} finally {
		db.close();
	}
});

test("project 段：摘要与备注均无行 → 空串（整段不注入）", () => {
	const db = makeDb();
	try {
		expect(
			renderCurationSnapshot(db, { scope: "project", projectId: "p-none" }),
		).toBe("");
	} finally {
		db.close();
	}
});

test("project 段：projectId 为 null → 空串（防御，避免拼出 project:null:summary）", () => {
	const db = makeDb();
	try {
		expect(
			renderCurationSnapshot(db, { scope: "project", projectId: null }),
		).toBe("");
	} finally {
		db.close();
	}
});

// ── execution / 旧 memories 行不进入注入 ──

test("docs + notes + execution 行并存：渲染只含摘要文档，不含任何 execution / knowledge 内容", () => {
	const db = makeDb();
	try {
		seedDoc(db, "global:profile", "global", null, "画像正文");
		seedDoc(db, "global:notes", "global", null, "全局备注正文");
		seedDoc(db, "project:p1:summary", "project", "p1", "项目摘要正文");
		seedDoc(db, "project:p1:notes", "project", "p1", "项目备注正文");
		seedLegacyMemory(db, "exec-1", "execution", "历史执行流水不应被注入");
		seedLegacyMemory(db, "know-1", "knowledge", "知识条目正文按需检索不常驻");
		const global = renderCurationSnapshot(db, { scope: "global", projectId: null });
		const project = renderCurationSnapshot(db, { scope: "project", projectId: "p1" });
		for (const out of [global, project]) {
			expect(out).not.toContain("历史执行流水不应被注入");
			expect(out).not.toContain("知识条目正文按需检索不常驻");
		}
		expect(global).toContain("画像正文");
		expect(project).toContain("项目摘要正文");
	} finally {
		db.close();
	}
});

// ── 空库 ──

test("空库返回空串（不追加检索提示，调用方据此整段不注入）", () => {
	const db = makeDb();
	try {
		expect(renderCurationSnapshot(db, { scope: "global", projectId: null })).toBe("");
		expect(renderCurationSnapshot(db, { scope: "project", projectId: "p1" })).toBe("");
	} finally {
		db.close();
	}
});

// ── 长度硬上限 ──

test("渲染总长 ≤ INJECTION_MAX_CHARS：超预算时兜底截断且提示行仍在末尾", () => {
	const db = makeDb();
	try {
		seedDoc(db, "global:profile", "global", null, "P".repeat(INJECTION_MAX_CHARS * 3));
		seedDoc(db, "global:notes", "global", null, "N".repeat(INJECTION_MAX_CHARS * 3));
		const global = renderCurationSnapshot(db, { scope: "global", projectId: null });
		expect(global.length).toBeLessThanOrEqual(INJECTION_MAX_CHARS);
		expect(global.endsWith(HINT)).toBe(true);
		expect(global).toContain("USER PROFILE");

		seedDoc(db, "project:p1:summary", "project", "p1", "S".repeat(INJECTION_MAX_CHARS * 3));
		seedDoc(db, "project:p1:notes", "project", "p1", "N".repeat(INJECTION_MAX_CHARS * 3));
		const project = renderCurationSnapshot(db, { scope: "project", projectId: "p1" });
		expect(project.length).toBeLessThanOrEqual(INJECTION_MAX_CHARS);
		expect(project.endsWith(HINT)).toBe(true);
	} finally {
		db.close();
	}
});

test("预算内的正常渲染不触发截断（全文完整保留）", () => {
	const db = makeDb();
	try {
		const content = "短画像正文";
		seedDoc(db, "global:profile", "global", null, content);
		const out = renderCurationSnapshot(db, { scope: "global", projectId: null });
		expect(out).toContain(content);
		expect(out.endsWith(HINT)).toBe(true);
	} finally {
		db.close();
	}
});

// ── 记忆策略段（system-prompt.ts）──

test("策略段 full：含 memory_search / memory_read，不含「任务收尾必写执行记录」", () => {
	const full = resolveMemoryPolicyPrompt({
		policyEnabled: true,
		memoryPolicyStyle: "full",
	});
	expect(full).toBe(DEFAULT_MEMORY_POLICY_PROMPT);
	expect(full).toContain("memory_search");
	expect(full).toContain("memory_read");
	expect(full).not.toContain("任务收尾必写执行记录");
	expect(full).not.toContain("kind=execution");
});

test("策略段 compact：含 memory_search，不含「任务收尾必写执行记录」与 execution 必记句", () => {
	const compact = resolveMemoryPolicyPrompt({
		policyEnabled: true,
		memoryPolicyStyle: "compact",
	});
	expect(compact).toBe(COMPACT_MEMORY_POLICY_PROMPT);
	expect(compact).toContain("memory_search");
	expect(compact).not.toContain("任务收尾必写执行记录");
	expect(compact).not.toContain("kind=execution");
});

test("策略段说明系统自动整理，写入仅保留用户显式指令场景", () => {
	const full = resolveMemoryPolicyPrompt({ policyEnabled: true });
	expect(full).toContain("自动整理");
	expect(full).toContain("记住");
	expect(full).toContain("忘掉");
	expect(full).toContain("纠正");
});

test("策略段开关行为保持兼容：policyEnabled=false → 空串；缺省 → full", () => {
	expect(
		resolveMemoryPolicyPrompt({ policyEnabled: false, memoryPolicyStyle: "full" }),
	).toBe("");
	expect(resolveMemoryPolicyPrompt({ policyEnabled: false, memoryPolicyStyle: "compact" })).toBe("");
	expect(resolveMemoryPolicyPrompt(undefined)).toBe(DEFAULT_MEMORY_POLICY_PROMPT);
});
