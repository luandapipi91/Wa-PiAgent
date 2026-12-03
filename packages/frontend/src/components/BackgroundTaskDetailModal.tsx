// BackgroundTaskDetailModal — 后台任务详情弹窗（background_run 内联卡片「详情」入口）。
// 复用 SubagentTranscriptModal 的弹窗基座（ui/Modal + 拖拽把手标题栏 + flex 列布局）。
// 记录从 useBackgroundTasksStore 按 taskId 读（SSE background-task:changed → upsert
// 即实时刷新）；记录不存在（已删除）→ onClose() 并返回 null（接口约定）。
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BackgroundTaskRecord } from "@wa-pi/shared";
import { useBackgroundTasksStore } from "../store/background-tasks";
import { useTranslation } from "../i18n/useTranslation";
import { Modal } from "./ui/Modal";
import { Icon } from "./ui/Icon";
import { openFileOrPreview } from "../open-file-preview";
import { useLiveElapsed } from "./blocks/useLiveElapsed";
import { formatDuration } from "./blocks/ShellOutputView";
import { backgroundTaskVisual } from "./blocks/BackgroundTaskCard";

interface Props {
	sessionId: string;
	taskId: string;
	onClose: () => void;
}

/** 输出尾部最多渲染的行数（与内联卡片 TAIL_MAX_LINES 同口径） */
const TAIL_MAX_LINES = 20;
const DASH = "—";

/** 时间显示照 automation/ExecutionRecords.tsx 的格式；locale 由调用方按当前语言传入 */
const fmtTime = (iso: string, locale?: string) =>
	new Date(iso).toLocaleString(locale);

/** 取消方 → i18n key（超出四种已知值的兜底由调用方显示原文） */
const CANCEL_BY_KEYS: Record<string, string> = {
	user: "background.detail.cancelBy.user",
	agent: "background.detail.cancelBy.agent",
	stop: "background.detail.cancelBy.stop",
	"session-delete": "background.detail.cancelBy.session-delete",
};

/** 元信息网格的一行（grid 两列：label + value） */
function MetaRow({ label, children }: { label: string; children: ReactNode }) {
	return (
		<>
			<span className="text-tertiary whitespace-nowrap">{label}</span>
			<span className="text-secondary break-all min-w-0">{children}</span>
		</>
	);
}

