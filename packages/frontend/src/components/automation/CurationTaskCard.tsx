import { useEffect, useMemo, useState } from "react";
import { CURATION_POLL_MS, REVISIONS_PAGE_SIZE, useCurationStore } from "../../store/curation";
import { useProvidersStore } from "../../store/providers";
import { useToastStore } from "../../store/toast";
import { useTranslation } from "../../i18n/useTranslation";
import { formatApiError } from "../../util/kernel-error";
import { resolveProviderSlug } from "@wa-pi/shared";
import type {
	MemoryCurationRevisionDiff,
	MemoryCurationRunDetail,
	MemoryCurationRunRecord,
} from "@wa-pi/shared";
import { Icon } from "../ui/Icon";
import { Modal } from "../ui/Modal";

/** 内置记忆整理任务在自动化侧栏的保留选中 id（不与用户任务文件名冲突） */
export const BUILTIN_CURATION_TASK_ID = "builtin:memory-curation";

/**
 * 自动化面板内置任务详情「记忆整理」。
 * 样式/结构与普通自动化任务详情（TaskDetailView）保持一致：顶部操作按钮、
 * 四宫格信息、状态条、提示词只读卡、运行历史与修订历史。
 *
 * 内置任务：无删除入口（后端对内置任务 405，UI 不提供任何删除按钮/菜单项）。
 * - 立即执行 → POST /api/memories/curation/run
 * - 暂停/恢复 → POST /api/memories/curation/pause
 * - 整理模型下拉（模型必选，已移除「跟随默认」空选项）→ PUT /api/memories/curation/model
 * - 只读提示词折叠展示（extraction/consolidation，无任何编辑控件）
 * - 运行历史每次显示处理会话数与 token 消耗
 */
