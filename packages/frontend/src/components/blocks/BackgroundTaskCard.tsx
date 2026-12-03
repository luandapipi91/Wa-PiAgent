// BackgroundTaskCard — background_run 工具的内联卡片。
// 工具调用立即返回（result.details.taskId），任务在后台运行：
// 卡片从 background-tasks store 取实时状态（SSE background-task:changed 驱动 upsert）。
// 流式中（result 未返回）与旧数据（details 无 taskId）不读 store，按运行中视觉降级。
import { memo, useState } from "react";
import type {
	BackgroundTaskStatus,
	ToolResultMessage,
} from "@wa-pi/shared";
import i18n from "../../i18n";
import { ProcessCard, Spinner } from "./ProcessCard";
import { useAutoCollapse } from "./useAutoCollapse";
import { useLiveElapsed } from "./useLiveElapsed";
import { useTranslation } from "../../i18n/useTranslation";
import { Icon } from "../ui/Icon";
import { useBackgroundTasksStore } from "../../store/background-tasks";
import { openFileOrPreview } from "../../open-file-preview";
import { BackgroundTaskDetailModal } from "../BackgroundTaskDetailModal";

interface Props {
	sessionId: string;
	toolCall: any;
	result?: ToolResultMessage;
	isStreaming?: boolean;
}

/** 状态 → 视觉映射（tone/标签）。标签用 i18n（key 与 status 同名后缀），
 *  任务 7 的详情弹窗复用。muted = 中性灰语义（cancelled/interrupted/unknown），
 *  超出 ProcessCard 的 ProcessTone 枚举，卡片内映射后传入。 */
export function backgroundTaskVisual(status: BackgroundTaskStatus | "unknown"): {
	tone: "accent" | "success" | "danger" | "muted";
	label: string;
} {
	const tone: Record<
		BackgroundTaskStatus | "unknown",
		"accent" | "success" | "danger" | "muted"
	> = {
		running: "accent",
		success: "success",
		failed: "danger",
		timeout: "danger",
		cancelled: "muted",
		interrupted: "muted",
		// result 已返回但 store 无记录（刷新后未拉取/旧数据）：中性不可知态
		unknown: "muted",
	};
	return { tone: tone[status], label: i18n.t(`background.${status}`) };
}

/** 尾部输出最多渲染的行数 */
const TAIL_MAX_LINES = 20;

