// BackgroundTasksPanel — 会话后台任务列表面板（顶栏 btn-background-tasks 入口）。
// 复用 SubagentTranscriptModal / BackgroundTaskDetailModal 的弹窗基座（ui/Modal）。
// 列表从 useBackgroundTasksStore 读（SSE background-task:changed → upsert 即实时刷新）；
// 点行打开 BackgroundTaskDetailModal（面板与详情可同屏叠放：Modal 均 portal 到 body，
// 后挂载者在 DOM 序上靠后自然盖住前者）；行内按钮 stopPropagation 不触发行点击。
import { useState } from "react";
import type { BackgroundTaskRecord } from "@wa-pi/shared";
import { useBackgroundTasksStore } from "../store/background-tasks";
import { useTranslation } from "../i18n/useTranslation";
import { Modal } from "./ui/Modal";
import { Icon } from "./ui/Icon";
import { openFileOrPreview } from "../open-file-preview";
import { useLiveElapsed } from "./blocks/useLiveElapsed";
import { formatDuration } from "./blocks/ShellOutputView";
import { backgroundTaskVisual } from "./blocks/BackgroundTaskCard";
import { BackgroundTaskDetailModal } from "./BackgroundTaskDetailModal";

interface Props {
	sessionId: string;
	onClose: () => void;
}

const DASH = "—";

/** 状态 tone → 文本色（与 ProcessCard 语义一致；muted 中性灰回落三级文本色） */
const TONE_COLORS: Record<string, string> = {
	accent: "var(--accent)",
	success: "var(--success)",
	danger: "var(--danger)",
	muted: "var(--text-tertiary)",
};

/** 面板一行：每行各自的 useLiveElapsed（hooks 规则）需要独立组件承载 */
function PanelRow({
	sessionId,
	task,
	onOpenDetail,
}: {
	sessionId: string;
	task: BackgroundTaskRecord;
	onOpenDetail: (taskId: string) => void;
}) {
	const { t } = useTranslation();
	const cancel = useBackgroundTasksStore((s) => s.cancel);
	const remove = useBackgroundTasksStore((s) => s.remove);
	const isRunning = task.status === "running";
	const visual = backgroundTaskVisual(task.status);
	const startedAtMs = Date.parse(task.startedAt);
	// 耗时：running 用 useLiveElapsed 按 startedAt 本地每秒推算；终态冻结
	// finishedAt - startedAt（缺 finishedAt 显示「—」，与详情弹窗同口径）
	const seconds = useLiveElapsed(undefined, isRunning, startedAtMs);
	const finishedMs = task.finishedAt ? Date.parse(task.finishedAt) : NaN;
	const durationText = isRunning
		? `${seconds}s`
		: Number.isFinite(startedAtMs) && Number.isFinite(finishedMs)
			? formatDuration(finishedMs - startedAtMs)
			: DASH;

	return (
		<div
			data-testid="bg-panel-row"
			data-status={task.status}
			className="flex items-center gap-2 px-3 py-1.5 hover:bg-surface-hover cursor-pointer border-b border-hairline last:border-b-0"
			onClick={() => onOpenDetail(task.id)}
		>
			{/* 命令：等宽 + title 全文 + 点击复制（stopPropagation：复制不打开详情） */}
			<span
				title={task.command}
				className="font-mono text-[calc(12px*var(--font-scale))] text-secondary min-w-0 flex-1 truncate"
				onClick={(e) => {
					e.stopPropagation();
					navigator.clipboard?.writeText(task.command).catch(() => {});
				}}
			>
				{task.command}
			</span>
			{/* 状态标签 */}
			<span
				className="text-[calc(11px*var(--font-scale))] whitespace-nowrap shrink-0"
				style={{ color: TONE_COLORS[visual.tone] }}
			>
				{visual.label}
			</span>
			{/* 耗时（running 实时） */}
			<span className="text-[calc(11px*var(--font-scale))] text-tertiary whitespace-nowrap shrink-0 tabular-nums">
				{durationText}
			</span>
			{/* 行内按钮：stopPropagation（不触发行点击开详情）；失败 toast 由 store 负责 */}
			<div className="flex items-center gap-1 shrink-0">
					{isRunning ? (
						<>
						<button
							type="button"
							data-testid="bg-panel-open-output"
							onClick={(e) => {
								e.stopPropagation();
								openFileOrPreview(task.outputFilePath, sessionId);
							}}
							className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-primary transition-colors"
						>
							{t("background.viewOutput")}
						</button>
					<button
						type="button"
						data-testid="bg-panel-stop"
						onClick={(e) => {
							e.stopPropagation();
							cancel(sessionId, task.id).catch(() => {});
						}}
						className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-danger hover:border-danger transition-colors"
					>
						{t("background.stop")}
					</button>
						</>
					) : (
						<>
						<button
							type="button"
							data-testid="bg-panel-open-output"
							onClick={(e) => {
								e.stopPropagation();
								openFileOrPreview(task.outputFilePath, sessionId);
							}}
							className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-primary transition-colors"
						>
							{t("background.viewOutput")}
						</button>
						<button
							type="button"
							data-testid="bg-panel-delete"
							onClick={(e) => {
								e.stopPropagation();
								remove(sessionId, task.id).catch(() => {});
							}}
							className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-danger hover:border-danger transition-colors"
						>
							{t("background.delete")}
						</button>
						</>
				)}
			</div>
		</div>
	);
}