export function CurationTaskCard() {
	const { t } = useTranslation();
	const {
		status,
		runs,
		revisions,
		loading,
		acting,
		running,
		fetchAll,
		fetchStatus,
		setPaused,
		setModel,
		runNow,
		rollback,
		revisionDiffs,
		fetchRevisionDiff,
		revisionsTotal,
		revisionsOffset,
		fetchRevisions,
	} = useCurationStore();
	const providers = useProvidersStore((s) => s.providers);
	// 只读提示词折叠默认收起（无编辑入口）
	const [promptsOpen, setPromptsOpen] = useState(false);
	const [revisionsOpen, setRevisionsOpen] = useState(false);
	/** 运行产出弹窗：当前查看的 run id */
	const [detailRunId, setDetailRunId] = useState<string | null>(null);
	/** 修订历史：当前展开前后对比的 revision id */
	const [expandedRevisionId, setExpandedRevisionId] = useState<string | null>(null);

	// 挂载拉一次；之后定时只拉 status 同步「整理中」（后台定时运行、刷新后丢的本地状态都靠它补回）；卸载停止
	useEffect(() => {
		void fetchAll();
		const timer = setInterval(() => void fetchStatus(), CURATION_POLL_MS);
		return () => clearInterval(timer);
	}, [fetchAll, fetchStatus]);

	// 模型选项（providerSlug/modelId），与 TaskEditForm 同源组装
	const modelOptions = useMemo(() => {
		const slugs: string[] = [];
		return providers.flatMap((p) => {
			const slug = resolveProviderSlug(p, slugs);
			slugs.push(slug);
			return p.models.map((m) => ({
				value: `${slug}/${m.id}`,
				label: `${p.name} / ${m.id}`,
			}));
		});
	}, [providers]);

	const paused = status?.paused ?? false;
	// 最近一次运行（后端按 startedAt 倒序返回）
	const lastRun: MemoryCurationRunRecord | null = runs[0] ?? null;
	// held 横幅只看最近一次运行：历史中的 held 不再打扰当前状态
	const heldRun = lastRun?.status === "held" ? lastRun : null;

	const fail = (err: unknown, fallback: string) => {
		const msg = formatApiError(err);
		useToastStore
			.getState()
			.add(msg === (err as Error)?.message ? fallback : msg, "error");
	};

	const onPauseToggle = () => {
		void setPaused(!paused).then((ok) => {
			if (!ok) fail(new Error("pause"), t("curation.pauseFailed"));
		});
	};

	const onModelChange = (value: string) => {
		// 模型必选：下拉无空选项，value 恒为具体模型（providerSlug/modelId）
		void setModel(value).then((ok) => {
			if (!ok) fail(new Error("model"), t("curation.modelFailed"));
		});
	};

	const onRunNow = () => {
		void runNow().then((result) => {
			if (result === "started") useToastStore.getState().add(t("curation.runDone"), "success");
			else if (result === "skipped") useToastStore.getState().add(t("curation.runSkipped"), "info");
			else fail(new Error("run"), t("curation.runFailed"));
		});
	};

	const onRollback = (revisionId: string) => {
		void rollback(revisionId).then((ok) => {
			if (ok) useToastStore.getState().add(t("curation.rollbackDone"), "success");
			else fail(new Error("rollback"), t("curation.rollbackFailed"));
		});
	};

	const fmtTime = (ts: number | null | undefined) =>
		ts ? new Date(ts).toLocaleString("zh-CN") : t("curation.never");

	const triggerText = (r: MemoryCurationRunRecord) =>
		r.trigger === "manual"
			? t("curation.triggerManual")
			: r.trigger === "startup"
				? t("curation.triggerStartup")
				: t("curation.triggerTimer");
	const statusText = (r: MemoryCurationRunRecord) => {
		switch (r.status) {
			case "ok":
				return t("curation.statusOk");
			case "failed":
				return t("curation.statusFailed");
			case "held":
				return t("curation.statusHeld");
			default:
				return t("curation.statusSkipped");
		}
	};
	const statusIcon = (r: MemoryCurationRunRecord) =>
		r.status === "ok"
			? { icon: "✓", color: "#4ade80" }
			: r.status === "failed"
				? { icon: "✕", color: "#f87171" }
				: r.status === "held"
					? { icon: "⚠", color: "#eab308" }
					: { icon: "⊘", color: "var(--text-tertiary)" };
	/** 修订类型：后端枚举 → 中文（不再原样显示 consolidation 之类）；
	 *  manual = 用户手动删除摘要前的快照（删除入口是唯一产出该类型的操作） */
	const kindText = (kind: string) => {
		switch (kind) {
			case "consolidation":
				return t("curation.kindConsolidation");
			case "manual":
				return t("curation.kindManual");
			case "rollback":
				return t("curation.kindRollback");
			default:
				return t("curation.kindMigration");
		}
	};
	const detailRun = detailRunId ? (runs.find((r) => r.id === detailRunId) ?? null) : null;
	// 修订历史分页：页码从 1 起；总页数至少 1（空列表不显示页脚）
	const revisionsPage = Math.floor(revisionsOffset / REVISIONS_PAGE_SIZE) + 1;
	const revisionsPages = Math.max(1, Math.ceil(revisionsTotal / REVISIONS_PAGE_SIZE));
	const onRevisionsPage = (delta: number) => {
		void fetchRevisions(Math.max(0, revisionsOffset + delta * REVISIONS_PAGE_SIZE));
	};
	const onExpandRevision = (revisionId: string) => {
		if (expandedRevisionId === revisionId) {
			setExpandedRevisionId(null);
			return;
		}
		setExpandedRevisionId(revisionId);
		void fetchRevisionDiff(revisionId);
	};

	return (
		<div data-testid="curation-task-card">
			{/* 操作按钮（与普通任务详情顶部按钮同款） */}
			<div className="flex justify-end items-center gap-2 mb-4">
				<span
					className="inline-flex items-center gap-1 mr-auto text-sm font-semibold text-primary"
				>
					🧠 {t("curation.taskName")}
					<span
						className="text-[10px] px-1.5 py-0.5 rounded font-normal"
						style={{ background: "var(--fill-muted)", color: "var(--text-secondary)" }}
						data-testid="curation-builtin-badge"
					>
						{t("curation.builtinBadge")}
					</span>
					<span
						className="text-[11px] font-normal ml-1"
						style={{ color: paused ? "var(--text-tertiary)" : "var(--accent)" }}
						data-testid="curation-pause-label"
					>
						{paused ? t("curation.paused") : t("curation.enabled")}
					</span>
				</span>
				<button
					onClick={() => {
						setRevisionsOpen(true);
						// 打开即刷新当前页：记忆页删摘要 / 回滚后面板可能一直未卸载，列表不能陈旧
						void fetchRevisions();
					}}
					data-testid="curation-revisions-btn"
					className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[calc(11px*var(--font-scale))] text-secondary transition-colors cursor-pointer hover:bg-surface-hover hover:text-primary"
				>
					{t("curation.revisionsTitle")}
				</button>
				{running && (
					<span
						data-testid="curation-running-chip"
						className="text-[10px] px-2 py-1 rounded self-center"
						style={{ background: "rgba(59,130,246,0.1)", color: "#60a5fa" }}
					>
						⟳ 执行中
					</span>
				)}
				<button
					onClick={onRunNow}
					disabled={acting || running}
					data-testid="curation-run-now"
					className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-[calc(11px*var(--font-scale))] text-secondary transition-colors ${
						acting || running
							? "opacity-50 cursor-not-allowed"
							: "cursor-pointer hover:bg-surface-hover hover:text-primary"
					}`}
				>
					<Icon name="play" size={11} />
					{t("curation.runNow")}
				</button>
				<button
					onClick={onPauseToggle}
					disabled={acting || !status}
					data-testid="curation-pause-switch"
					data-on={!paused ? "true" : "false"}
					title={
						paused
							? "恢复自动整理"
							: "暂停后不再自动扫描与调用模型"
					}
					className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-[calc(11px*var(--font-scale))] text-secondary transition-colors ${
						acting || !status
							? "opacity-50 cursor-not-allowed"
							: "cursor-pointer hover:bg-surface-hover hover:text-primary"
					}`}
				>
					<Icon name={paused ? "play" : "pause"} size={11} />
					{paused ? t("curation.resumeTask") : t("curation.pauseTask")}
				</button>
			</div>

			{/* held 提示：本次改动过大已暂缓 + 原因 */}
			{heldRun && (
				<div
					className="rounded-md px-3 py-2 mb-4 text-[11px] border border-hairline"
					style={{ background: "var(--warning-bg, rgba(234,179,8,0.12))", color: "var(--text-primary)" }}
					data-testid="curation-held-banner"
				>
					⚠ {t("curation.heldBanner")}
					{heldRun.error ? `：${t("curation.heldReason")} ${heldRun.error}` : ""}
				</div>
			)}

			{/* 四宫格信息（与普通任务详情 InfoCard 同款） */}
			<div className="grid grid-cols-2 gap-3 mb-4">
				<InfoCard
					label={t("curation.planLabel")}
					value={`🕐 ${t("curation.sidebarSubtitle")}${paused ? ` · ${t("curation.paused")}` : ""}`}
				/>
				<InfoCard label={t("curation.modelLabel")}>
					<select
						value={status?.model ?? ""}
						onChange={(e) => onModelChange(e.target.value)}
						disabled={acting || !status}
						className="w-full rounded-md px-2 py-1 text-xs outline-none border cursor-pointer disabled:opacity-50"
						style={{
							background: "var(--surface)",
							borderColor: "var(--hairline)",
							color: "var(--text-primary)",
						}}
						data-testid="curation-model-select"
					>
						{modelOptions.map((m) => (
							<option key={m.value} value={m.value}>
								{m.label}
							</option>
						))}
					</select>
				</InfoCard>
				<InfoCard label={t("curation.lastScan")} value={`🕐 ${fmtTime(status?.lastScanAt)}`} />
				<InfoCard label={t("curation.nextScan")} value={`⏱ ${fmtTime(status?.nextScanAt)}`} />
			</div>

			{/* 状态条：最近一次运行结果 + token 消耗 + 连续失败（与普通任务上下文状态条同款） */}
			<div
				data-testid="curation-status-strip"
				className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md mb-4 border border-hairline"
			>
				<span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
					{t("curation.lastRunShort")}
				</span>
				{running ? (
					<span className="text-[11px] inline-flex items-center gap-1" style={{ color: "#60a5fa" }}>
						⟳ 执行中…
					</span>
				) : lastRun ? (
					<>
						<span className="text-[11px]" style={{ color: "var(--text-primary)" }}>
							{triggerText(lastRun)} · {statusText(lastRun)}
						</span>
						<span
							className="text-[10px] px-1.5 py-0.5 rounded"
							style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
							data-testid="curation-last-tokens"
						>
							{t("curation.sessionsProcessed", { count: lastRun.sessionsProcessed })} ·{" "}
							{t("curation.tokens", { in: lastRun.tokensIn, out: lastRun.tokensOut })}
						</span>
						{lastRun.error && lastRun.status !== "held" && (
							<span className="text-[11px]" style={{ color: "#f87171" }}>
								{lastRun.error}
							</span>
						)}
					</>
				) : (
					<span className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
						{loading ? t("curation.loading") : t("curation.runsEmpty")}
					</span>
				)}
				{(status?.consecutiveFailures ?? 0) > 0 && (
					<span className="ml-auto text-[11px]" style={{ color: "var(--text-secondary)" }}>
						{t("curation.failures", { count: status?.consecutiveFailures ?? 0 })}
						{status?.lastError ? `：${status.lastError}` : ""}
					</span>
				)}
			</div>

			{/* 只读提示词（样式同任务指令卡；无任何编辑入口） */}
			<div
				className="rounded-md p-3 mb-4"
				style={{ background: "var(--surface-hover)" }}
				data-testid="curation-prompts"
				data-open={promptsOpen ? "true" : "false"}
			>
				<button
					onClick={() => setPromptsOpen((v) => !v)}
					className="text-[10px] cursor-pointer p-0 border-0 bg-transparent inline-flex items-center gap-1 mb-1.5"
					style={{ color: "var(--text-tertiary)" }}
					data-testid="curation-prompts-toggle"
				>
					{promptsOpen ? "▾" : "▸"} {t("curation.promptsTitle")}（{t("curation.promptVersion", { version: status?.prompts.version ?? "-" })}）
				</button>
				{promptsOpen && (
					<div className="space-y-3">
						<div>
							<div className="text-[10px] mb-1" style={{ color: "var(--text-tertiary)" }}>
								{t("curation.promptExtraction")}
							</div>
							<pre
								className="text-[11px] rounded-md p-2 overflow-auto whitespace-pre-wrap leading-relaxed"
								style={{ background: "var(--surface)", color: "var(--text-primary)", maxHeight: 180 }}
								data-testid="curation-prompt-extraction"
							>
								{status?.prompts.extraction ?? ""}
							</pre>
						</div>
						<div>
							<div className="text-[10px] mb-1" style={{ color: "var(--text-tertiary)" }}>
								{t("curation.promptConsolidation")}
							</div>
							<pre
								className="text-[11px] rounded-md p-2 overflow-auto whitespace-pre-wrap leading-relaxed"
								style={{ background: "var(--surface)", color: "var(--text-primary)", maxHeight: 180 }}
								data-testid="curation-prompt-consolidation"
							>
								{status?.prompts.consolidation ?? ""}
							</pre>
						</div>
					</div>
				)}
			</div>

			{/* 运行历史（最近执行样式：每行带状态图标、时间、触发方式、会话数、token 消耗、错误） */}
			<div data-testid="curation-runs-list" className="mb-4">
				<div className="text-[11px] mb-2" style={{ color: "var(--text-secondary)" }}>
					{t("curation.runsTitle")}
				</div>
				{runs.length === 0 ? (
					<div className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
						{loading ? t("curation.loading") : t("curation.runsEmpty")}
					</div>
				) : (
					runs.slice(0, 10).map((r) => {
						const visual = statusIcon(r);
						return (
							<div
								key={r.id}
								className="flex gap-2.5 p-2.5 rounded-md mb-1.5"
								style={{ background: "var(--surface-hover)" }}
								data-testid="curation-run-item"
							>
								<span style={{ color: visual.color }}>{visual.icon}</span>
								<div className="flex-1 min-w-0">
									<div className="text-xs flex flex-wrap gap-2" style={{ color: "var(--text-primary)" }}>
										<span>{new Date(r.startedAt).toLocaleString("zh-CN")}</span>
										<span style={{ color: "var(--text-secondary)" }}>{triggerText(r)}</span>
										<span>{statusText(r)}</span>
									</div>
									<div
										className="text-[10px] flex flex-wrap gap-2 mt-0.5"
										style={{ color: "var(--text-tertiary)" }}
									>
										<span>{t("curation.sessionsProcessed", { count: r.sessionsProcessed })}</span>
										<span data-testid="curation-run-tokens">
											{t("curation.tokens", { in: r.tokensIn, out: r.tokensOut })}
										</span>
										{r.error && r.status !== "held" && (
											<span style={{ color: "#f87171" }}>{r.error}</span>
										)}
									</div>
								</div>
								<button
									onClick={() => setDetailRunId(r.id)}
									className="text-[10px] px-2 py-0.5 rounded border cursor-pointer self-start disabled:opacity-50"
									style={{
										borderColor: "var(--hairline)",
										color: "var(--text-primary)",
										background: "transparent",
									}}
									data-testid={`curation-run-detail-${r.id}`}
								>
									{t("curation.viewDetail")}
								</button>
							</div>
						);
					})
				)}
			</div>

			{/* 修订历史弹窗（从操作栏按钮打开，不再常驻详情页） */}
			{revisionsOpen && (
				<Modal
					onClose={() => setRevisionsOpen(false)}
					width={640}
					data-testid="curation-revisions-modal"
				>
					<div
						className="flex items-center justify-between px-4 py-3 border-b border-hairline"
						data-testid="curation-revisions-modal-title"
					>
						<span className="text-sm font-semibold text-primary">
							{t("curation.revisionsTitle")}
						</span>
						<button
							onClick={() => setRevisionsOpen(false)}
							className="text-tertiary text-xs"
							data-testid="curation-revisions-close"
							aria-label={t("common.close")}
						>
							✕
						</button>
					</div>
					<div
						className="overflow-y-auto p-4"
						style={{ maxHeight: "70vh" }}
						data-testid="curation-revisions-list"
					>
						{revisions.length === 0 ? (
							<div className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
								{loading ? t("curation.loading") : t("curation.revisionsEmpty")}
							</div>
						) : (
							revisions.map((rev) => (
								<div key={rev.id}>
									<div
										className="flex items-center gap-2 p-2.5 rounded-md mb-1.5 text-[11px]"
										style={{ background: "var(--surface-hover)" }}
										data-testid="curation-revision-item"
									>
										<span style={{ color: "var(--text-secondary)" }}>
											{new Date(rev.createdAt).toLocaleString("zh-CN")}
										</span>
										<span style={{ color: "var(--text-primary)" }}>{kindText(rev.kind)}</span>
										<span className="flex-1" />
										<button
											onClick={() => onExpandRevision(rev.id)}
											className="text-[10px] px-2 py-0.5 rounded border cursor-pointer"
											style={{
												borderColor: "var(--hairline)",
												color: "var(--text-primary)",
												background: "transparent",
											}}
											data-testid={`curation-revision-expand-${rev.id}`}
										>
											{expandedRevisionId === rev.id ? t("curation.collapse") : t("curation.expand")}
										</button>
										<button
											onClick={() => onRollback(rev.id)}
											disabled={acting}
											className="text-[10px] px-2 py-0.5 rounded border cursor-pointer disabled:opacity-50"
											style={{
												borderColor: "var(--hairline)",
												color: "var(--text-primary)",
												background: "transparent",
											}}
											data-testid={`curation-rollback-${rev.id}`}
										>
											{t("curation.rollback")}
										</button>
									</div>
									{expandedRevisionId === rev.id &&
										(revisionDiffs[rev.id] ? (
											<RevisionDiffView diff={revisionDiffs[rev.id]} testId={`curation-revision-diff-${rev.id}`} />
										) : (
											<div className="text-[11px] px-2.5 pb-2 mb-1.5" style={{ color: "var(--text-tertiary)" }}>
												{t("curation.loading")}
											</div>
										))}
								</div>
							))
							)}
						</div>
					{/* 分页页脚：总数 + 页码 + 上一页/下一页（空列表不显示） */}
					{revisionsTotal > 0 && (
						<div
							className="flex items-center justify-between px-4 py-2 border-t border-hairline"
							data-testid="curation-revisions-footer"
						>
							<span className="text-[11px]" style={{ color: "var(--text-secondary)" }} data-testid="curation-revisions-page-info">
								{t("curation.revisionsPageInfo", { total: revisionsTotal, page: revisionsPage, pages: revisionsPages })}
							</span>
							<div className="flex gap-2">
								<button
									onClick={() => onRevisionsPage(-1)}
									disabled={revisionsOffset <= 0 || loading}
									className="text-[10px] px-2 py-0.5 rounded border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
									style={{ borderColor: "var(--hairline)", color: "var(--text-primary)", background: "transparent" }}
									data-testid="curation-revisions-prev"
								>
									{t("curation.prevPage")}
								</button>
								<button
									onClick={() => onRevisionsPage(1)}
									disabled={revisionsOffset + REVISIONS_PAGE_SIZE >= revisionsTotal || loading}
									className="text-[10px] px-2 py-0.5 rounded border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
									style={{ borderColor: "var(--hairline)", color: "var(--text-primary)", background: "transparent" }}
									data-testid="curation-revisions-next"
								>
									{t("curation.nextPage")}
								</button>
							</div>
						</div>
					)}
				</Modal>
			)}

			{/* 运行产出弹窗：这次整理到底干了什么 */}
				{detailRun && (
					<Modal onClose={() => setDetailRunId(null)} width={720} data-testid="curation-run-detail-modal">
						<div className="flex items-center justify-between px-4 py-3 border-b border-hairline">
							<span className="text-sm font-semibold text-primary">
								{t("curation.runDetailTitle")} · {new Date(detailRun.startedAt).toLocaleString("zh-CN")} · {statusText(detailRun)}
							</span>
							<button onClick={() => setDetailRunId(null)} className="text-tertiary text-xs" aria-label={t("common.close")}>
								✕
							</button>
						</div>
						<div className="overflow-y-auto p-4" style={{ maxHeight: "70vh" }}>
							{detailRun.detail ? <RunDetailBody detail={detailRun.detail} /> : (
								<div className="text-[11px]" style={{ color: "var(--text-tertiary)" }} data-testid="curation-run-detail-empty">
									{t("curation.runDetailEmpty")}
								</div>
							)}
						</div>
					</Modal>
				)}
	</div>
	);
}

