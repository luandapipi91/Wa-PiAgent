// ask_user_question 前端派生状态：从 messagesBySession 派生 pending 提问 + 有效的会话状态。
import { useMemo } from "react";
import { create } from "zustand";
import { useSessionStore } from "./session";
import { validateAskParams } from "@wa-pi/shared";
import type { AgentName, AskParams, AskReply, AskState, SessionMessage } from "@wa-pi/shared";

export interface PendingAsk {
  toolCallId: string;
  agentName?: AgentName;
  params: AskParams;
}

/** 参数是否带可渲染的提问列表：只要求 questions 是非空数组（字段级容错由卡片渲染兜底）。
 *  空对象 / 缺 questions / 非数组（模型异常输出的典型形态）都要挡住，绝不直接 .forEach/.map。 */
export function hasQuestionList(params: unknown): params is AskParams {
  return (
    !!params &&
    typeof params === "object" &&
    Array.isArray((params as { questions?: unknown }).questions) &&
    (params as { questions: unknown[] }).questions.length > 0
  );
}

/** 从一条会话的消息里找出「无 toolResult 的 ask_user_question 工具调用」。纯函数。 */
export function selectPendingAsks(messages: SessionMessage[]): PendingAsk[] {
  const answered = new Set<string>();
  for (const sm of messages) {
    const m = sm.message as any;
    if (m?.role === "toolResult" && typeof m.toolCallId === "string") answered.add(m.toolCallId);
  }
  const pending: PendingAsk[] = [];
  for (const sm of messages) {
    const m = sm.message as any;
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content as any[]) {
      if (!b || b.type !== "toolCall" || b.name !== "ask_user_question" || typeof b.id !== "string" || answered.has(b.id)) continue;
      // 畸形参数防御：模型异常输出（如 arguments={} 缺 questions）的调用不是可作答的提问。
      // 用与内核 runAskTool 同一份校验：不通过就跳过——不渲染卡片、不阻塞输入，
      // 更不能让一个坏调用把整个界面崩成错误页（2026-12-28 整页崩溃的直接死因）。
      if (validateAskParams(b.arguments) !== null) continue;
      pending.push({ toolCallId: b.id, agentName: sm.agentName, params: b.arguments as AskParams });
    }
  }
  return pending;
}

/** hook：订阅某会话的 pending 提问列表。 */
export function usePendingAsks(sessionId: string): PendingAsk[] {
  const messages = useSessionStore(s => s.messagesBySession[sessionId] ?? EMPTY);
  return useMemo(() => selectPendingAsks(messages), [messages]);
}

/** 卡片形态：open=等用户回答；closed=已终结（答完/取消，toolResult 可能尚在途）；stale=内核查无此问（重启残留）。 */
export type AskVerdict = "open" | "closed" | "stale";

/** 双检状态 → 卡片形态。answered/cancelled 都不算失效——回执可能被并行工具批次扣住数分钟。 */
export function classifyAsk(state: AskState | undefined): AskVerdict {
	if (state === "pending") return "open";
	if (state === "answered" || state === "cancelled") return "closed";
	return "stale";
}

const DISMISS_STORAGE_KEY = "wa-pi:ask-dismissed";
/** 单会话最多保留的关闭记录（toolCallId 不会回收，防无界增长） */
const MAX_DISMISSED_PER_SESSION = 50;

/** 用户本地关闭的提问（失效卡片 / 已终结但回执未到）。
 *  失效提问取消是 no-op、也不会再产生 toolResult，卡片永远等不到消息流卸载信号，
 *  所以必须允许本地关闭；标记按会话隔离并持久化，否则切会话/刷新会把关闭记录丢掉、卡片复活。 */
interface DismissedAskStore {
	/** sessionId → 已关闭的 toolCallId */
	bySession: Record<string, string[]>;
	dismiss: (sessionId: string, toolCallId: string) => void;
	/** 回收本会话里已不在 pending 的标记（其它会话的记录一律不动） */
	prune: (sessionId: string, aliveIds: Iterable<string>) => void;
	isDismissed: (sessionId: string, toolCallId: string) => boolean;
}

function saveDismissed(bySession: Record<string, string[]>): void {
	try {
		localStorage.setItem(DISMISS_STORAGE_KEY, JSON.stringify(bySession));
	} catch {
		/* 无 localStorage（隐私模式/非浏览器环境）：静默降级为仅内存 */
	}
}

/** 从 localStorage 恢复关闭标记（模块加载时调用一次；刷新后仍生效）。 */
export function loadDismissedFromStorage(): void {
	try {
		const raw = localStorage.getItem(DISMISS_STORAGE_KEY);
		if (!raw) return;
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object") return;
		const bySession: Record<string, string[]> = {};
		for (const [sid, ids] of Object.entries(parsed as Record<string, unknown>)) {
			if (!Array.isArray(ids)) continue;
			const clean = ids.filter((x): x is string => typeof x === "string");
			if (clean.length > 0) bySession[sid] = clean;
		}
		useDismissedAskStore.setState({ bySession });
	} catch {
		/* 坏数据当没有：不因缓存损坏而抛错 */
	}
}

