import { useEffect, useMemo, useState } from "react";
import { useCurationStore } from "../../store/curation";
import { useProvidersStore } from "../../store/providers";
import { useToastStore } from "../../store/toast";
import { useTranslation } from "../../i18n/useTranslation";
import { formatApiError } from "../../util/kernel-error";
import { SwitchButton } from "../SwitchButton";
import { resolveProviderSlug } from "@wa-pi/shared";
import type { MemoryCurationRunRecord } from "@wa-pi/shared";

/** 内置记忆整理任务在自动化侧栏的保留选中 id（不与用户任务文件名冲突） */
export const BUILTIN_CURATION_TASK_ID = "builtin:memory-curation";

/**
 * 自动化面板内置任务卡片「记忆整理」。
 *
 * 内置任务：无删除入口（后端对内置任务 405，UI 不提供任何删除按钮/菜单项）。
 * - 暂停/恢复开关 → POST /api/memories/curation/pause
 * - 整理模型下拉（含「跟随默认（解析为 xxx）」）→ PUT /api/memories/curation/model
 * - 只读提示词折叠展示（extraction/consolidation，无任何编辑控件）
 * - 最近运行 held → 「本次改动过大已暂缓」+ 原因
 * - 上次/下次扫描、最近一次运行的处理条数/token、错误信息
 * - 运行历史、修订列表与回滚、手动运行
 */