function InfoCard({
	label,
	value,
	children,
}: {
	label: string;
	value?: string;
	children?: React.ReactNode;
}) {
	return (
		<div className="rounded-md p-2.5" style={{ background: "var(--surface-hover)" }}>
			<div className="text-[10px] mb-0.5" style={{ color: "var(--text-tertiary)" }}>
				{label}
			</div>
			{children ?? (
				<div className="text-xs" style={{ color: "var(--text-primary)" }}>
					{value}
				</div>
			)}
		</div>
	);
}

/** 前后并排的两栏文本（窄屏堆叠由 flex-wrap 兜底） */
function BeforeAfter({ before, after }: { before: string; after: string }) {
	const { t } = useTranslation();
	const box = (title: string, body: string) => (
		<div className="flex-1 min-w-[220px]">
			<div className="text-[10px] mb-1" style={{ color: "var(--text-tertiary)" }}>
				{title}
			</div>
			<pre
				className="text-[11px] rounded-md p-2 m-0 overflow-auto whitespace-pre-wrap leading-relaxed"
				style={{ background: "var(--surface)", color: "var(--text-primary)", maxHeight: 220, border: "1px solid var(--hairline)" }}
			>
				{body || "—"}
			</pre>
		</div>
	);
	return (
		<div className="flex flex-wrap gap-2">
			{box(t("curation.before"), before)}
			{box(t("curation.after"), after)}
		</div>
	);
}

