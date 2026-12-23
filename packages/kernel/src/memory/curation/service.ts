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
	EXTRACTION_BATCH_LIMIT,
	EXTRACTION_IDLE_MS,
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
import { consolidate, type ConsolidationContext } from "./consolidate";
import { runRetentionSweep } from "./retention";
import { CurationStore } from "./store";
import type { MemoryRunRecord } from "./types";
import { resolveProjectKey } from "../projects";
import { MemoryDao } from "../dao";
import { scheduleIndexPendingMemories } from "../vector-index";
import { KernelError, SYSTEM_PROJECT_CWD } from "@wa-pi/shared";
import type { Database } from "bun:sqlite";
import type { ProjectStore } from "../../project-store";
import type {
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
	getLastInteractiveModel: () => string | null;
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
	/** resolvedModel 短缓存：任务面板轮询 status 时避免每次请求读盘重算（loadProviders /
	 *  getLastInteractiveModel 都是同步 IO）；setModel 时清空 */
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
		const state = this.store.getTaskState();
		let resolvedModel: string | null;
		if (state.curationModel) {
			// 配置了任务级模型即直接用：不走解析链，也不读 providers（规格 4.4.6 解析顺序只针对 null）
			resolvedModel = state.curationModel;
		} else {
			const now = this.nowFn();
			if (
				this.resolvedCache &&
				now - this.resolvedCache.at < MemoryCurationService.RESOLVED_TTL_MS
			) {
				resolvedModel = this.resolvedCache.value;
			} else {
				try {
					resolvedModel =
						resolveCurationModel({
							configured: state.curationModel,
							providers: await this.deps.loadProviders(),
							lastInteractiveModel: this.deps.getLastInteractiveModel(),
						}) ?? null;
				} catch {
					resolvedModel = null; // 无 provider/模型：显示 null，run 时失败
				}
				this.resolvedCache = { value: resolvedModel, at: now };
			}
		}
		return {
			paused: state.paused,
			model: state.curationModel,
			resolvedModel,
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

	async setModel(model: string | null): Promise<void> {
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

	/** 修订元数据列表（不含快照正文，created_at 倒序） */
	listRevisions() {
		return this.store.listRevisions();
	}

	/**
	 * 回滚到修订快照（restoreRevision 一个事务恢复 docs/knowledge/sources，notes 永不覆盖），
	 * 回滚本身也记一版（kind=rollback）。修订不存在/快照损坏 → Error（分发层转 400）。
	 */
	rollback(revisionId: string): string {
		this.store.restoreRevision(revisionId);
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
				lastInteractiveModel: this.deps.getLastInteractiveModel(),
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
					extracted.push({
						sessionId: candidate.sessionId,
						sourceType: candidate.sourceType,
						projectId: candidate.projectId,
						projectKey: candidate.projectKey,
						rawMemory: result.record.rawMemory,
						sessionSummary: result.record.sessionSummary,
						keywords: result.record.keywords,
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
			});
			this.recordFailure(finishedAt, runError, this.store.getTaskState().consecutiveFailures);
			return { ...run, status: "failed", finishedAt, sessionsProcessed: processed, tokensIn: meter.tokensIn, tokensOut: meter.tokensOut, error: runError };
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
			});
			this.store.updateTaskState({
				lastScanAt: finishedAt,
				nextScanAt: finishedAt + this.scanIntervalMs,
				lastError: heldError,
			});
			return { ...run, status: "held", finishedAt, sessionsProcessed: processed, tokensIn: meter.tokensIn, tokensOut: meter.tokensOut, error: heldError };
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
		const cursorRaw = this.store.getTaskState().consolidationCursor;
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
				interactive,
			});
		}
		return out;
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
				};
			})
			.filter((x): x is NonNullable<typeof x> => x !== null);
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
			newExtractions: extracted,
			deletedSessionIds,
		});
	}
}
