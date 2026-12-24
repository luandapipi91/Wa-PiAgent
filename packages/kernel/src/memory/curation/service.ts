// 内置记忆整理任务服务（内置自动化任务「记忆整理」，规格 §4.4.1/4.4.6）。
//
// 任务形态（用户拍板）：
// - 默认开启（paused=false）、可暂停（持久化到 memory_task_state）、不可删除
//   （固定 id "memory-curation" / 名称 "记忆整理"，无任何删除方法）；
// - 单飞：实例字段 running + DB 锁（scan 开始时把上次进程崩溃遗留的悬挂
//   running 运行标记失败，保证 memory_runs 中无悬挂）；
// - 触发：启动后延迟 startupDelayMs 做一次补偿扫描（startup），之后每
//   scanIntervalMs 定时扫描（timer）；manual 可随时手动运行（含暂停期间），
//   但仍受单飞锁约束；暂停时 timer/startup 直接返回 skipped，不发起任何
//   提取/合并模型调用；
// - 管线：先 runRetentionSweep，再 Phase1 提取（候选来自 projectStore 会话
//   记录 + memory_sessions 现状 + deps.readSessionTranscript，每批 ≤
//   EXTRACTION_BATCH_LIMIT，逐条 extractSession），有新提取才做 Phase2 合并
//   （每项目+全局 consolidate）；所有模型调用经计量 runner 记录 model/
//   promptVersion/tokens 到 memory_runs；
// - 失败退避：运行失败（模型解析失败 / 全部候选提取失败 / 合并失败）→
//   consecutiveFailures++、lastError；达到 CONSECUTIVE_FAILURE_PAUSE 自动
//   paused=true；成功重置 consecutiveFailures=0、lastSuccessAt、lastError=null。
//
// 衔接裁定（任务 8 上下文）：
// 1) extractSession 返回 {ok:false} 时由本层写入/更新 memory_sessions 为
//    status='failed' + error + updated_at=now（下一轮按 EXTRACT_RETRY_BACKOFF_MS
//    退避跳过，见 extract.selectExtractionCandidates）；
// 2) 合并上下文 newExtractions 的 interactive 标志由本层按会话来源填充
//    （interactive=true / scheduler、legacy、im=false），非 interactive 不得
//    作为画像重写来源（consolidate 守卫强制）；
// 3) SessionReader 与 modelRunner 均经 deps 注入（单测 fake；生产 model-adapter）。
import {
	CONSECUTIVE_FAILURE_PAUSE,
	CONSOLIDATION_INPUT_MAX_CHARS,
	EXTRACTION_BATCH_LIMIT,
	EXTRACTION_IDLE_MS,
	NOTES_MAX_CHARS,
} from "./constants";
import {
	CurationModelCallError,
	resolveCurationModel,
	type CurationModelRunner,
} from "./model";
import { CURATION_PROMPT_VERSION, getReadonlyPrompts } from "./prompts";
import {
	extractSession,
	selectExtractionCandidates,
	type SessionCandidate,
} from "./extract";
import { consolidate, emptyConsolidationDetail, type ConsolidationContext } from "./consolidate";
import { runRetentionSweep } from "./retention";
import { CurationStore, type RevisionSnapshot } from "./store";
import type { MemoryRunDetail, MemoryRunRecord } from "./types";
import { resolveProjectKey } from "../projects";
import { MemoryDao } from "../dao";
import { scheduleIndexPendingMemories } from "../vector-index";
import { KernelError, SYSTEM_PROJECT_CWD } from "@wa-pi/shared";
import type { Database } from "bun:sqlite";
import type { ProjectStore } from "../../project-store";
import type {
	MemoryCurationRevisionDiff,
	MemoryCurationStatusPayload,
	ModelProvider,
} from "@wa-pi/shared";

/** 内置任务固定 id：不可删除，index.ts 不暴露任何删除入口 */
export const CURATION_TASK_ID = "memory-curation";
/** 内置任务显示名 */
export const CURATION_TASK_NAME = "记忆整理";

export interface CurationServiceDeps {
	db: Database;
	projectStore: ProjectStore;
	modelRunner: CurationModelRunner;
	loadProviders: () => Promise<ModelProvider[]>;
	readSessionTranscript: (
		sessionId: string,
		ref: string,
	) => Promise<{
		content: string;
		source: "interactive" | "scheduler" | "im";
		projectId: string;
	} | null>;
	now?: () => number;
	scanIntervalMs?: number; // 默认 1h
	startupDelayMs?: number; // 默认 30s
}

export type CurationServiceStatus = MemoryCurationStatusPayload;

/** 摘要文档 docKey 常量（与 render.ts / consolidate.ts 的写入侧同源） */
const DOC_GLOBAL_PROFILE = "global:profile";
const DOC_GLOBAL_NOTES = "global:notes";
/** 时间线合并池上限：两类来源各取最多 N 条后内存排序分页（UI 时间线场景足够） */
const TIMELINE_POOL_LIMIT = 500;
const TIMELINE_DEFAULT_LIMIT = 50;

const DEFAULT_SCAN_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_STARTUP_DELAY_MS = 30 * 1000;

function errText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * 合并输入预算：会话按 updated_at 升序（旧→新）排列；raw_memory 总长超 CONSOLIDATION_INPUT_MAX_CHARS 时，
 * 从最旧的开始把 rawMemory 换成一句话 sessionSummary（结构与其他字段不变，守卫的来源校验照常），
 * 直到总量回到预算内。最新的会话保留完整原料。
 */