const sectionTitle = (s: string) => (
	<div className="text-[11px] font-semibold mt-3 mb-1.5" style={{ color: "var(--text-secondary)" }}>
		{s}
	</div>
);
const preBox = (body: string) => (
	<pre
		className="text-[11px] rounded-md p-2 m-0 overflow-auto whitespace-pre-wrap leading-relaxed"
		style={{ background: "var(--surface)", color: "var(--text-primary)", maxHeight: 220, border: "1px solid var(--hairline)" }}
	>
		{body}
	</pre>
);

/** 运行产出明细：提取会话 / 画像前后 / 项目摘要前后 / 知识增删改 / 被拒 op / 暂缓提案 */
function RunDetailBody({ detail }: { detail: MemoryCurationRunDetail }) {
	const { t } = useTranslation();
	const k = detail.knowledge;
	const knowledgeCount = k.added.length + k.updated.length + k.invalidated.length + k.merged.length;
	const muted = { color: "var(--text-tertiary)" } as const;
	return (
		<div className="text-[11px]" style={{ color: "var(--text-primary)" }}>
			{detail.held && (
				<div
					className="rounded-md px-3 py-2 mb-2 border border-hairline"
					style={{ background: "var(--warning-bg, rgba(234,179,8,0.12))" }}
					data-testid="curation-run-detail-held"
				>
					⚠ {t("curation.statusHeld")} · {t("curation.heldReason")}：{detail.held.reason}
				</div>
			)}
			{sectionTitle(t("curation.detailExtracted", { count: detail.extractedSessions.length }))}
			{detail.extractedSessions.length === 0 ? (
				<span style={muted}>—</span>
			) : (
				<ul className="m-0 p-0 list-none space-y-1">
					{detail.extractedSessions.map((s) => (
						<li key={s.sessionId} className="flex gap-2">
							<span style={{ color: "var(--text-secondary)" }}>{s.title}</span>
							<span style={muted}>—</span>
							<span>{s.summary}</span>
						</li>
					))}
				</ul>
			)}
			{sectionTitle(t("curation.detailProfile"))}
			{detail.profile ? (
				<BeforeAfter before={detail.profile.before} after={detail.profile.after} />
			) : (
				<span style={muted}>{t("curation.detailUnchanged")}</span>
			)}
			{sectionTitle(t("curation.detailProjectSummaries"))}
			{detail.projectSummaries.length === 0 ? (
				<span style={muted}>{t("curation.detailUnchanged")}</span>
			) : (
				detail.projectSummaries.map((p) => (
					<div key={p.projectId} className="mb-2">
						<div className="text-[10px] mb-1" style={{ color: "var(--text-secondary)" }}>
							{p.projectName}
						</div>
						<BeforeAfter before={p.before} after={p.after} />
					</div>
				))
			)}
			{sectionTitle(t("curation.detailKnowledge", { count: knowledgeCount }))}
			{knowledgeCount === 0 ? (
				<span style={muted}>{t("curation.detailUnchanged")}</span>
			) : (
				<ul className="m-0 p-0 list-none space-y-1">
					{k.added.map((x) => (
						<li key={`a-${x.id}`}><span style={{ color: "#4ade80" }}>＋</span> {x.title}</li>
					))}
					{k.updated.map((x) => (
						<li key={`u-${x.id}`}><span style={{ color: "#60a5fa" }}>～</span> {x.title}</li>
					))}
					{k.invalidated.map((x) => (
						<li key={`i-${x.id}`}>
							<span style={{ color: "#f87171" }}>－</span> {x.title}
							<span style={muted}>（{x.reason}{x.replacedBy ? ` → ${x.replacedBy}` : ""}）</span>
						</li>
					))}
					{k.merged.map((x) => (
						<li key={`m-${x.id}`}>
							<span style={{ color: "#eab308" }}>⇉</span> {x.title}
							<span style={muted}>（{t("curation.detailMergedFrom", { count: x.fromIds.length })}）</span>
						</li>
					))}
				</ul>
			)}
			{detail.held && (
				<>
					{sectionTitle(t("curation.detailHeldProposal"))}
					{preBox(JSON.stringify(detail.held.proposal, null, 2))}
				</>
			)}
			{detail.rejectedOps.length > 0 && (
				<>
					{sectionTitle(t("curation.detailRejected", { count: detail.rejectedOps.length }))}
					<ul className="m-0 p-0 list-none space-y-1">
						{detail.rejectedOps.map((r, i) => (
							<li key={i} style={{ color: "var(--text-secondary)" }}>
								<span style={{ color: "#f87171" }}>✕</span> {r.op} · {r.reason}
							</li>
						))}
					</ul>
				</>
			)}
		</div>
	);
}

