// host 委派结果消息的卡片适配器（任务 14）：
// role=custom + customType=wa-pi-delegation 的消息（kernel 落盘的权威行 / 任务 13 的乐观行）
// 适配为 DelegateCard 的 toolCall + result 形状，复用统一的并行委派卡片渲染。
//
// 两种数据状态共用一套适配：
// - 乐观行（details.subagents=[] 且未中断）：不传 result → DelegateCard 走「执行中」
//   形态（isStreaming=true 默认展开、meta 显示 Spinner），SSE 进度按 details.toolCallId
//   写入 progressByToolCall，DelegateCard 以 toolCall.id 读取——与 delegate 工具卡片同机制；
// - 权威行（历史 / 完成回填）：构造 result（正文 = message.content，details 携带
//   subagents / interrupted）→ DelegateCard 走完成态（已中断 / 失败 / 已完成）。
//
// taskMeta 按任务序号透传 delegations 的元信息（模型/思考/附带/附件），
// 驱动任务行的 TaskChips 与模型/思考/附带 pill。
import type {
	HostDelegationCustomMessage,
	ToolCall,
	ToolResultMessage,
} from "@wa-pi/shared";
import { DelegateCard } from "../blocks/DelegateCard";

export function HostDelegationCard(props: {
	sessionId: string;
	message: HostDelegationCustomMessage;
}) {
	const d = props.message.details;
	const toolCall: ToolCall = {
		id: d.toolCallId,
		type: "toolCall",
		name: "delegate",
		arguments: {
			tasks: d.delegations.map((x) => ({ agent: x.agent, task: x.task })),
		},
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: d.toolCallId,
		toolName: "delegate",
		content: [{ type: "text", text: props.message.content }],
		isError: false,
		timestamp: props.message.timestamp,
		details: { subagents: d.subagents, interrupted: d.interrupted },
	};
	// 乐观行判定：尚无任何子代理实例且未被中断 → 仍在执行中（此时不传 result，
	// DelegateCard 以 !result 判定执行中，与 isStreaming 语义一致）
	const isStreaming = d.subagents.length === 0 && !d.interrupted;
	return (
		<DelegateCard
			sessionId={props.sessionId}
			toolCall={toolCall}
			result={isStreaming ? undefined : result}
			isStreaming={isStreaming}
			taskMeta={d.delegations.map((x) => ({
				model: x.model,
				thinking: x.thinking,
				attachRounds: x.attachRounds,
				attachments: x.attachments,
			}))}
		/>
	);
}
