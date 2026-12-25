// 常驻注入新渲染（curation/render.ts）单测 —— 生产注入路径（agent-manager.buildMemorySnapshot）
// 切到本渲染后的契约钉子（规格 §4.4.4 读取面 / 简报任务 6 / 修复轮 1）：
// - 只注入摘要文档（全局画像 + 用户备注 / 项目摘要 + 项目备注），execution 原始记录永不进入注入；
// - 检索提示行由拼接层（buildInjection）统一追加，最终注入全文恰好出现一次；
// - 拼接后总量 ≤ INJECTION_MAX_CHARS（全局约束：预算适用于拼接后总量，global 段优先全保）；
// - 截断码点安全（不把 UTF-16 代理对切半）；
// - 记忆策略段（system-prompt.ts）不再包含「任务收尾必写执行记录」要求。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/memory/schema";
import { CurationStore } from "../src/memory/curation/store";
import {
	renderCurationSnapshot,
	buildInjection,
} from "../src/memory/curation/render";
import { INJECTION_MAX_CHARS, INJECTION_OVERHEAD_CHARS } from "../src/memory/curation/constants";
import { memoryInjectionOverhead } from "@wa-pi/shared";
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

/** 孤立代理（UTF-16 代理对被切半）检测：截断码点安全的判定式 */
const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// ── 单段渲染（global / project；提示行由拼接层统一追加） ──