function clipExtractionBudget(list: ConsolidationContext["newExtractions"]): ConsolidationContext["newExtractions"] {
	let total = list.reduce((n, e) => n + e.rawMemory.length, 0);
	if (total <= CONSOLIDATION_INPUT_MAX_CHARS) return list;
	return list.map((e) => {
		if (total <= CONSOLIDATION_INPUT_MAX_CHARS) return e;
		const summary = e.sessionSummary.trim() || e.rawMemory.slice(0, 200);
		total -= e.rawMemory.length - summary.length;
		return { ...e, rawMemory: summary };
	});
}

/** memory_sessions.profile_hints（JSON 数组列）→ string[]；损坏 / NULL 按空数组 */
function parseProfileHints(raw: unknown): string[] {
	if (typeof raw !== "string" || raw.length === 0) return [];
	try {
		const v: unknown = JSON.parse(raw);
		return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

export class MemoryCurationService {
	readonly id = CURATION_TASK_ID;
	readonly name = CURATION_TASK_NAME;
	private readonly store: CurationStore;
	private readonly scanIntervalMs: number;
	private readonly startupDelayMs: number;
	private readonly nowFn: () => number;
	/** 单飞内存锁：同一时刻只允许一个整理运行 */
	private running = false;
	private startupTimer: ReturnType<typeof setTimeout> | undefined;
	private scanTimer: ReturnType<typeof setInterval> | undefined;
	/** resolvedModel 短缓存：无 provider 时任务面板轮询 status 不至于每次请求读盘重算（loadProviders
	 *  是同步 IO）；能解析出模型时首次即固化落库，不再走缓存 */
	private resolvedCache: { value: string | null; at: number } | null = null;
	private static readonly RESOLVED_TTL_MS = 30_000;

	constructor(private readonly deps: CurationServiceDeps) {
		this.store = new CurationStore(deps.db);
		this.nowFn = deps.now ?? Date.now;
		this.scanIntervalMs = deps.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS;
		this.startupDelayMs = deps.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
	}

	/** 启动延迟补偿扫描 + 定时扫描；幂等（重复调用不重复注册） */
	start(): void {
		if (this.startupTimer || this.scanTimer) return;
		this.startupTimer = setTimeout(() => {
			this.startupTimer = undefined;
			this.runNow("startup").catch((err) =>
				console.error(`[${CURATION_TASK_ID}] 启动补偿扫描失败:`, err),
			);
		}, this.startupDelayMs);
		(this.startupTimer as { unref?: () => void }).unref?.();
		this.scanTimer = setInterval(() => {
			this.runNow("timer").catch((err) =>
				console.error(`[${CURATION_TASK_ID}] 定时扫描失败:`, err),
			);
		}, this.scanIntervalMs);
		(this.scanTimer as { unref?: () => void }).unref?.();
	}

	/** 停机：清定时器（进行中的运行由单飞锁自然跑完，不再有新触发） */
	stop(): void {
		if (this.startupTimer) {
			clearTimeout(this.startupTimer);
			this.startupTimer = undefined;
		}
		if (this.scanTimer) {
			clearInterval(this.scanTimer);
			this.scanTimer = undefined;
		}
	}

	async getStatus(): Promise<CurationServiceStatus> {
		let state = this.store.getTaskState();
		// 「跟随默认」已移除：存量空模型在首次读状态时固化为第一个可用模型并落库，之后不再兜底；
		// 无 provider/模型时保持 null（run 时失败）。解析结果短 TTL 缓存，面板 5s 轮询不每次读盘
		// （能解析出模型时首次即固化，缓存只对「解析不出」的情况生效）
		const now = this.nowFn();
		const cacheFresh =
			this.resolvedCache !== null && now - this.resolvedCache.at < MemoryCurationService.RESOLVED_TTL_MS;
		if (!state.curationModel && !cacheFresh) {
			let resolved: string | null;
			try {
				resolved = resolveCurationModel({
					configured: state.curationModel,
					providers: await this.deps.loadProviders(),
				});
			} catch {
				resolved = null; // 无 provider/模型：显示 null，run 时失败
			}
			this.resolvedCache = { value: resolved, at: now };
			if (resolved) {
				this.store.updateTaskState({ curationModel: resolved });
				state = this.store.getTaskState();
			}
		}
		const model = state.curationModel;
		return {
			paused: state.paused,
			/** 是否有整理运行在进行中（内存单飞锁的实时值；前端以此显示「整理中」并禁用按钮） */
			running: this.running,
			model,
			// 模型必选后与 model 同值（保留字段兼容旧前端）
			resolvedModel: model,
			lastScanAt: state.lastScanAt,
			nextScanAt: state.nextScanAt,
			lastSuccessAt: state.lastSuccessAt,
			consecutiveFailures: state.consecutiveFailures,
			lastError: state.lastError,
			prompts: getReadonlyPrompts(),
		};
	}

	async setPaused(paused: boolean): Promise<void> {
		this.store.updateTaskState({ paused });
	}

	/** 指定整理模型（必选）：null / 空串拒绝（memory.curation.modelRequired），不再允许清空回「跟随默认」 */
	async setModel(model: string | null): Promise<void> {
		if (!model || !model.trim()) throw new KernelError("memory.curation.modelRequired");
		this.store.updateTaskState({ curationModel: model });
		this.resolvedCache = null; // 模型配置变更：缓存立即失效
	}

	// ---- 读取面与修订回滚（任务 9：REST/WS 共用的服务层入口）----

	/** UI 侧项目 id → 项目登记 id（memory_projects.id；memories/sessions/docs 的 project_id 都存它）。
	 *  缺参或不可解析返回 null；调用方决定降级行为 */
	private async resolveRegistryId(uiProjectId?: string): Promise<string | null> {
		if (!uiProjectId) return null;
		const { projects } = await this.deps.projectStore.load();
		const cwd = projects.find((p) => p.id === uiProjectId)?.cwd ?? null;
		if (!cwd) return null;
		return resolveProjectKey(this.deps.db, cwd, {
			defaultWorkspaceDir: SYSTEM_PROJECT_CWD,
		});
	}

	/** 摘要文档读取面：全局画像/备注 + 当前项目摘要/备注（自动正文，用户备注原文返回） */
	async getDocs(uiProjectId?: string): Promise<{
		global: { profile: string; notes: string };
		project: { summary: string; notes: string } | null;
	}> {
		const doc = (key: string): string => this.store.getDoc(key)?.content ?? "";
		const global = {
			profile: doc(DOC_GLOBAL_PROFILE),
			notes: doc(DOC_GLOBAL_NOTES),
		};
		const rid = await this.resolveRegistryId(uiProjectId);
		if (!rid) return { global, project: null };
		return {
			global,
			project: {
				summary: doc(`project:${rid}:summary`),
				notes: doc(`project:${rid}:notes`),
			},
		};
	}

	/** 用户备注写入（用户固定备注，locked 语义由 isNotesDoc 守卫与回滚跳过共同保证：
	 *  整理器与回滚都永不改写 notes）。scope=project 且项目不可解析 → project.notFound */
	async setNotes(
		scope: "global" | "project",
		uiProjectId: string | undefined,
			content: string,
		): Promise<void> {
		// 用户备注有字数上限（注入预算的一部分）：超限拒绝保存并提示，不悄悄截断
		if (content.length > NOTES_MAX_CHARS) {
			throw new KernelError("memory.notes.tooLong", { limit: NOTES_MAX_CHARS, actual: content.length });
		}
		if (scope === "global") {
			this.store.upsertDoc({
				docKey: DOC_GLOBAL_NOTES,
				scope: "global",
				projectId: null,
				content,
				model: null,
				promptVersion: null,
			});
			return;
		}
		const rid = await this.resolveRegistryId(uiProjectId);
		if (!rid) throw new KernelError("project.notFound", { id: uiProjectId ?? "" });
		this.store.upsertDoc({
			docKey: `project:${rid}:notes`,
			scope: "project",
			projectId: rid,
			content,
			model: null,
			promptVersion: null,
		});
	}

	/**
	 * 原料时间线（只读）：memory_sessions 摘要 + 旧 execution 行合并按 updated_at 倒序，
	 * 内存分页。两类来源各最多拉 TIMELINE_POOL_LIMIT 条参与排序。
	 */
	async listTimeline(
		uiProjectId: string | undefined,
		limit?: number,
		offset?: number,
	): Promise<{ items: import("@wa-pi/shared").MemoryTimelineItem[]; hasMore: boolean }> {
		const rid = await this.resolveRegistryId(uiProjectId);
		const sessions = this.store
			.listSessions({
				...(rid ? { projectId: rid } : {}),
				limit: TIMELINE_POOL_LIMIT,
			})
			.map((s) => ({
				itemType: "session" as const,
				id: s.sessionId,
				projectId: s.projectId,
				summary: s.sessionSummary,
				status: s.status,
				updatedAt: s.updatedAt,
			}));
		const executions = new MemoryDao(this.deps.db)
			.list({
				kind: "execution",
				...(rid ? { projectId: rid } : {}),
				includeArchived: true,
				limit: TIMELINE_POOL_LIMIT,
			})
			.map((r) => ({
				itemType: "execution" as const,
				id: r.id,
				projectId: r.projectId,
				summary: r.content,
				updatedAt: r.updatedAt,
			}));
		const merged = [...sessions, ...executions].sort(
			(a, b) => b.updatedAt - a.updatedAt,
		);
		const cap =
			typeof limit === "number" && Number.isInteger(limit) && limit > 0
				? Math.min(limit, TIMELINE_POOL_LIMIT)
				: TIMELINE_DEFAULT_LIMIT;
		const from = typeof offset === "number" && Number.isInteger(offset) && offset > 0 ? offset : 0;
		const items = merged.slice(from, from + cap);
		return { items, hasMore: from + cap < merged.length };
	}

	/** 最近运行记录（任务面板历史；缺省 20 条） */
	listRuns(limit?: number) {
		return this.store.listRuns(
			typeof limit === "number" && Number.isInteger(limit) && limit > 0
				? limit
				: 20,
		);
	}

	/** 修订元数据列表（不含快照正文，created_at 倒序）——全量，内部前后对比定位下一版用 */
	listRevisions() {
		return this.store.listRevisions();
	}

	/** 修订分页列表（UI 修订历史弹窗）：offset 缺省 0，limit 缺省 20；total 为修订总数 */
	async listRevisionsPage(opts: { offset?: number; limit?: number } = {}) {
		const offset = typeof opts.offset === "number" && Number.isInteger(opts.offset) && opts.offset > 0 ? opts.offset : 0;
		const limit = typeof opts.limit === "number" && Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 20;
		return {
			revisions: this.store.listRevisions({ offset, limit }),
			total: this.store.countRevisions(),
			offset,
			limit,
		};
	}

	/**
	 * 回滚到修订快照（restoreRevision 一个事务恢复 docs/knowledge/sources，notes 永不覆盖），
	 * 回滚本身也记一版（kind=rollback）。修订不存在/快照损坏 → Error（分发层转 400）。
	 */
	/** UI 侧入口：global → global:profile；project → project:<登记 id>:summary（项目不可解析 → project.notFound） */
	async resetSummary(scope: "global" | "project", uiProjectId: string | undefined): Promise<string> {
		if (scope === "global") {
			this.resetDoc("global:profile");
			return "global:profile";
		}
		const rid = await this.resolveRegistryId(uiProjectId);
		if (!rid) throw new KernelError("project.notFound", { id: uiProjectId ?? "" });
		this.resetDoc(`project:${rid}:summary`);
		return `project:${rid}:summary`;
	}

	/**
	 * 删除自动摘要并安排重新生成（用户主动操作）：
	 * - 只允许 global:profile / project:<id>:summary；用户备注永不可删（store.deleteDoc 校验）；
	 * - 先拍一版 manual 修订（= 删前状态，修订历史可回滚找回）再删行；
	 * - 标记到 task_state.regenerateDocs、清空合并游标：下一次合并纳入全部已提取会话、只重写这些文档，
	 *   不碰知识与列表外的摘要（见 consolidate 守卫）；成功后标记自动清除。
	 * docKey 非法 → Error（分发层转 400）。
	 */
	resetDoc(docKey: string): void {
		if (docKey !== "global:profile" && !/^project:[^:]+:summary$/.test(docKey)) {
			throw new Error(`不可删除的文档：${docKey}（只能删除自动生成的画像 / 项目摘要）`);
		}
		// 三步一个事务：拍修订 / 删文档 / 写标记任一步失败整体回滚——
		// 2026-12-24 事故：曾因标记列缺失写失败，文档却已删、修订已留，用户看到「失败」但摘要没了
		this.store.runInTransaction(() => {
			this.store.createRevision("manual");
			this.store.deleteDoc(docKey);
			const cur = this.store.getTaskState();
			const regenerateDocs = [...new Set([...cur.regenerateDocs, docKey])];
			this.store.updateTaskState({ regenerateDocs, consolidationCursor: null });
		});
	}

	/**
	 * 修订前后对比：修订前 = 该修订快照（合并前状态）；修订后 = 时间上更晚的下一版修订快照，
	 * 若该修订已是最新则取当前库整理态。知识变更按 id 比对（新增 / 改写 / 失效 / 移除），
	 * 文档变更按 docKey 比对 content。修订不存在抛 Error（分发层转 400）。
	 */
	async getRevisionDiff(revisionId: string): Promise<MemoryCurationRevisionDiff> {
		const list = this.store.listRevisions();
		const idx = list.findIndex((r) => r.id === revisionId);
		if (idx < 0) throw new Error(`修订不存在：${revisionId}`);
		const meta = list[idx];
		const before = this.store.readRevisionSnapshot(revisionId);
		const after = idx > 0 ? this.store.readRevisionSnapshot(list[idx - 1].id) : this.store.currentSnapshot();
		const keys = [...new Set([...before.docs, ...after.docs].map((d) => d.doc_key))];
		return {
			id: meta.id,
			createdAt: meta.createdAt,
			kind: meta.kind,
			before: toDiffSide(before),
			after: toDiffSide(after),
			docsChanged: keys.filter(
				(key) => (before.docs.find((d) => d.doc_key === key)?.content ?? null) !== (after.docs.find((d) => d.doc_key === key)?.content ?? null),
			),
			knowledgeChanges: diffKnowledge(before.knowledge, after.knowledge),
		};
	}

	rollback(revisionId: string): string {
		this.store.restoreRevision(revisionId);
		// 用户显式回滚 = 不要再重新生成：清掉「待重生成」标记，否则下次整理会把找回的版本再重写一遍
		this.store.updateTaskState({ regenerateDocs: [] });
		const id = this.store.createRevision("rollback");
		scheduleIndexPendingMemories(new MemoryDao(this.deps.db));
		return id;
	}

	/**
	 * 运行一次整理。paused 且非 manual → skipped（合成记录，不落库）；
	 * 已有运行进行中（单飞）→ skipped；manual 允许在暂停时手动跑。
	 */
	async runNow(trigger: "timer" | "startup" | "manual" = "timer"): Promise<MemoryRunRecord> {
		if (this.running) return this.skippedRecord(trigger, "已有整理运行进行中（单飞）");
		const state = this.store.getTaskState();
		if (state.paused && trigger !== "manual") {
			return this.skippedRecord(trigger, "任务已暂停");
		}
		this.running = true;
		try {
			return await this.scan(trigger);
		} finally {
			this.running = false;
		}
	}

	/** skipped 的合成记录（不落库：暂停/单飞跳过不产生运行历史） */
	private skippedRecord(trigger: MemoryRunRecord["trigger"], reason: string): MemoryRunRecord {
		const now = this.nowFn();
		return {
			id: "",
			trigger,
			startedAt: now,
			finishedAt: now,
			status: "skipped",
			sessionsProcessed: 0,
			tokensIn: 0,
			tokensOut: 0,
			model: null,
			promptVersion: CURATION_PROMPT_VERSION,
			revisionId: null,
			error: reason,
			detail: null,
		};
	}

	/**
	 * 扫描执行体：崩溃恢复（清悬挂 running）→ 模型解析 → startRun →
	 * 保留清扫 → Phase1 提取 → Phase2 合并 → 终态与任务状态落库。
	 */
	private async scan(trigger: MemoryRunRecord["trigger"]): Promise<MemoryRunRecord> {
		const now = this.nowFn();
		// DB 锁：上次进程崩溃遗留的悬挂 running 一律标记失败（下次扫描重试）
		this.deps.db.run(
			"UPDATE memory_runs SET status = 'failed', error = ?, finished_at = ? WHERE status = 'running'",
			["进程中断（启动恢复标记失败）", now],
		);

		// 计量 runner：把每次模型调用的 tokens 累计到本次运行
		const meter = { tokensIn: 0, tokensOut: 0 };
		const metered: CurationModelRunner = {
			run: async (req) => {
				try {
					const res = await this.deps.modelRunner.run(req);
					meter.tokensIn += res.tokensIn;
					meter.tokensOut += res.tokensOut;
					return res;
				} catch (e) {
					// 空输出/错误响应也可能已消耗 token：带用量错误同样计入本次运行
					if (e instanceof CurationModelCallError) {
						meter.tokensIn += e.tokensIn;
						meter.tokensOut += e.tokensOut;
					}
					throw e;
				}
			},
		};

		const state = this.store.getTaskState();

		// 模型解析（规格 4.4.6）：失败 → 本次运行失败，不写任何数据
		let modelId: string;
		try {
			modelId = resolveCurationModel({
				configured: state.curationModel,
				providers: await this.deps.loadProviders(),
			});
		} catch (e) {
			const run = this.store.startRun(trigger, null, CURATION_PROMPT_VERSION);
			const error = `整理模型不可用：${errText(e)}`;
			this.store.finishRun(run.id, { status: "failed", finishedAt: now, error });
			this.recordFailure(now, error, this.store.getTaskState().consecutiveFailures);
			return { ...run, status: "failed", finishedAt: now, error };
		}

		const run = this.store.startRun(trigger, modelId, CURATION_PROMPT_VERSION);

		// 运行级失败信息（非空 = 本次运行失败）；held 单独记录（不算失败）
		let runError: string | null = null;
		let heldError: string | null = null;
		let revisionId: string | null = null;
		// 本次运行产出明细：提取会话清单由 Phase 1 累积，画像/项目摘要/知识明细由 Phase 2 合并结果填入
		let runDetail: MemoryRunDetail = { ...emptyConsolidationDetail(), extractedSessions: [] };
		let processed = 0;
		try {
			// 保留清扫（规格 4.4.5）：先扫再提取
			runRetentionSweep(this.store, now);

			// 先归一化项目身份：ProjectStore 项目 id → 记忆登记 id（memory_projects.id），
			// memories/memory_sessions/memory_docs 的 project_id 全部以记忆登记 id 为准
			await this.normalizeSessionProjectIds();

			// ---- Phase 1：会话提取 ----
			const candidates = await this.buildCandidates(now);
			const selected = selectExtractionCandidates(candidates, now);
			const batch = selected.slice(0, EXTRACTION_BATCH_LIMIT);
			processed = batch.length;
			const extracted: ConsolidationContext["newExtractions"] = [];
			const extractedSessions: MemoryRunDetail["extractedSessions"] = [];
			const { sessions: allSessions } = await this.deps.projectStore.load();
			const titleOf = new Map(allSessions.map((x) => [x.id, x.title]));
			let extractFailures = 0;
			let lastExtractError: string | null = null;
			for (const candidate of batch) {
				const result = await extractSession({
					candidate,
					model: metered,
					modelId,
					store: this.store,
					now,
				});
				if (result.ok) {
					extractedSessions.push({
						sessionId: candidate.sessionId,
						title: titleOf.get(candidate.sessionId) ?? candidate.sessionId,
						projectId: candidate.projectId,
						summary: result.record.sessionSummary,
					});
					extracted.push({
						sessionId: candidate.sessionId,
						sourceType: candidate.sourceType,
						projectId: candidate.projectId,
						projectKey: candidate.projectKey,
						rawMemory: result.record.rawMemory,
						sessionSummary: result.record.sessionSummary,
						keywords: result.record.keywords,
						// 画像线索随本批提取产物带入合并上下文（仅 interactive 会话非空）
						profileHints: result.record.profileHints ?? [],
						// 衔接裁定 2：interactive 标志按会话来源填充（唯一可作画像来源）
						interactive: candidate.source === "interactive",
					});
				} else {
					// 衔接裁定 1：{ok:false} 不写库（extract 内部）→ 由编排层落 failed 行，
					// updated_at=now 让下一轮按退避间隔跳过
					const existing =
						candidate.existing ?? this.store.getSession(candidate.sessionId) ?? null;
					this.store.upsertSession({
						sessionId: candidate.sessionId,
						sourceType: candidate.sourceType,
						sourceRef: candidate.sourceRef,
						projectId: candidate.projectId,
						status: "failed",
						rawMemory: existing?.rawMemory ?? "",
						sessionSummary: existing?.sessionSummary ?? "",
						keywords: existing?.keywords ?? "",
						profileHints: existing?.profileHints ?? [],
						extractedThrough: existing?.extractedThrough ?? null,
						usageCount: existing?.usageCount ?? 0,
						lastUsedAt: existing?.lastUsedAt ?? null,
						model: modelId,
						promptVersion: CURATION_PROMPT_VERSION,
						error: result.error,
						createdAt: existing?.createdAt ?? now,
						updatedAt: now,
					});
					extractFailures++;
					lastExtractError = result.error;
				}
			}
			// 候选非空且全部提取失败 → 视为运行失败（强烈暗示模型不可用）；
			// 部分成功 → 会话级错误留在 session.error，运行不算失败
			if (batch.length > 0 && extractFailures === batch.length) {
				runError = `本批 ${batch.length} 个会话提取全部失败：${lastExtractError ?? "未知错误"}`;
			}

			// ---- Phase 2：合并整理 ----
			// 合并对象 = 上次成功合并游标之后所有 status=extracted 的会话（含之前失败轮次已提取
			// 但尚未合并成功的会话；不只本批 8 条，避免合并失败后已提取内容永久丢失）
			const pendingExtractions = await this.collectUnconsolidatedExtractions();
			if (runError === null && pendingExtractions.length > 0) {
				const outcome = await this.consolidateAll(modelId, metered, pendingExtractions, now);
				runDetail = { ...outcome.detail, extractedSessions };
				if (outcome.status === "ok") {
					revisionId = outcome.revisionId ?? null;
				} else if (outcome.status === "held") {
					heldError = outcome.error ?? "改动过大已暂缓";
				} else {
					runError = outcome.error ?? "合并失败";
				}
			}
		} catch (e) {
			runError = `整理运行异常：${errText(e)}`;
		}

		const finishedAt = this.nowFn();
		if (runError !== null) {
			this.store.finishRun(run.id, {
				status: "failed",
				finishedAt,
				sessionsProcessed: processed,
				tokensIn: meter.tokensIn,
				tokensOut: meter.tokensOut,
				error: runError,
				detail: runDetail,
			});
			this.recordFailure(finishedAt, runError, this.store.getTaskState().consecutiveFailures);
			return { ...run, status: "failed", finishedAt, sessionsProcessed: processed, tokensIn: meter.tokensIn, tokensOut: meter.tokensOut, error: runError, detail: runDetail };
		}
		if (heldError !== null) {
			// 改动过大暂缓：不落库、保留提案记录；不算失败（不影响退避计数），也不重置
			this.store.finishRun(run.id, {
				status: "held",
				finishedAt,
				sessionsProcessed: processed,
				tokensIn: meter.tokensIn,
				tokensOut: meter.tokensOut,
				error: heldError,
				detail: runDetail,
			});
			this.store.updateTaskState({
				lastScanAt: finishedAt,
				nextScanAt: finishedAt + this.scanIntervalMs,
				lastError: heldError,
			});
			return { ...run, status: "held", finishedAt, sessionsProcessed: processed, tokensIn: meter.tokensIn, tokensOut: meter.tokensOut, error: heldError, detail: runDetail };
		}
		// 合并产物（新增/改写的知识）需要增量回填向量，否则语义检索可能搜不到
		if (revisionId !== null) scheduleIndexPendingMemories(new MemoryDao(this.deps.db));
		// 成功：重置失败退避
		this.store.finishRun(run.id, {
			status: "ok",
			finishedAt,
			sessionsProcessed: processed,
			tokensIn: meter.tokensIn,
			tokensOut: meter.tokensOut,
			revisionId,
			detail: runDetail,
		});
		this.store.updateTaskState({
			lastScanAt: finishedAt,
			nextScanAt: finishedAt + this.scanIntervalMs,
			consecutiveFailures: 0,
			lastSuccessAt: finishedAt,
			lastError: null,
		});
		return {
			...run,
			status: "ok",
			finishedAt,
			sessionsProcessed: processed,
			tokensIn: meter.tokensIn,
			tokensOut: meter.tokensOut,
			revisionId,
			detail: runDetail,
		};
	}

	/** 运行失败记账：consecutiveFailures+1、lastError；达到阈值自动暂停 */
	private recordFailure(now: number, error: string, prevFailures: number): void {
		const consecutiveFailures = prevFailures + 1;
		const paused =
			consecutiveFailures >= CONSECUTIVE_FAILURE_PAUSE
				? true
				: this.store.getTaskState().paused;
		this.store.updateTaskState({
			lastScanAt: now,
			nextScanAt: now + this.scanIntervalMs,
			consecutiveFailures,
			lastError: error,
			paused,
		});
	}

	/**
	 * 提取候选构造：
	 * - 活跃会话：projectStore 的会话记录过滤（已删/占位/IM 排除、闲置 ≥
	 *   EXTRACTION_IDLE_MS、transcript 可读），source 来自 deps.readSessionTranscript；
	 * - legacy 原料：memory_sessions 里 sourceType='legacy_execution' 且状态在
	 *   pending/failed/extracted（pruned/polluted/skipped 不再自动提取），正文经
	 *   readSessionTranscript（生产实现读旧 execution 正文）。
	 * 退避/同游标跳过统一交给 selectExtractionCandidates。
	 */
	/** 项目身份映射：ProjectStore 项目 id ↔ 记忆登记 id（memory_projects.id） */
	private async projectIdMappings(): Promise<{
		byStoreId: Map<string, string>;
		byRegistryId: Map<string, { name: string }>;
	}> {
		const { projects } = await this.deps.projectStore.load();
		const byStoreId = new Map<string, string>();
		const byRegistryId = new Map<string, { name: string }>();
		for (const p of projects) {
			if (!p.cwd) continue;
			const rid = resolveProjectKey(this.deps.db, p.cwd, {
				defaultWorkspaceDir: SYSTEM_PROJECT_CWD,
			});
			if (!rid) continue;
			byStoreId.set(p.id, rid);
			byRegistryId.set(rid, { name: p.name });
		}
		// 仅存在于记忆登记表的旧项目（已从 ProjectStore 移除/改路径）也要保留名称
		const rows = this.deps.db
			.query("SELECT DISTINCT id, label FROM memory_projects")
			.all() as Array<{ id: string; label: string }>;
		for (const r of rows) {
			if (!byRegistryId.has(r.id)) byRegistryId.set(r.id, { name: r.label });
		}
		return { byStoreId, byRegistryId };
	}

	/** 把 memory_sessions 里误写成 ProjectStore 项目 id 的 project_id 归一为记忆登记 id */
	private async normalizeSessionProjectIds(): Promise<void> {
		const { byStoreId } = await this.projectIdMappings();
		for (const [storeId, registryId] of byStoreId) {
			if (storeId === registryId) continue;
			this.deps.db.run(
				"UPDATE memory_sessions SET project_id = ? WHERE project_id = ?",
				[registryId, storeId],
			);
		}
	}

	/** 待合并的已提取会话（上次成功合并游标之后；含失败轮次遗留的 extracted 行） */
	private async collectUnconsolidatedExtractions(): Promise<ConsolidationContext["newExtractions"]> {
		const { sessions } = await this.deps.projectStore.load();
		const { byStoreId, byRegistryId } = await this.projectIdMappings();
		const taskState = this.store.getTaskState();
		// 用户删除了摘要待重生成：无视游标，纳入全部已提取会话作为重写原料
		const cursorRaw = taskState.regenerateDocs.length > 0 ? null : taskState.consolidationCursor;
		const cursor = cursorRaw ? Number(cursorRaw) : null;
		const rows = (
			cursor !== null && Number.isFinite(cursor)
				? this.deps.db
					.query("SELECT * FROM memory_sessions WHERE status = 'extracted' AND updated_at > ? ORDER BY updated_at, session_id")
					.all(cursor)
				: this.deps.db
					.query("SELECT * FROM memory_sessions WHERE status = 'extracted' ORDER BY updated_at, session_id")
					.all()
		) as Array<Record<string, any>>;
		const out: ConsolidationContext["newExtractions"] = [];
		for (const r of rows) {
			const rawPid = r.project_id as string | null;
			const pid = rawPid ? (byStoreId.get(rawPid) ?? rawPid) : null;
			if (!pid || !byRegistryId.has(pid)) {
				console.warn(`[memory-curation] 跳过无法归属项目的已提取会话 ${r.session_id}（project_id=${rawPid}）`);
				continue;
			}
			const sess = sessions.find((s) => s.id === r.session_id);
			const interactive =
				r.source_type !== "legacy_execution" &&
				sess?.source !== "scheduler" &&
				sess?.source !== "im";
			out.push({
				sessionId: r.session_id,
				sourceType: r.source_type,
				projectId: pid,
				projectKey: pid,
				rawMemory: r.raw_memory ?? "",
				sessionSummary: r.session_summary ?? "",
				keywords: r.keywords ?? "",
				profileHints: parseProfileHints(r.profile_hints),
				interactive,
			});
		}
		return clipExtractionBudget(out);
	}

	private async buildCandidates(now: number): Promise<SessionCandidate[]> {
		const candidates: SessionCandidate[] = [];
		const idleCutoff = now - EXTRACTION_IDLE_MS;
		const { sessions } = await this.deps.projectStore.load();
		const { byStoreId, byRegistryId } = await this.projectIdMappings();
		const activeStatus = new Set(["pending", "failed", "extracted"]);
		for (const s of sessions) {
			if (s.deletedAt || s.placeholder) continue;
			if (s.source === "im") continue;
			if (s.lastActivity > idleCutoff) continue;
			const existing = this.store.getSession(s.id) ?? null;
			if (existing && !activeStatus.has(existing.status)) continue;
			const transcript = await this.deps.readSessionTranscript(s.id, s.piSessionFile);
			if (!transcript || transcript.source === "im") continue;
			const content = transcript.content;
			if (!content || content.trim().length === 0) continue;
			if (!transcript.projectId) continue; // 无法归属 → fail-closed 不提取
			const pid = byStoreId.get(transcript.projectId) ?? transcript.projectId;
			if (!byRegistryId.has(pid)) continue; // 项目不可解析 → fail-closed
			candidates.push({
				sessionId: s.id,
				source: transcript.source,
				projectId: pid,
				sourceType: "session",
				sourceRef: s.piSessionFile,
				projectKey: pid,
				content,
				extractedThrough: existing?.extractedThrough ?? null,
				existing,
			});
		}
		for (const rec of this.store.listSessions()) {
			if (rec.sourceType !== "legacy_execution") continue;
			if (!activeStatus.has(rec.status)) continue;
			if (!rec.projectId) continue;
			const pid = byStoreId.get(rec.projectId) ?? rec.projectId;
			if (!byRegistryId.has(pid)) continue;
			const transcript = await this.deps.readSessionTranscript(rec.sessionId, rec.sourceRef);
			if (!transcript || transcript.source === "im") continue;
			const content = transcript.content;
			if (!content || content.trim().length === 0) continue;
			candidates.push({
				sessionId: rec.sessionId,
				source: "scheduler",
				projectId: pid,
				sourceType: "legacy_execution",
				sourceRef: rec.sourceRef,
				projectKey: pid,
				content,
				extractedThrough: rec.extractedThrough,
				existing: rec,
			});
		}
		return candidates;
	}

	/** 本次新提取涉及的项目的活跃知识行（合并上下文的 existingKnowledge） */
	private activeKnowledgeFor(projectId: string): Array<{
		id: string;
		title: string;
		content: string;
		tags: string;
		locked: number;
		origin: string;
	}> {
		const rows = this.deps.db
			.query(
				`SELECT id, title, content, tags, IFNULL(locked, 0) AS locked, IFNULL(origin, 'legacy') AS origin
                 FROM memories
                 WHERE kind = 'knowledge' AND project_id = ?
                   AND IFNULL(archived, 0) = 0 AND invalidated_at IS NULL`,
			)
			.all(projectId) as Array<{
			id: string;
			title: string;
			content: string;
			tags: string;
			locked: number;
			origin: string;
		}>;
		return rows;
	}

	/** 组装合并上下文并执行一次全局+项目合并 */
	private async consolidateAll(
		modelId: string,
		metered: CurationModelRunner,
		extracted: ConsolidationContext["newExtractions"],
		now: number,
	) {
		const { sessions } = await this.deps.projectStore.load();
		const { byRegistryId } = await this.projectIdMappings();
		// 规格 4.4.3 删除传播：软删会话 id 传入合并上下文——提示词呈现删除清单（模型
		// 被要求去掉只由该来源支撑的事实），守卫拒绝引用已删会话（已删内容不得借合并回流）
		const deletedSessionIds = sessions.filter((s) => s.deletedAt).map((s) => s.id);
		const touched = new Set(extracted.map((e) => e.projectId));
		const projectsCtx = [...touched]
			.map((rid) => {
				const info = byRegistryId.get(rid);
				if (!info) return null;
				return {
					projectId: rid,
					projectName: info.name,
					existingKnowledge: this.activeKnowledgeFor(rid),
					userNotes: this.store.getDoc(`project:${rid}:notes`)?.content ?? "",
					// 当前项目摘要正文喂给模型：在其基础上更新，而不是每次从零重写
					summary: this.store.getDoc(`project:${rid}:summary`)?.content ?? "",
				};
			})
			.filter((x): x is NonNullable<typeof x> => x !== null);
		// 画像线索只收 interactive 会话（scheduler / legacy / im 不代表用户画像）
		const profileHints = [
		...new Set(
		extracted
		.filter((e) => e.interactive === true)
		.flatMap((e) => e.profileHints ?? [])
		.filter((h) => h.trim().length > 0),
		),
		];
		return consolidate({
			store: this.store,
			model: metered,
			modelId,
			promptVersion: CURATION_PROMPT_VERSION,
			now,
			projects: projectsCtx,
			globalProfile: {
				content: this.store.getDoc("global:profile")?.content ?? "",
				userNotes: this.store.getDoc("global:notes")?.content ?? "",
			},
				profileHints,
				regenerateDocKeys: this.store.getTaskState().regenerateDocs,
			newExtractions: extracted,
			deletedSessionIds,
		});
	}
}

/** 快照 → 协议侧（camelCase，只带对比需要的字段） */
function toDiffSide(snap: RevisionSnapshot): MemoryCurationRevisionDiff["before"] {
	return {
		docs: snap.docs.map((d) => ({ docKey: d.doc_key, scope: d.scope, projectId: d.project_id, content: d.content })),
		knowledge: snap.knowledge.map((k) => ({
			id: k.id,
			title: k.title,
			content: k.content,
			projectId: k.project_id,
			tags: k.tags ?? "",
			invalidatedAt: k.invalidated_at,
			invalidatedReason: k.invalidated_reason,
		})),
	};
}

/** 按 id 比对两份快照的知识行：新增 / 改写 / 失效 / 移除 */
function diffKnowledge(before: RevisionSnapshot["knowledge"], after: RevisionSnapshot["knowledge"]): MemoryCurationRevisionDiff["knowledgeChanges"] {
	const b = new Map(before.map((k) => [k.id, k]));
	const a = new Map(after.map((k) => [k.id, k]));
	const brief = (k: RevisionSnapshot["knowledge"][number]) => ({ id: k.id, title: k.title, projectId: k.project_id ?? "" });
	const out: MemoryCurationRevisionDiff["knowledgeChanges"] = { added: [], updated: [], invalidated: [], removed: [] };
	for (const k of after) {
		const prev = b.get(k.id);
		if (!prev) {
			out.added.push(brief(k));
		} else if (prev.content !== k.content || prev.title !== k.title || prev.tags !== k.tags) {
			out.updated.push(brief(k));
		} else if (prev.invalidated_at === null && k.invalidated_at !== null) {
			out.invalidated.push({ ...brief(k), reason: k.invalidated_reason ?? "" });
		}
	}
	for (const k of before) {
		if (!a.has(k.id)) out.removed.push(brief(k));
	}
	return out;
}