export function CurationTaskCard() {
	const { t } = useTranslation();
	const {
		status,
		runs,
		revisions,
		loading,
		acting,
		fetchAll,
		setPaused,
		setModel,
		runNow,
		rollback,
	} = useCurationStore();
	const providers = useProvidersStore((s) => s.providers);
	// 只读提示词折叠默认收起（details/summary 原生折叠，无编辑入口）
	const [promptsOpen, setPromptsOpen] = useState(false);

	useEffect(() => {
		void fetchAll();
	}, [fetchAll]);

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
		void setModel(value === "" ? null : value).then((ok) => {
			if (!ok) fail(new Error("model"), t("curation.modelFailed"));
		});
	};

	const onRunNow = () => {
		void runNow().then((ok) => {
			if (ok) useToastStore.getState().add(t("curation.runDone"), "success");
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

	const labelStyle: React.CSSProperties = {
		color: "var(--text-secondary)",
	};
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

	return (
		<div
			className="rounded-lg border p-3"
			style={{ borderColor: "var(--hairline)", background: "var(--surface)" }}
			data-testid="curation-task-card"
		>
			{/* 标题行：任务名 + 内置徽标 + 开关 + 状态文案 + 手动运行 */}
			<div className="flex items-center gap-2">
				<span className="text-sm font-semibold text-primary">🧠 {t("curation.taskName")}</span>
				<span
					className="text-[10px] px-1.5 py-0.5 rounded"
					style={{ background: "var(--fill-muted)", color: "var(--text-secondary)" }}
					data-testid="curation-builtin-badge"
				>
					{t("curation.builtinBadge")}
				</span>
				<span className="ml-auto flex items-center gap-2">
					<span
						className="text-[11px]"
						style={{ color: "var(--text-secondary)" }}
						data-testid="curation-pause-label"
					>
						{paused ? t("curation.paused") : t("curation.running")}
					</span>
					<SwitchButton
						on={!paused}
						onClick={onPauseToggle}
						testId="curation-pause-switch"
					/>
					<button
						onClick={onRunNow}
						disabled={acting}
						className="text-[10px] px-2 py-0.5 rounded border-0 cursor-pointer disabled:opacity-50"
						style={{ background: "var(--accent)", color: "white" }}
						data-testid="curation-run-now"
					>
						{t("curation.runNow")}
					</button>
				</span>
			</div>

			{/* held 提示：本次改动过大已暂缓 + 原因 */}
			{heldRun && (
				<div
					className="mt-2 rounded px-2.5 py-1.5 text-[11px]"
					style={{ background: "var(--warning-bg, rgba(234,179,8,0.12))", color: "var(--text-primary)" }}
					data-testid="curation-held-banner"
				>
					⚠ {t("curation.heldBanner")}
					{heldRun.error ? `：${t("curation.heldReason")} ${heldRun.error}` : ""}
				</div>
			)}

			{/* 连续失败 / 最近错误 */}
			{(status?.consecutiveFailures ?? 0) > 0 && (
				<div className="mt-2 text-[11px]" style={{ color: "var(--text-secondary)" }}>
					{t("curation.failures", { count: status?.consecutiveFailures ?? 0 })}
					{status?.lastError ? `：${status.lastError}` : ""}
				</div>
			)}

			{/* 模型选择 + 扫描时间 */}
			<div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
				<span className="flex items-center gap-1.5">
					<span style={labelStyle}>{t("curation.modelLabel")}</span>
					<select
						value={status?.model ?? ""}
						onChange={(e) => onModelChange(e.target.value)}
						disabled={acting || !status}
						className="rounded-md px-2 py-1 text-[11px] outline-none border cursor-pointer"
						style={{
							background: "var(--surface-hover)",
							borderColor: "var(--hairline)",
							color: "var(--text-primary)",
						}}
						data-testid="curation-model-select"
					>
						<option value="">
							{status?.resolvedModel
								? t("curation.followDefault", { model: status.resolvedModel })
								: t("curation.followDefaultNone")}
						</option>
						{modelOptions.map((m) => (
							<option key={m.value} value={m.value}>
								{m.label}
							</option>
						))}
					</select>
				</span>
				<span style={labelStyle}>
					{t("curation.lastScan")}：{fmtTime(status?.lastScanAt)}
				</span>
				<span style={labelStyle}>
					{t("curation.nextScan")}：{fmtTime(status?.nextScanAt)}
				</span>
				{lastRun && (
					<span style={labelStyle}>
						{t("curation.sessionsProcessed", { count: lastRun.sessionsProcessed })} ·{" "}
						{t("curation.tokens", { in: lastRun.tokensIn, out: lastRun.tokensOut })}
					</span>
				)}
			</div>

			{/* 只读提示词（折叠，无任何编辑入口） */}
			<div
				className="mt-2.5"
				data-testid="curation-prompts"
				data-open={promptsOpen ? "true" : "false"}
			>
				<button
					onClick={() => setPromptsOpen((v) => !v)}
					className="text-[11px] px-0 border-0 bg-transparent cursor-pointer p-0"
					style={{ color: "var(--text-secondary)" }}
					data-testid="curation-prompts-toggle"
				>
					{promptsOpen ? "▾" : "▸"} {t("curation.promptsTitle")}（{t("curation.promptVersion", { version: status?.prompts.version ?? "-" })}）
				</button>
				{promptsOpen && (
					<div className="mt-1.5 space-y-2">
						<div>
							<div className="text-[11px] mb-0.5" style={labelStyle}>
								{t("curation.promptExtraction")}
							</div>
							<pre
								className="text-[11px] rounded p-2 overflow-auto whitespace-pre-wrap"
								style={{ background: "var(--surface-hover)", color: "var(--text-primary)", maxHeight: 160 }}
								data-testid="curation-prompt-extraction"
							>
								{status?.prompts.extraction ?? ""}
							</pre>
						</div>
						<div>
							<div className="text-[11px] mb-0.5" style={labelStyle}>
								{t("curation.promptConsolidation")}
							</div>
							<pre
								className="text-[11px] rounded p-2 overflow-auto whitespace-pre-wrap"
								style={{ background: "var(--surface-hover)", color: "var(--text-primary)", maxHeight: 160 }}
								data-testid="curation-prompt-consolidation"
							>
								{status?.prompts.consolidation ?? ""}
							</pre>
						</div>
					</div>
				)}
			</div>

			{/* 运行历史 + 修订列表（左右两栏，窄屏换行） */}
			<div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3">
				<div data-testid="curation-runs-list">
					<div className="text-[11px] mb-1 font-medium" style={labelStyle}>
						{t("curation.runsTitle")}
					</div>
					{runs.length === 0 ? (
						<div className="text-[11px]" style={labelStyle}>
							{loading ? t("curation.loading") : t("curation.runsEmpty")}
						</div>
					) : (
						<ul className="space-y-1">
							{runs.slice(0, 5).map((r) => (
								<li key={r.id} className="text-[11px]" data-testid="curation-run-item">
									<span style={labelStyle}>{new Date(r.startedAt).toLocaleString("zh-CN")}</span>{" "}
									<span>{triggerText(r)}</span>{" "}
									<span style={{ color: r.status === "ok" ? "var(--text-secondary)" : "var(--text-primary)" }}>
										{statusText(r)}
									</span>
									{r.error && r.status !== "held" ? (
										<span style={labelStyle}>：{r.error}</span>
									) : null}
								</li>
							))}
						</ul>
					)}
				</div>
				<div data-testid="curation-revisions-list">
					<div className="text-[11px] mb-1 font-medium" style={labelStyle}>
						{t("curation.revisionsTitle")}
					</div>
					{revisions.length === 0 ? (
						<div className="text-[11px]" style={labelStyle}>
							{loading ? t("curation.loading") : t("curation.revisionsEmpty")}
						</div>
					) : (
						<ul className="space-y-1">
							{revisions.map((rev) => (
								<li key={rev.id} className="flex items-center gap-2 text-[11px]" data-testid="curation-revision-item">
									<span style={labelStyle}>{new Date(rev.createdAt).toLocaleString("zh-CN")}</span>
									<span>{rev.kind}</span>
									<button
										onClick={() => onRollback(rev.id)}
										disabled={acting}
										className="text-[10px] px-2 py-0.5 rounded border cursor-pointer disabled:opacity-50"
										style={{ borderColor: "var(--hairline)", color: "var(--text-primary)", background: "transparent" }}
										data-testid={`curation-rollback-${rev.id}`}
									>
										{t("curation.rollback")}
									</button>
								</li>
							))}
						</ul>
					)}
				</div>
			</div>
		</div>
	);
}