export function BackgroundTaskDetailModal({
	sessionId,
	taskId,
	onClose,
}: Props) {
	const { t, i18n } = useTranslation();
	// 时间 locale 按当前语言：zh 开头 → zh-CN，否则交给运行时按环境决定
	const timeLocale = i18n.language?.startsWith("zh") ? "zh-CN" : undefined;
	const task = useBackgroundTasksStore(
		(s) => s.tasksBySession[sessionId]?.[taskId],
	);
	const cancel = useBackgroundTasksStore((s) => s.cancel);
	const remove = useBackgroundTasksStore((s) => s.remove);

	// 记录被删除（本弹窗删除成功 / 会话侧清理）→ 自动关闭
	useEffect(() => {
		if (!task) onClose();
	}, [task, onClose]);

	// 复制命令：成功后按钮文案短暂变「已复制」（1.5s），失败 console.warn 且文案不变；
	// 定时器在卸载时清理。
	const [copied, setCopied] = useState(false);
	const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (copyTimer.current) clearTimeout(copyTimer.current);
		},
		[],
	);

	// 耗时：running 用 useLiveElapsed 按 startedAt 本地每秒推算；终态冻结
	// finishedAt - startedAt（缺 finishedAt 显示「—」）。
	const startedAtMs = task ? Date.parse(task.startedAt) : undefined;
	const isRunning = task?.status === "running";
	// 日志已被定期清理（任务结束 3 天后）：不再提供任何「打开输出」，输出区给提示
	const outputPruned = !!task?.outputPrunedAt;
	const elapsedSeconds = useLiveElapsed(undefined, !!isRunning, startedAtMs);

	if (!task) return null;

	const visual = backgroundTaskVisual(task.status);
	const tailLines = task.outputTail?.slice(-TAIL_MAX_LINES) ?? [];

	// 回写状态文案：无 writeBack 按 running / cancelled / interrupted 区分；
	// 未知 status 值显示 reason 或状态原文（不崩）。
	let writeBackText = DASH;
	if (!task.writeBack) {
		if (isRunning) writeBackText = t("background.detail.writeBack.none");
		else if (task.status === "cancelled" || task.status === "interrupted")
			writeBackText = t("background.detail.writeBack.notApplicable");
	} else {
		const wb = task.writeBack;
		if (wb.status === "pending") writeBackText = t("background.detail.writeBack.pending");
		else if (wb.status === "sent")
			writeBackText = t("background.detail.writeBack.sent", {
				time: fmtTime(wb.at, timeLocale),
			});
		else if (wb.status === "skipped")
			writeBackText = t("background.detail.writeBack.skipped");
		else if (wb.status === "failed")
			writeBackText = t("background.detail.writeBack.failed", {
				reason: wb.reason ?? "",
			});
		else writeBackText = wb.reason || String(wb.status);
	}

	const cancelledBy =
		task.cancelledBy != null
			? (CANCEL_BY_KEYS[task.cancelledBy]
				? t(CANCEL_BY_KEYS[task.cancelledBy])
				: String(task.cancelledBy))
			: DASH;

	const handleCopy = () => {
		navigator.clipboard
			.writeText(task.command)
			.then(() => {
				setCopied(true);
				if (copyTimer.current) clearTimeout(copyTimer.current);
				copyTimer.current = setTimeout(() => setCopied(false), 1500);
			})
			.catch((e) => console.warn("[background] 复制命令失败", e));
	};

	// 终态耗时：缺 finishedAt 显示「—」
	const durationText =
		task.finishedAt && startedAtMs != null
			? formatDuration(Date.parse(task.finishedAt) - startedAtMs)
			: DASH;

	return (
		<Modal
			onClose={onClose}
			closeOnOverlayClick
			width="640px"
			maxHeight="80vh"
			data-testid="bg-detail"
		>
			<div
				role="dialog"
				aria-modal="true"
				aria-label={t("background.title")}
				className="flex h-full flex-col"
			>
				{/* 标题栏：标题 + 状态标签 + 关闭按钮（ESC 与点遮罩也可关） */}
				<div
					data-modal-drag-handle=""
					className="flex items-center gap-2 border-b border-hairline bg-surface px-3 py-2"
				>
					<span className="text-[calc(12px*var(--font-scale))] text-primary font-medium whitespace-nowrap">
						{t("background.title")}
					</span>
					<span className="text-[calc(11px*var(--font-scale))] text-tertiary whitespace-nowrap">
						{visual.label}
					</span>
					<span className="flex-1" />
					<button
						type="button"
						data-testid="bg-detail-close"
						aria-label={t("background.detail.close")}
						title={t("background.detail.close")}
						onClick={onClose}
						className="shrink-0 w-6 h-6 flex items-center justify-center rounded border border-hairline text-[calc(13px*var(--font-scale))] text-secondary hover:text-primary transition-colors leading-none"
					>
						×
					</button>
				</div>
				{/* 小字：任务 id + 发起工具调用 */}
				<div className="px-3 pt-2 text-[calc(10px*var(--font-scale))] text-tertiary">
					{task.id}
					{task.toolCallId
						? ` · ${t("background.detail.startedBy", { id: task.toolCallId })}`
						: ""}
				</div>
				{/* 命令：整行显示（可换行、不截断）+ 右侧复制按钮（不收缩） */}
				<div className="flex items-start gap-2 px-3 pt-1">
					<code
						data-testid="bg-detail-command"
						className="font-mono text-secondary min-w-0 flex-1 break-all whitespace-pre-wrap text-[calc(12px*var(--font-scale))]"
					>
						{task.command}
					</code>
					<button
						type="button"
						data-testid="bg-detail-copy"
						onClick={handleCopy}
						className="shrink-0 px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-primary transition-colors whitespace-nowrap"
					>
						{copied
							? t("background.detail.copied")
							: t("background.detail.copyCommand")}
					</button>
				</div>
				<div className="flex-1 overflow-y-auto px-3 py-2">
					{/* 元信息网格 */}
					<div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[calc(11px*var(--font-scale))]">
						<MetaRow label={t("background.detail.status")}>
							{visual.label}
						</MetaRow>
						<MetaRow
							label={
								isRunning
									? t("background.detail.runningLabel")
									: t("background.detail.duration")
							}
						>
							{isRunning ? `${elapsedSeconds}s` : durationText}
						</MetaRow>
						<MetaRow label={t("background.detail.cwd")}>{task.cwd}</MetaRow>
						<MetaRow label={t("background.detail.startedAt")}>
							{fmtTime(task.startedAt, timeLocale)}
						</MetaRow>
						<MetaRow label={t("background.detail.finishedAt")}>
							{task.finishedAt ? fmtTime(task.finishedAt, timeLocale) : DASH}
						</MetaRow>
						<MetaRow label={t("background.detail.timeout")}>
							{task.timeoutSec != null
								? `${task.timeoutSec}s`
								: t("background.detail.noTimeout")}
						</MetaRow>
						<MetaRow label={t("background.detail.exitCode")}>
							<span data-testid="bg-detail-exitcode">
								{task.exitCode != null ? String(task.exitCode) : DASH}
							</span>
						</MetaRow>
						<MetaRow label={t("background.detail.cancelledBy")}>
							{cancelledBy}
						</MetaRow>
						<MetaRow label={t("background.detail.outputFile")}>
							<span className="inline-flex items-center gap-2">
								<span className="font-mono">{task.outputFilePath}</span>
								{!outputPruned && (
									<button
										type="button"
										data-testid="bg-detail-open-output"
										onClick={() => openFileOrPreview(task.outputFilePath, sessionId)}
										className="shrink-0 whitespace-nowrap px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-primary transition-colors"
									>
										{t("background.detail.open")}
									</button>
								)}

							</span>
						</MetaRow>
						<MetaRow label={t("background.detail.writeBackLabel")}>
							<span data-testid="bg-detail-writeback">{writeBackText}</span>
						</MetaRow>
					</div>

					{/* 输出区：running 实时提示；终态尾部输出 + 打开完整输出 */}
					{isRunning ? (
						<div className="mt-3">
							<div className="text-[calc(11px*var(--font-scale))] text-tertiary">
								{t("background.outputLiveWriting", { path: task.outputFilePath })}
							</div>
							{/* 运行中也能查看已输出的内容：日志实时写文件，打开即当前内容 */}
							<button
								type="button"
								data-testid="bg-detail-open-full"
								onClick={() => openFileOrPreview(task.outputFilePath, sessionId)}
								className="mt-2 px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-primary transition-colors"
							>
								{t("background.detail.openFullOutput")}
							</button>

						</div>
					) : (
						<div className="mt-3">
							{tailLines.length > 0 && (
								<pre
									data-testid="bg-detail-output-tail"
									className="text-[calc(11px*var(--font-scale))] font-mono m-0 p-2 overflow-x-auto rounded border border-hairline text-secondary whitespace-pre"
									style={{ background: "var(--surface)" }}
								>
									{tailLines.join("\n")}
								</pre>
							)}
							{outputPruned ? (
								<div className="mt-2 text-[calc(11px*var(--font-scale))] text-tertiary" data-testid="bg-detail-output-pruned">
									{t("background.outputPruned")}
								</div>
							) : (
								<button
									type="button"
									data-testid="bg-detail-open-full"
									onClick={() => openFileOrPreview(task.outputFilePath, sessionId)}
									className="mt-2 px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-primary transition-colors"
								>
									{t("background.detail.openFullOutput")}
								</button>
							)}
						</div>
					)}
				</div>
				{/* 底部操作：停止不关弹窗（状态随 SSE 刷新）；删除成功后记录消失自动 onClose */}
				<div className="flex items-center justify-end gap-2 border-t border-hairline px-3 py-2">
					{isRunning && (
						<button
							type="button"
							data-testid="bg-detail-stop"
							onClick={() => {
								// 失败已在 store 内 toast（终止失败），调用方可忽略
								cancel(sessionId, taskId).catch(() => {});
							}}
							className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-danger hover:border-danger transition-colors"
						>
							{t("background.stop")}
						</button>
					)}
					{!isRunning && (
						<button
							type="button"
							data-testid="bg-detail-delete"
							onClick={() => {
								// 成功 → store 删记录 → 「记录不存在」effect 自动 onClose；失败 toast 不关
								remove(sessionId, taskId).catch(() => {});
							}}
							className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-danger hover:border-danger transition-colors"
						>
							{t("background.delete")}
						</button>
					)}
				</div>
			</div>
		</Modal>
	);
}