test("global 段：注入画像与用户备注，带固定标题（提示行不在单段层）", () => {
	const db = makeDb();
	try {
		seedDoc(db, "global:profile", "global", null, "用户是重度终端使用者");
		seedDoc(db, "global:notes", "global", null, "用户手写备注：偏好中文回复");
		const out = renderCurationSnapshot(db, { scope: "global", projectId: null });
		expect(out).toContain("USER PROFILE (who the user is)");
		expect(out).toContain("用户是重度终端使用者");
		expect(out).toContain("USER NOTES (user-authored, authoritative)");
		expect(out).toContain("用户手写备注：偏好中文回复");
		expect(out).not.toContain(HINT);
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

test("空库返回空串（调用方据此整段不注入）", () => {
	const db = makeDb();
	try {
		expect(renderCurationSnapshot(db, { scope: "global", projectId: null })).toBe("");
		expect(renderCurationSnapshot(db, { scope: "project", projectId: "p1" })).toBe("");
	} finally {
		db.close();
	}
});

// ── 单段长度兜底（码点安全） ──

test("单段渲染超 INJECTION_MAX_CHARS 时兜底截断，不产生孤立代理", () => {
	const db = makeDb();
	try {
		seedDoc(db, "global:profile", "global", null, "P".repeat(INJECTION_MAX_CHARS * 3));
		seedDoc(db, "global:notes", "global", null, "N".repeat(INJECTION_MAX_CHARS * 3));
		const out = renderCurationSnapshot(db, { scope: "global", projectId: null });
		expect(out.length).toBeLessThanOrEqual(INJECTION_MAX_CHARS);
		expect(out).toContain("USER PROFILE");
		expect(out).not.toContain(HINT);
		expect(out).not.toMatch(LONE_SURROGATE);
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
	} finally {
		db.close();
	}
});

// ── 拼接层（buildInjection）：提示行恰好一次 + 拼接后总量 ≤ 预算 + global 优先全保 ──

test("buildInjection：空输入 → 空串（不追加提示行）", () => {
	expect(buildInjection([])).toBe("");
	expect(buildInjection(["", ""])).toBe("");
});

test("buildInjection：单段 → 段落 + 恰好一次提示行", () => {
	const out = buildInjection(["画像正文"]);
	expect(out).toBe(`画像正文\n${HINT}`);
	expect(out.split(HINT).length - 1).toBe(1);
});

test("buildInjection：两段预算内 → 双段拼接 + 提示行只在最终末尾出现一次", () => {
	const out = buildInjection(["全局画像", "项目记忆"]);
	expect(out).toBe(`全局画像\n\n项目记忆\n${HINT}`);
	expect(out.split(HINT).length - 1).toBe(1);
});

test("buildInjection：拼接超总量 → 总长 ≤ INJECTION_MAX_CHARS，global 全保、project 压入剩余预算", () => {
	const g = `USER PROFILE (who the user is)\n${"G".repeat(INJECTION_MAX_CHARS - 400)}`;
	const p = `PROJECT MEMORY\n${"P".repeat(INJECTION_MAX_CHARS - 400)}`;
	const out = buildInjection([g, p]);
	expect(out.length).toBeLessThanOrEqual(INJECTION_MAX_CHARS);
	expect(out).toContain(g); // global 段优先全保
	expect(out).toContain("PROJECT MEMORY"); // project 段至少保留标题（被压入剩余预算）
	expect(out).toContain("P".repeat(100)); // project 正文前缀仍在
	expect(out.endsWith(HINT)).toBe(true);
	expect(out.split(HINT).length - 1).toBe(1);
});

test("buildInjection：global 段自身顶满预算 → project 段整段丢弃，提示行仍在末尾", () => {
	// global 占满全部预算（留不出段间分隔 + 提示行的空间）→ project 段被整段丢弃
	const g = "G".repeat(INJECTION_MAX_CHARS - 20);
	const out = buildInjection([g, "project 正文"]);
	expect(out.length).toBeLessThanOrEqual(INJECTION_MAX_CHARS);
	expect(out).toContain("G".repeat(100)); // global 段头部全保
	expect(out).not.toContain("project 正文");
	expect(out.endsWith(HINT)).toBe(true);
	expect(out.split(HINT).length - 1).toBe(1);
});

test("buildInjection：截断点落在代理对中间时码点安全回退（emoji 不被切半）", () => {
	const g = "G".repeat(100);
	// 构造 project 段使截断位置恰好落在第一个 😀（U+1F600，2 个 UTF-16 code unit）中间：
	// room = MAX - g.length - 2(段间分隔) - 1(提示行换行) - HINT.length；"x" 填充到 room-1，
	// 则第 room-1、room 两个 code unit 构成第一个 😀 的高/低代理 → 无回退实现必产生孤立代理。
	const room =
		INJECTION_MAX_CHARS - g.length - 2 - 1 - HINT.length;
	const p = "x".repeat(room - 1) + "😀".repeat(30);
	const out = buildInjection([g, p]);
	expect(out.length).toBeLessThanOrEqual(INJECTION_MAX_CHARS);
	expect(out).not.toMatch(LONE_SURROGATE);
	expect(out.endsWith(HINT)).toBe(true);
});

// ── 记忆策略段（system-prompt.ts）──

test("策略段 full：含 memory_search / memory_read，并恢复任务收尾写 execution 引导", () => {
	const full = resolveMemoryPolicyPrompt({
		policyEnabled: true,
		memoryPolicyStyle: "full",
	});
	expect(full).toBe(DEFAULT_MEMORY_POLICY_PROMPT);
	expect(full).toContain("memory_search");
	expect(full).toContain("memory_read");
	expect(full).toContain("任务收尾");
	expect(full).toContain('kind: "execution"');
	expect(full).not.toContain("自动整理会话");
});

test("策略段 compact：含 memory_search 与任务收尾 execution 引导", () => {
	const compact = resolveMemoryPolicyPrompt({
		policyEnabled: true,
		memoryPolicyStyle: "compact",
	});
	expect(compact).toBe(COMPACT_MEMORY_POLICY_PROMPT);
	expect(compact).toContain("memory_search");
	expect(compact).toContain("任务收尾");
	expect(compact).toContain("execution");
});

test("策略段说明零散条目定期摘要成近期记忆，并保留用户显式指令场景", () => {
	const full = resolveMemoryPolicyPrompt({ policyEnabled: true });
	expect(full).toContain("近期记忆");
	expect(full).toContain("摘要");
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

// ---- 2026-12-23 后续改进：注入固定开销常量（前端剩余额度显示与后端共用一个数） ----

test("MEMORY_INJECTION_OVERHEAD_CHARS 等于实际拼接中标题/分隔符/提示行的总长（防前后端漂移）", () => {
  const db = new Database(":memory:");
  try {
    db.run(SCHEMA_SQL);
    const store = new CurationStore(db);
    const profile = "P".repeat(50);
    const gNotes = "G".repeat(60);
    const summary = "S".repeat(70);
    const pNotes = "N".repeat(80);
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: profile, model: null, promptVersion: null });
    store.upsertDoc({ docKey: "global:notes", scope: "global", projectId: null, content: gNotes, model: null, promptVersion: null });
    store.upsertDoc({ docKey: "project:p:summary", scope: "project", projectId: "p", content: summary, model: null, promptVersion: null });
    store.upsertDoc({ docKey: "project:p:notes", scope: "project", projectId: "p", content: pNotes, model: null, promptVersion: null });
    const text = buildInjection([
      renderCurationSnapshot(db, { scope: "global", projectId: null }),
      renderCurationSnapshot(db, { scope: "project", projectId: "p" }),
    ]);
    const body = profile.length + gNotes.length + summary.length + pNotes.length;
    expect(text.length - body).toBe(INJECTION_OVERHEAD_CHARS);
  } finally {
    db.close();
  }
});

// ---- 2026-12-25：shared 的开销算法必须与真实拼接逐段一致（空段/部分段组合全枚举） ----

test("memoryInjectionOverhead 与实际拼接开销逐段一致（空段/部分段组合）", () => {
  const combos = [
    { profile: "", gNotes: "", summary: "", pNotes: "" },
    { profile: "P".repeat(3), gNotes: "", summary: "", pNotes: "" },
    { profile: "", gNotes: "G".repeat(3), summary: "", pNotes: "" },
    { profile: "P", gNotes: "G", summary: "", pNotes: "" },
    { profile: "", gNotes: "", summary: "S".repeat(3), pNotes: "" },
    { profile: "", gNotes: "", summary: "", pNotes: "N".repeat(3) },
    { profile: "", gNotes: "", summary: "S", pNotes: "N" },
    { profile: "P", gNotes: "G", summary: "S", pNotes: "N" },
  ];
  for (const c of combos) {
    const db = makeDb();
    try {
      if (c.profile) seedDoc(db, "global:profile", "global", null, c.profile);
      if (c.gNotes) seedDoc(db, "global:notes", "global", null, c.gNotes);
      if (c.summary) seedDoc(db, "project:p:summary", "project", "p", c.summary);
      if (c.pNotes) seedDoc(db, "project:p:notes", "project", "p", c.pNotes);
      const text = buildInjection([
        renderCurationSnapshot(db, { scope: "global", projectId: null }),
        renderCurationSnapshot(db, { scope: "project", projectId: "p" }),
      ]);
      const overhead = memoryInjectionOverhead({
        profile: c.profile,
        globalNotes: c.gNotes,
        projectSummary: c.summary,
        projectNotes: c.pNotes,
      });
      const body = c.profile.length + c.gNotes.length + c.summary.length + c.pNotes.length;
      if (text === "") {
        expect(overhead).toBe(0);
      } else {
        expect(text.length - body).toBe(overhead);
      }
    } finally {
      db.close();
    }
  }
});