export const useDismissedAskStore = create<DismissedAskStore>((set, get) => ({
	bySession: {},
	dismiss: (sessionId, toolCallId) =>
		set((s) => {
			const cur = s.bySession[sessionId] ?? [];
			if (cur.includes(toolCallId)) return s;
			const next = {
				...s.bySession,
				[sessionId]: [...cur, toolCallId].slice(-MAX_DISMISSED_PER_SESSION),
			};
			saveDismissed(next);
			return { bySession: next };
		}),
	prune: (sessionId, aliveIds) =>
		set((s) => {
			const cur = s.bySession[sessionId];
			if (!cur || cur.length === 0) return s;
			const alive = new Set(aliveIds);
			const kept = cur.filter((id) => alive.has(id));
			if (kept.length === cur.length) return s;
			const next = { ...s.bySession };
			if (kept.length === 0) delete next[sessionId];
			else next[sessionId] = kept;
			saveDismissed(next);
			return { bySession: next };
		}),
	isDismissed: (sessionId, toolCallId) =>
		(get().bySession[sessionId] ?? []).includes(toolCallId),
}));

loadDismissedFromStorage();

/** hook：某会话待回答的提问（已本地关闭的不计入）。 */
export function useVisibleAsks(sessionId: string): PendingAsk[] {
	const pending = usePendingAsks(sessionId);
	const dismissed = useDismissedAskStore((s) => s.bySession[sessionId]);
	return useMemo(
		() =>
			!dismissed || dismissed.length === 0
				? pending
				: pending.filter((a) => !dismissed.includes(a.toolCallId)),
		[pending, dismissed],
	);
}

/** hook：某会话是否处于「等待用户回答」阻塞态（已本地关闭的提问不再阻塞输入）。 */
export function useIsBlocked(sessionId: string): boolean {
  return useVisibleAsks(sessionId).length > 0;
}

const EMPTY: SessionMessage[] = [];

// ---- 作答草稿：展开卡片与折叠便签读写同一份（AskDock 按 toolCallId 持有），收起/展开、切换「其他」都不丢输入 ----

/** 单个问题的作答草稿。mode 只决定「提交时用哪个」：option 用 selected、other 用 custom；
 *   另一项在切换模式时保留（切回去即恢复），避免误点一下就丢掉已填内容。 */
export interface AskDraft {
	mode: "option" | "other";
	selected: Set<string>;
	custom: string;
	notes: string;
}

/** questionIndex → 草稿 */
export type AskDrafts = Record<number, AskDraft>;

function emptyDraft(): AskDraft {
	return { mode: "option", selected: new Set(), custom: "", notes: "" };
}

/** 按问题列表生成空白草稿。畸形参数（缺 questions / 非数组）返回空草稿，不抛错。 */
export function initDrafts(params: AskParams | null | undefined): AskDrafts {
	const drafts: AskDrafts = {};
	const questions = hasQuestionList(params) ? params.questions : [];
	questions.forEach((_, i) => {
		drafts[i] = emptyDraft();
	});
	return drafts;
}

/** 点普通选项：切到 option 模式，「其他」里已输入的文字保留。
 *  单选任何时候都只留点中的那个；
 *  多选在 option 模式下叠加，从「其他」切回时只加不减——选项区原本没有高亮，点哪个就该亮哪个。 */
export function patchPickOption(d: AskDraft, label: string, multi: boolean): AskDraft {
	const selected = new Set(d.selected);
	if (multi) {
		if (d.mode !== "other" && selected.has(label)) selected.delete(label);
		else selected.add(label);
	} else {
		selected.clear();
		selected.add(label);
	}
	return { ...d, mode: "option", selected };
}

/** 点「其他」：切到 other 模式，普通选项的选中保留（切回选项即恢复）。 */
export function patchPickOther(d: AskDraft): AskDraft {
	return { ...d, mode: "other" };
}

/** 草稿 → 提交体。任一问题未作答（普通模式无选中 / 「其他」文字为空）返回 null（不可提交）。
 *  后端契约：/answer 一次提交整个 toolCallId 的全部问题，不能逐问题提交。 */
export function buildReplyFromDraft(params: AskParams | null | undefined, drafts: AskDrafts): AskReply | null {
	// 畸形参数（缺 questions / 非数组 / 空列表）不可提交
	if (!hasQuestionList(params)) return null;
	const replies = params.questions.map((_, qi) => {
		const d = drafts[qi];
		if (!d) return null;
		const useCustom = d.mode === "other";
		if (useCustom ? d.custom.trim().length === 0 : d.selected.size === 0) return null;
		return {
			questionIndex: qi,
			selected: useCustom ? [] : [...d.selected],
			customText: useCustom ? d.custom.trim() : undefined,
			notes: d.notes.trim() || undefined,
		};
	});
	if (replies.some((r) => r === null)) return null;
	return { replies: replies as AskReply["replies"] };
}
