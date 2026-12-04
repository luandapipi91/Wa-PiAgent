import {
	HOST_DELEGATION_MAX,
	HOST_DELEGATION_MAX_ROUNDS,
	type DelegationSpec,
	type ThinkingLevel,
} from "./types";

// 简报要求测试与后续任务可从本模块直接导入这些名字
export { HOST_DELEGATION_MAX, HOST_DELEGATION_MAX_ROUNDS, type DelegationSpec } from "./types";

/** thinking 合法档位（与 ThinkingLevel 一致；null = 跟随会话委派设置链） */
const VALID_THINKING_LEVELS = ["default", "disabled", "high", "max"];

function isThinkingLevel(v: unknown): v is ThinkingLevel {
	return typeof v === "string" && VALID_THINKING_LEVELS.includes(v);
}

/**
 * 校验 @ 智能体直达委派请求。
 * 对缺省字段宽松：model/thinking 缺省视为 null，attachRounds 缺省视为 0，attachments 缺省视为 []；
 * 只有类型错误或越界才判非法。无 delegations 时整体合法（视作普通消息）。
 */
export function validateDelegationRequest(req: {
	delegationId?: unknown;
	delegations?: unknown;
}): { ok: true; delegationId?: string; delegations?: DelegationSpec[] } | { ok: false; error: string } {
	if (req.delegations === undefined) {
		return { ok: true };
	}
	if (!Array.isArray(req.delegations)) {
		return { ok: false, error: "delegations 必须是数组" };
	}
	if (req.delegations.length < 1) {
		return { ok: false, error: `delegations 至少包含 1 项，当前 0 项` };
	}
	if (req.delegations.length > HOST_DELEGATION_MAX) {
		return { ok: false, error: `delegations 最多 ${HOST_DELEGATION_MAX} 项，当前 ${req.delegations.length} 项` };
	}
	if (typeof req.delegationId !== "string" || req.delegationId.length === 0) {
		return { ok: false, error: "有 delegations 时 delegationId 必须是非空字符串" };
	}
	const out: DelegationSpec[] = [];
	for (let i = 0; i < req.delegations.length; i++) {
		const item = req.delegations[i] as Record<string, unknown> | null | undefined;
		const label = `第 ${i + 1} 项`;
		if (typeof item !== "object" || item === null) {
			return { ok: false, error: `${label}必须是对象` };
		}
		const agent = item.agent;
		if (typeof agent !== "string" || agent.trim() === "") {
			return { ok: false, error: `${label}的 agent 不能为空` };
		}
		const task = item.task;
		if (typeof task !== "string" || task.trim() === "") {
			return { ok: false, error: `${label}的 task 不能为空` };
		}
		const model = item.model === undefined ? null : item.model;
		if (model !== null && typeof model !== "string") {
			return { ok: false, error: `${label}的 model 必须是字符串或 null` };
		}
		const thinking = item.thinking === undefined ? null : item.thinking;
		if (thinking !== null && !isThinkingLevel(thinking)) {
			return { ok: false, error: `${label}的 thinking 必须是 ${VALID_THINKING_LEVELS.join("/")} 或 null` };
		}
		const attachRounds = item.attachRounds === undefined ? 0 : item.attachRounds;
		if (
			typeof attachRounds !== "number" ||
			!Number.isInteger(attachRounds) ||
			attachRounds < 0 ||
			attachRounds > HOST_DELEGATION_MAX_ROUNDS
		) {
			return { ok: false, error: `${label}的 attachRounds 必须是 0-${HOST_DELEGATION_MAX_ROUNDS} 的整数` };
		}
		const attachments = item.attachments === undefined ? [] : item.attachments;
		if (!Array.isArray(attachments)) {
			return { ok: false, error: `${label}的 attachments 必须是数组` };
		}
		out.push({ agent, task, model, thinking, attachRounds, attachments });
	}
	return { ok: true, delegationId: req.delegationId, delegations: out };
}

/** 单行超长截断：超过 max 个字符时取前 max 个并追加省略号 */
export function truncateLine(s: string, max = 80): string {
	return s.length > max ? s.slice(0, max) + "…" : s;
}

/** 构造委派消息的用户可见文本：首行「已委派：A、B」，之后每个任务一行（task 超长截断） */
export function buildHostDelegationUserText(delegations: DelegationSpec[]): string {
	const head = `已委派：${delegations.map((d) => d.agent).join("、")}`;
	const lines = delegations.map((d, i) => `${i + 1}. ${d.agent}：${truncateLine(d.task)}`);
	return [head, ...lines].join("\n");
}

/** 构造委派结果回填给模型的文本：固定标题 + 每个任务的序号、智能体与对应结果 block */
export function buildHostDelegationResultText(delegations: DelegationSpec[], blocks: string[]): string {
	const head = `【委派结果】以下是刚完成的 ${delegations.length} 个委派任务的结果，请直接基于结果继续，不要重复委派。\n`;
	const body = delegations.map((d, i) => `任务 ${i + 1}（${d.agent}）：${d.task}\n${blocks[i] ?? ""}`).join("\n");
	return head + body;
}
