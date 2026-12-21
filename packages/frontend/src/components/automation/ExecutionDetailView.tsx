import { useCallback, useEffect, useState } from "react";
import { useSchedulerStore } from "../../store/scheduler";
import { useSessionStore } from "../../store/session";
import { api } from "../../api-client";
import { formatRecordError } from "../../util/kernel-error";
import { recordShowsDuration, recordVisual } from "./record-visual";
import { MessageList } from "../MessageList";
import { Icon } from "../ui/Icon";

/**
 * 执行记录详情页：回放该次定时任务执行的完整 agent 过程。
 * 有 sessionId：拉会话消息写入 sessionStore，复用聊天 MessageList 渲染
 * （指令/思考/工具调用/子代理/回复，与聊天同款）；无 sessionId：空态说明。
 */
export function ExecutionDetailView() {
	const selectedRecordId = useSchedulerStore((s) => s.selectedRecordId);
	const records = useSchedulerStore((s) => s.records);
	const recentRecords = useSchedulerStore((s) => s.recentRecords);
	const tasks = useSchedulerStore((s) => s.tasks);
	const closeRecordDetail = useSchedulerStore((s) => s.closeRecordDetail);
	// 从详情页「最近执行」进来时，该记录可能尚未进入列表页的 records 窗口 → 回退到 recentRecords
	const record =
		records.find((r) => r.id === selectedRecordId) ??
		recentRecords.find((r) => r.id === selectedRecordId);

	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const loadMessages = useCallback(async (sessionId: string) => {
		setLoading(true);
		setError(null);
		try {
			const res = (await api.get(
				`/api/sessions/${encodeURIComponent(sessionId)}/messages`,
			)) as any;
			useSessionStore.getState().setMessages(sessionId, res?.messages ?? []);
		} catch {
			setError("加载失败");
		} finally {
			setLoading(false);
		}
	}, []);

	// 切换记录时重置错误态；有 sessionId 则拉取（无 sessionId 不发请求）
	useEffect(() => {
		setError(null);
	}, [selectedRecordId]);

	useEffect(() => {
		if (!record?.sessionId) return;
		void loadMessages(record.sessionId);
	}, [record?.sessionId, loadMessages]);

	if (!record) {
		return (
			<div
				data-testid="execution-detail-view"
				className="flex items-center justify-center h-full text-sm"
				style={{ color: "var(--text-tertiary)" }}
			>
				记录不存在
			</div>
		);
	}

	// 所属任务的继承开关：关闭继承（或任务已删除/旧记录找不到任务）时，
	// 每条记录都是独立会话，不能显示「共享会话」或上下文过长引导（假信息）
	const task = tasks.find((t) => t.id === record.taskId);
	const inheritContext = !!task && task.inheritContext !== false;

	// 已取消（errorCode=scheduler.taskCancelled）走灰色 ⊘，与真正的失败区分
	const { icon: statusIcon, color: statusColor } = recordVisual(record);

	return (
		<div data-testid="execution-detail-view" className="flex flex-col h-full">
			{/* header：元信息 + 返回（返回在右端，不再占据标题前的视觉起点） */}
			<div className="flex items-center gap-3 p-3 border-b border-hairline flex-shrink-0">
				<div className="flex-1 min-w-0">
					<div
						className="text-xs font-medium truncate"
						style={{ color: "var(--text-primary)" }}
					>
						<span style={{ color: statusColor }}>{statusIcon}</span> {record.taskName}{" "}
						· 执行详情
					</div>
					<div
						className="text-[10px] flex gap-2"
						style={{ color: "var(--text-tertiary)" }}
					>
						{record.agentId && <span>🤖 {record.agentId}</span>}
						{record.model && <span>🧠 {record.model}</span>}
						<span>{new Date(record.startedAt).toLocaleString("zh-CN")}</span>
						{record.durationMs != null && recordShowsDuration(record) && (
							<span>耗时 {(record.durationMs / 1000).toFixed(0)}s</span>
						)}
					</div>
				</div>
				<button
					data-testid="execution-detail-back"
					onClick={closeRecordDetail}
					aria-label="返回执行记录"
					className="group inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-hairline bg-surface-elevated pl-2 pr-3 cursor-pointer text-[calc(12px*var(--font-scale))] text-secondary transition-colors hover:border-hairline-strong hover:bg-surface-hover hover:text-primary"
				>
					<Icon
						name="chevron-left"
						size={14}
						className="transition-transform duration-150 group-hover:-translate-x-0.5"
					/>
					返回
				</button>
			</div>

			{/* 共享会话提示：仅当该执行有 sessionId 且所属任务继承上下文时显示 */}
			{record.sessionId && inheritContext && (
				<div
					data-testid="shared-session-notice"
					className="px-3 py-1.5 text-[10px] flex items-center gap-1.5 flex-shrink-0 border-b border-hairline"
					style={{
						color: "var(--text-secondary)",
						background: "var(--surface-hover)",
					}}
				>
					<span aria-hidden="true">ⓘ</span>
					<span>
						该执行属于本任务的共享会话，下方显示的是包含此前执行轮次的完整对话。
					</span>
				</div>
			)}

			{/* 失败错误摘要 */}
			{record.error && (
				<div
					className="px-3 py-2 text-[11px] flex-shrink-0"
					style={{ color: "#f87171", background: "rgba(239,68,68,0.06)" }}
				>
					{/* code 化错误按字典渲染（如 scheduler.taskTimeout / scheduler.taskCancelled），
					    老记录无 code 时原样展示 */}
					{formatRecordError(record)}
					{/* 规格 §6.8：不在错误码层识别上下文超限，只在失败旁给可操作引导 */}
					{inheritContext && (
						<div
							data-testid="context-limit-hint"
							className="mt-1 text-[10px]"
							style={{ color: "var(--text-secondary)" }}
						>
							若因上下文过长失败，可先清空本任务上下文再重试
						</div>
					)}
				</div>
			)}

			{/* 消息区：flex-col 容器（MessageList 根 div 依赖 flex-1 撑满高度，非 flex 父容器会致 Virtuoso 高度塌陷为 0） */}
			<div className="flex-1 min-h-0 flex flex-col">
				{record.sessionId ? (
					error ? (
						<div
							className="flex flex-col items-center justify-center h-full gap-2"
							style={{ color: "var(--text-tertiary)" }}
						>
							<span className="text-sm">加载失败</span>
							<button
								data-testid="execution-detail-retry"
								onClick={() => void loadMessages(record.sessionId!)}
								className="text-[11px] px-3 py-1 rounded cursor-pointer border"
								style={{
									background: "var(--surface-hover)",
									borderColor: "var(--hairline)",
									color: "var(--text-secondary)",
								}}
							>
								重试
							</button>
						</div>
					) : loading ? (
						<div
							className="flex items-center justify-center h-full text-sm"
							style={{ color: "var(--text-tertiary)" }}
						>
							加载中…
						</div>
					) : (
						<MessageList sessionId={record.sessionId} readOnly />
					)
				) : (
					<div
						className="flex items-center justify-center h-full text-sm"
						style={{ color: "var(--text-tertiary)" }}
					>
						该记录无执行过程（旧版记录或会话创建前失败）
					</div>
				)}
			</div>
		</div>
	);
}
