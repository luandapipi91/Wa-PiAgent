import { useEffect, useState } from "react";
import { api } from "../api-client";
import { useTranslation } from "../i18n/useTranslation";

export interface StopButtonProps {
	/** 会话是否在运行（thinking）——false 时不渲染 */
	isRunning: boolean;
	/** 外部禁用（如历史加载中） */
	disabled?: boolean;
	sessionId: string;
	projectId: string;
	agentName: string;
	/** 「停止中…」多久后允许强行停止；默认 3000ms，测试注入小值 */
	forceStopDelayMs?: number;
}

const DEFAULT_FORCE_STOP_DELAY_MS = 3000;

/** 三态停止按钮：停止 → 停止中…（禁用）→ 超过 forceStopDelayMs 仍未停止 → 强行停止（可点，立即杀进程）。
 *  内核 abort() 不再自动超时强杀（冷启动 preflight 20-45s 期间 abort 不应答，原 5s 会把
 *  正常冷启动误杀成「agent 启动失败」），杀不杀交给用户：第一次点只发优雅 abort，
 *  等 3 秒还没停才给强杀入口。父组件用 key={sessionId} 挂载，换会话即重置；
 *  isRunning 变 false（agent_end）时全部复位。 */
export function StopButton({
	isRunning,
	disabled,
	sessionId,
	projectId,
	agentName,
	forceStopDelayMs = DEFAULT_FORCE_STOP_DELAY_MS,
}: StopButtonProps) {
	const { t } = useTranslation();
	const [stopping, setStopping] = useState(false);
	const [forceReady, setForceReady] = useState(false);

	// agent_end 后（isRunning=false）复位；卸载/换会话由父组件 key 保证
	useEffect(() => {
		if (!isRunning) {
			setStopping(false);
			setForceReady(false);
		}
	}, [isRunning]);

	// 停止中计时：到点仍未停 → 按钮变「强行停止」。后台标签页 setTimeout 会被节流，
	// 晚几秒才变可接受（用户在后台时不会点击）。
	useEffect(() => {
		if (!stopping) return;
		const timer = setTimeout(() => setForceReady(true), forceStopDelayMs);
		return () => clearTimeout(timer);
	}, [stopping, forceStopDelayMs]);

	if (!isRunning) return null;

	const agentsBase = `/api/agents/${encodeURIComponent(projectId)}/${encodeURIComponent(sessionId)}`;
	const handleStop = () => {
		setStopping(true);
		void api.post(`${agentsBase}/abort`, { agentName });
	};
	const handleForceStop = () => {
		void api.post(`${agentsBase}/force-stop`, { agentName });
	};
	const locked = Boolean(disabled) || (stopping && !forceReady);
	const cls = locked
		? "bg-surface-elevated text-tertiary cursor-not-allowed"
		: "bg-danger-soft text-danger cursor-pointer";
	return (
		<button
			onClick={forceReady ? handleForceStop : handleStop}
			disabled={locked}
			title={forceReady ? t("session.forceStopHint") : undefined}
			className={`px-2.5 py-0.5 rounded-pill text-[calc(11.5px*var(--font-scale))] font-semibold border-0 ${cls}`}
			data-testid="btn-stop"
			data-state={forceReady ? "force" : stopping ? "stopping" : "idle"}
		>
			{forceReady ? t("session.forceStop") : stopping ? t("session.stopping") : t("session.stop")}
		</button>
	);
}