/** 修订前后对比：画像 / 各项目摘要（按 docKey 分块）+ 知识变更清单 */
function RevisionDiffView({ diff, testId }: { diff: MemoryCurationRevisionDiff; testId: string }) {
	const { t } = useTranslation();
	const labelOf = (d: { docKey: string }) => {
		if (d.docKey === "global:profile") return t("curation.docProfile");
		if (d.docKey === "global:notes") return t("curation.docGlobalNotes");
		if (d.docKey.endsWith(":summary")) return t("curation.docProjectSummary");
		if (d.docKey.endsWith(":notes")) return t("curation.docProjectNotes");
		return d.docKey;
	};
	// 只展示有变化的文档（docsChanged），after 优先、before 补缺
	const changed = new Set(diff.docsChanged);
	const docs = [...diff.after.docs, ...diff.before.docs.filter((b) => !diff.after.docs.some((a) => a.docKey === b.docKey))].filter(
		(d) => changed.has(d.docKey),
	);
	const c = diff.knowledgeChanges;
	const knowledgeCount = c.added.length + c.updated.length + c.invalidated.length + c.removed.length;
	const muted = { color: "var(--text-tertiary)" } as const;
	return (
		<div className="p-2.5 mb-1.5 rounded-md text-[11px] border border-hairline" style={{ background: "var(--surface)" }} data-testid={testId}>
			{docs.length === 0 && knowledgeCount === 0 ? (
				<span style={muted}>{t("curation.detailUnchanged")}</span>
			) : (
				<>
					{docs.map((d) => {
						const before = diff.before.docs.find((x) => x.docKey === d.docKey)?.content ?? "";
						// 后态只认 after 快照：已删文档（只在 before 里）后态为空 → 显示「—」，不能拿前态内容充当
						const after = diff.after.docs.find((x) => x.docKey === d.docKey)?.content ?? "";
						return (
							<div key={d.docKey} className="mb-2">
								<div className="text-[10px] mb-1" style={{ color: "var(--text-secondary)" }}>
									{labelOf(d)}
								</div>
								<BeforeAfter before={before} after={after} />
							</div>
						);
					})}
					{knowledgeCount > 0 && (
						<>
							{sectionTitle(t("curation.detailKnowledge", { count: knowledgeCount }))}
							<ul className="m-0 p-0 list-none space-y-1">
								{c.added.map((x) => (
									<li key={`a-${x.id}`}><span style={{ color: "#4ade80" }}>＋</span> {x.title}</li>
								))}
								{c.updated.map((x) => (
									<li key={`u-${x.id}`}><span style={{ color: "#60a5fa" }}>～</span> {x.title} · {t("curation.detailUpdated")}</li>
								))}
								{c.invalidated.map((x) => (
									<li key={`i-${x.id}`}><span style={{ color: "#f87171" }}>－</span> {x.title} <span style={muted}>（{x.reason}）</span></li>
								))}
								{c.removed.map((x) => (
									<li key={`r-${x.id}`}><span style={muted}>⊘</span> {x.title} · {t("curation.detailRemoved")}</li>
								))}
							</ul>
						</>
					)}
				</>
			)}
		</div>
	);
}