export const BackgroundTaskCard = memo(function BackgroundTaskCard({
	sessionId,
	toolCall,
	result,
	isStreaming,
}: Props) {
	const { t } = useTranslation();
	const args = toolCall?.arguments as { command?: string } | undefined;
	// result.details.taskId 是卡片读 store 的钥匙；流式中（无 result）与旧数据
	// （无 taskId）时 selector 恒返回 undefined——不订阅任何任务，不读 store。
	const taskId = (
		result as unknown as { details?: { taskId?: string } } | undefined
	)?.details?.taskId;
	const task = useBackgroundTasksStore((s) =>
		taskId ? s.tasksBySession[sessionId]?.[taskId] : undefined,
	);
	const cancel = useBackgroundTasksStore((s) => s.cancel);
	// 状态派生：只有工具调用还在执行（result 未返回）才显示运行中；
	// result 已返回但 store 无记录（taskId 有而记录缺失，或旧数据无 taskId）→
	// 中性不可知态，不得误报运行中。
	const status: BackgroundTaskStatus | "unknown" =
		!result ? "running" : task ? task.status : "unknown";
	const visual = backgroundTaskVisual(status);
	// muted tone（用户取消/中断的中性语义）回落 accent 底色：终态卡整体经 muted
	// prop 弱化，状态语义由 meta 标签文本承载。
	const tone = visual.tone === "muted" ? "accent" : visual.tone;
	const isRunning = status === "running";
	const settled = !!result && !isRunning;
	const { open, toggle } = useAutoCollapse({
		isStreaming,
		isDone: settled,
		executingMode: true,
	});
	// 耗时：运行中由 useLiveElapsed 按 startedAt 本地每秒推算；终态冻结
	// finishedAt - startedAt（与后端记录一致）。
	const startedAtMs = task ? Date.parse(task.startedAt) : undefined;
	const elapsedMs =
		task && !isRunning && task.finishedAt && startedAtMs != null
			? Date.parse(task.finishedAt) - startedAtMs
			: undefined;
	const seconds = useLiveElapsed(elapsedMs, isRunning, startedAtMs);
	const command = args?.command ?? task?.command ?? "";
	// 静态结果文本（无实时状态时展开区的降级内容）
	const full =
		result?.content
			.map((c: ToolResultMessage["content"][number]) =>
				c?.type === "text" ? c.text : "",
			)
			.join("\n") ?? "";
	const tailLines = task?.outputTail?.slice(-TAIL_MAX_LINES) ?? [];
	const hasStop = isRunning && !!taskId;
	const hasOpenOutput = settled && !!task?.outputFilePath;
	// 「详情」只在 taskId 已知时显示（裁决：result.details.taskId 存在才渲染）
	const hasDetail = !!taskId;
	const [detailOpen, setDetailOpen] = useState(false);

	const handleStop = () => {
		if (!taskId) return;
		// 失败已在 store 内 toast（终止失败），调用方可忽略
		cancel(sessionId, taskId).catch(() => {});
	};

	return (
		<>
		<ProcessCard
			tone={tone}
			icon={<Icon name="terminal" />}
			title={<span className="font-mono">{command}</span>}
			meta={
				<>
					{isRunning && <Spinner />}
					<span>{visual.label}</span>
					{task && <span>· {seconds}s</span>}
				</>
			}
			open={open}
			onToggle={toggle}
			muted={settled}
			// 根 testid 按调用 id 区分（ProcessCard 惯例 testId-<id>）：同屏多卡不重名；
			// ProcessCard 自动派生 -header/-body 后缀
			testId={`bg-task-card-${toolCall.id}`}
		>
			{task ? (
				<>
					{isRunning ? (
						task.outputFilePath && (
							<div className="text-[calc(11px*var(--font-scale))] text-tertiary">
								{t("background.outputLiveWriting", {
									path: task.outputFilePath,
								})}
							</div>
						)
					) : (
						tailLines.length > 0 && (
							<pre
								data-testid="bg-task-output-tail"
								className="text-[calc(11px*var(--font-scale))] font-mono m-0 p-2 overflow-x-auto rounded border border-hairline text-secondary whitespace-pre"
								style={{ background: "var(--surface)" }}
							>
								{tailLines.join("\n")}
							</pre>
						)
					)}
					{(hasStop || hasOpenOutput || hasDetail) && (
						<div className="mt-2 flex items-center gap-2">
							{hasStop && (
								<button
									type="button"
									data-testid="bg-task-stop"
									onClick={handleStop}
									className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-danger hover:border-danger transition-colors"
								>
									{t("background.stop")}
								</button>
							)}
							{hasOpenOutput && (
								<button
									type="button"
									data-testid="bg-task-open-output"
									onClick={() =>
										openFileOrPreview(task!.outputFilePath, sessionId)
									}
									className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-primary transition-colors"
								>
									{t("background.viewOutput")}
								</button>
							)}
							{hasDetail && (
								<button
									type="button"
									data-testid="bg-task-detail"
									onClick={() => setDetailOpen(true)}
									className="px-2 py-0.5 rounded border border-hairline text-[calc(11px*var(--font-scale))] text-secondary hover:text-primary transition-colors"
								>
									{t("background.detailButton")}
								</button>
							)}
						</div>
					)}
				</>
			) : (
				full !== "" && (
					<div className="text-[calc(11px*var(--font-scale))] text-secondary whitespace-pre-wrap">
						{full}
					</div>
				)
			)}
		</ProcessCard>
		{/* 详情弹窗挂在卡片外层（ProcessCard 折叠不影响弹窗）；记录被删时弹窗自行 onClose */}
		{detailOpen && taskId && (
			<BackgroundTaskDetailModal
				sessionId={sessionId}
				taskId={taskId}
				onClose={() => setDetailOpen(false)}
			/>
		)}
		</>
	);
});