export function BackgroundTasksPanel({ sessionId, onClose }: Props) {
	const { t } = useTranslation();
	const byId = useBackgroundTasksStore((s) => s.tasksBySession[sessionId]);
	const clearFinished = useBackgroundTasksStore((s) => s.clearFinished);
	// 点行打开的详情任务 id（本地 state；面板与详情可同屏叠放）
	const [detailTaskId, setDetailTaskId] = useState<string | null>(null);

	// Object.values 的键序不保证 startedAt 顺序（SSE upsert 局部覆盖），展示层统一按 startedAt 新→旧排
	const list: BackgroundTaskRecord[] = byId
		? Object.values(byId).sort(
				(a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt),
		  )
		: [];
	// 「清除已结束」只在存在终态记录时可用
	const hasFinished = list.some((x) => x.status !== "running");

	return (
		<>
			{/* 详情打开期间禁掉面板自身的 ESC 关闭：一次 ESC 只关最上层弹窗，不连带收面板 */}
			<Modal
				onClose={onClose}
				width="640px"
				maxHeight="60vh"
				closeOnEsc={!detailTaskId}
				data-testid="bg-panel"
			>
				<div
					role="dialog"
					aria-modal="true"
					aria-label={t("background.title")}
					className="flex h-full flex-col"
				>
					{/* 标题栏：标题 + 清除已结束 + 关闭（拖拽把手） */}
					<div
						data-modal-drag-handle=""
						className="flex items-center gap-2 border-b border-hairline bg-surface px-3 py-2"
					>
						<span className="text-[calc(12px*var(--font-scale))] text-primary font-medium whitespace-nowrap">
							{t("background.title")}
						</span>
						<span className="flex-1" />
						<button
							type="button"
							data-testid="bg-panel-clear"
							disabled={!hasFinished}
							onClick={() => clearFinished(sessionId).catch(() => {})}
							className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-primary transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:pointer-events-none"
						>
							{t("background.clearFinished")}
						</button>
						<button
							type="button"
							onClick={onClose}
							title={t("common.close")}
							aria-label={t("common.close")}
							className="fv-btn"
						>
							<Icon name="x" size={12} />
						</button>
					</div>
					{/* 列表 / 空态 */}
					<div className="flex-1 overflow-y-auto">
						{list.length === 0 ? (
							<div
								data-testid="bg-panel-empty"
								className="px-3 py-8 text-center text-[calc(12px*var(--font-scale))] text-tertiary"
							>
								{t("background.empty")}
							</div>
						) : (
							list.map((x) => (
								<PanelRow
									key={x.id}
									sessionId={sessionId}
									task={x}
									onOpenDetail={setDetailTaskId}
								/>
							))
						)}
					</div>
				</div>
			</Modal>
			{/* 详情弹窗：后挂载 → portal DOM 序靠后自然叠在面板上；记录被删时弹窗自行 onClose */}
			{detailTaskId && (
				<BackgroundTaskDetailModal
					sessionId={sessionId}
					taskId={detailTaskId}
					onClose={() => setDetailTaskId(null)}
				/>
			)}
		</>
	);
}
