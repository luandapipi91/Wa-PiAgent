import { useEffect, useRef, useState } from "react";
import type { AgentName, AskParams } from "@wa-pi/shared";
import { AGENT_DEFS } from "@wa-pi/shared";
import { api } from "../../api-client";
import { useSessionStore } from "../../store/session";
import {
	buildReplyFromDraft,
	hasQuestionList,
	initDrafts,
	patchPickOption,
	patchPickOther,
} from "../../store/ask";
import type { AskDraft, AskDrafts } from "../../store/ask";
import { useTranslation } from "../../i18n/useTranslation";
import { Markdown } from "../blocks/Markdown";
import { MarkdownLink } from "../blocks/markdown-components";

/** 单次 answer/cancel-ask 请求超时；超时即视为本次尝试失败。 */
const SUBMIT_TIMEOUT_MS = 2_000;
/** 最多尝试次数（首次 + 2 次重试）。 */
const MAX_SUBMIT_ATTEMPTS = 3;

interface Props {
	sessionId: string;
	toolCallId: string;
	params: AskParams;
	agentName?: AgentName;
	/** double check 命中：后端 registry 已无此 ask（已取消/会话切换/重启残留）。显示失效并禁用提交。 */
	stale?: boolean;
	/** 受控草稿（AskDock 持有、与折叠便签共享，收起/展开不丢）。缺省时组件内部自持（独立使用/测试）。 */
	drafts?: AskDrafts;
	/** 草稿变化回调（受控模式必传）。 */
	onDraftChange?: (drafts: AskDrafts) => void;
	/** 提交被内核受理（200）：父层据此立即复检，避免把「回执在途」当成失效。 */
	onAccepted?: () => void;
	/** 收起弹窗回便签态（仅 UI 折叠，不触发 cancel-ask）。 */
	onCollapse?: () => void;
	/** 本地关闭卡片（仅失效场景：内核已无此 ask，取消是 no-op 也不会再有 toolResult）。 */
	onDismiss?: () => void;
}

/** 单个 ask_user_question 调用的表单。挂载即 pending；提交/取消后由父层在 pendingAsks 消失时卸载。 */
export function AskFormCard({
	sessionId,
	toolCallId,
	params,
	agentName,
	stale = false,
	drafts,
	onDraftChange,
	onCollapse,
	onDismiss,
	onAccepted,
}: Props) {
	// 非受控时自持一份；受控时以父层传入的为准（父层在收起/展开之间替我们保存）
	const [inner, setInner] = useState<AskDrafts>(() => initDrafts(params));
	const state = drafts ?? inner;
	const [submitting, setSubmitting] = useState(false);
	const [canceling, setCanceling] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// 提交收到 400 = 提问已失效（内核 registry 无此条目）→ 与 stale 同等对待：可本地关闭
	const [staleError, setStaleError] = useState(false);
	// 提交被受理但回执（toolResult）尚未到达：不得再判失效（回执可能被并行工具批次扣住数分钟）
	const [accepted, setAccepted] = useState(false);
	// 终态：内核查无此问（stale prop 或提交收到 400）→ 只读卡片，不再渲染成可勾选表单
	const terminal = stale || staleError;
	const { t } = useTranslation();

	const mountedRef = useRef(true);

	// 卸载后不再 setState（父层因 toolResult 到达或双检关闭而卸载卡片）
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const patch = (qi: number, fn: (d: AskDraft) => AskDraft) => {
		const next = { ...state, [qi]: fn(state[qi]) };
		if (drafts === undefined) setInner(next);
		onDraftChange?.(next);
	};

	// 选普通选项：切到 option 模式（「其他」文字保留，切回可恢复）。单选只保一个，多选可叠加。
	const toggleOption = (qi: number, label: string, multi: boolean) =>
		patch(qi, (d) => patchPickOption(d, label, multi));

	// 选「其他」：切到 other 模式（普通选项的选中保留，切回可恢复）。
	const chooseOther = (qi: number) => patch(qi, patchPickOther);

	// 畸形参数防御（模型异常输出可能给到 {} / 缺 questions 的 ask 调用）：
	// 这类提问不可作答 → 降级为只读提示卡片，绝不访问 params.questions.* 导致整页崩溃。
	const invalidParams = !hasQuestionList(params);

	// 「其他」必须输入非空文字；普通模式必须有选中项
	const reply = buildReplyFromDraft(params, state);
	const allAnswered = reply !== null;

	// 提交 = 「请求送达」为止的状态机。关键区分：
	// ① 首次就 400 → 内核确实没这个提问（重启残留），卡片转终态只读；
	// ② 200（或重试期 400 = 上一次其实已送达）→ 已受理：不再重试、不判定失效，
	//    回执可能被并行工具批次扣住数分钟，交给父层双检（answered→收起）收尾；
	// ③ 三次都失败（超时/网络/5xx）→ 如实提示失败并恢复可提交，不替用户自动取消。
	const handleSubmit = async () => {
		if (!reply || submitting || terminal || accepted) return;
		setSubmitting(true);
		setError(null);

		let delivered = false;
		for (let attempt = 0; attempt < MAX_SUBMIT_ATTEMPTS; attempt++) {
			if (!mountedRef.current) return;
			try {
				await api.post(
					`/api/sessions/${encodeURIComponent(sessionId)}/answer`,
					{ toolCallId, reply },
					SUBMIT_TIMEOUT_MS,
				);
				delivered = true;
				break;
			} catch (err) {
				// stale 判定用结构化的 HTTP 400（后端 ask 失效返回 400），不依赖文案
				if ((err as { status?: number })?.status === 400) {
					if (attempt === 0) {
						if (!mountedRef.current) return;
						setSubmitting(false);
						setStaleError(true);
						setError(t("ask.errorStale"));
						return;
					}
					delivered = true; // 上一次请求其实已送达，提问已被消费
					break;
				}
				// 超时/网络/5xx：还有额度就重试，耗尽后如实报错
			}
		}
		if (!mountedRef.current) return;
		setSubmitting(false);
		if (!delivered) {
			setError(t("ask.errorSubmit"));
			return;
		}
		setAccepted(true);
		onAccepted?.();
	};

	// 取消 = 让这个提问不再阻塞用户。
	// 失效提问（内核 registry 已无此条目）取消请求必然是 no-op、也不会再产生 toolResult，
	// 卡片永远等不到卸载信号 → 直接本地关闭；正常提问走 cancel-ask，等 toolResult 到达卸载。
	const handleCancel = async () => {
		if (submitting || canceling) return;
		// 已确认失效（stale prop 或提交收到 400）：取消请求必然是 no-op、也不会再有 toolResult，
		// 直接本地关闭，否则卡片永久阻塞输入框
		if (stale || staleError) {
			onDismiss?.();
			return;
		}
		setCanceling(true);
		setError(null);
		try {
			await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/cancel-ask`, {
				toolCallId,
			});
			setCanceling(false);
		} catch (err) {
			setCanceling(false);
			// 后端 400 = 提问已失效（内核 registry 无此条目）→ 同样本地关闭，
			// 否则卡片再也等不到 toolResult，会永久阻塞输入框。
			if ((err as { status?: number })?.status === 400) {
				onDismiss?.();
				return;
			}
			setError(t("ask.errorCancel"));
		}
	};

	const agentEm = agentName ? AGENT_DEFS[agentName]?.emoji : undefined;
	const title = t("ask.title", {
		emoji: agentEm ?? "📌",
		agent: agentName ?? t("ask.agentFallback"),
	});

	// 重新发起：把问题原文写回输入框，由用户确认后再发（不代替用户向 agent 发消息）
	const handleRequeue = () => {
		const text = t("ask.requeueText", {
			question: params.questions.map((q) => q.question).join("；"),
		});
		useSessionStore.setState((s) => ({
			editorTextInjection: {
				...s.editorTextInjection,
				[sessionId]: { text, ts: Date.now() },
			},
		}));
	};

	const shellClass =
		"rounded-lg border border-hairline bg-surface shadow-md";
	const header = (
		<div className="flex items-center justify-between px-4 py-2 border-b border-hairline">
			<span className="text-[calc(11.5px*var(--font-scale))] font-semibold text-accent">
				{title}
			</span>
		</div>
	);

	// 畸形参数（questions 缺失/非数组/结构非法）→ 只读降级卡片。
	// 一个坏调用不能把整页崩成「应用发生错误」；也不显示可提交表单（内核必然拒绝）。
	if (invalidParams) {
		return (
			<div className={shellClass} data-testid={`ask-card-${toolCallId}`}>
				{header}
				<div className="px-4 py-3 space-y-1.5">
					<span
						className="block text-[calc(11.5px*var(--font-scale))] text-danger"
						role="alert"
						data-testid={`ask-invalid-${toolCallId}`}
					>
						{t("ask.errorInvalid")}
					</span>
				</div>
				<div className="flex justify-end gap-2 px-4 py-2 border-t border-hairline">
					{onCollapse && (
						<button
							onClick={onCollapse}
							className="text-[calc(12px*var(--font-scale))] px-3 py-1 rounded-pill bg-surface-elevated text-secondary border-0 cursor-pointer mr-auto"
						>
							{t("ask.collapse")}
						</button>
					)}
					{onDismiss && (
						<button
							onClick={() => onDismiss()}
							className="text-[calc(12px*var(--font-scale))] px-3 py-1 rounded-pill bg-surface-elevated text-secondary border-0 cursor-pointer"
						>
							{t("common.close")}
						</button>
					)}
				</div>
			</div>
		);
	}

	const questionLines = params.questions.map((q, qi) => (
		<div
			key={qi}
			className="text-[calc(12.5px*var(--font-scale))] font-semibold text-primary"
		>
			Q{params.questions.length > 1 ? qi + 1 : ""} · {q.question}
		</div>
	));

	// 终态（内核查无此问：已取消/重启残留）：只读，不再渲染成可勾选表单。
	// 过去这里仍是一张带提交按钮的表单，提交被禁用，用户体验就是“点了没反应”。
	if (terminal) {
		return (
			<div className={shellClass} data-testid={`ask-card-${toolCallId}`}>
				{header}
				<div className="px-4 py-3 space-y-1.5">
					{questionLines}
					<span
						className="block text-[calc(11.5px*var(--font-scale))] text-danger"
						role="alert"
						data-testid={`ask-stale-${toolCallId}`}
					>
						{t("ask.errorStale")}
					</span>
				</div>
				<div className="flex justify-end gap-2 px-4 py-2 border-t border-hairline">
					{onCollapse && (
						<button
							onClick={onCollapse}
							className="text-[calc(12px*var(--font-scale))] px-3 py-1 rounded-pill bg-surface-elevated text-secondary border-0 cursor-pointer mr-auto"
						>
							{t("ask.collapse")}
						</button>
					)}
					<button
						onClick={handleRequeue}
						className="text-[calc(12px*var(--font-scale))] px-3 py-1 rounded-pill border-0 cursor-pointer"
						style={{ background: "var(--accent)", color: "var(--on-accent)" }}
					>
						{t("ask.requeue")}
					</button>
					<button
						onClick={() => onDismiss?.()}
						className="text-[calc(12px*var(--font-scale))] px-3 py-1 rounded-pill bg-surface-elevated text-secondary border-0 cursor-pointer"
					>
						{t("common.close")}
					</button>
				</div>
			</div>
		);
	}

	// 已受理：回答已送达宿迁，只等回执（toolResult）。不可重复提交，也绝不提示失效。
	if (accepted) {
		return (
			<div className={shellClass} data-testid={`ask-card-${toolCallId}`}>
				{header}
				<div className="px-4 py-3 space-y-1.5">
					{questionLines}
					<span
						className="block text-[calc(11.5px*var(--font-scale))] text-secondary"
						data-testid={`ask-accepted-${toolCallId}`}
					>
						{t("ask.accepted")}
					</span>
				</div>
			</div>
		);
	}

	return (
		<div
			className="rounded-lg border border-hairline bg-surface shadow-md"
			data-testid={`ask-card-${toolCallId}`}
		>
			{header}
			<div className="px-4 py-3 space-y-3 max-h-[50vh] overflow-auto">
				{params.questions.map((q, qi) => {
					const s = state[qi];
					const multi = q.multiSelect === true;
					const selPreview = [...s.selected]
						.map((lbl) => q.options?.find((o) => o.label === lbl)?.preview)
						.find(Boolean);
					const otherActive = s.mode === "other";
					return (
						<div key={qi} className="space-y-1.5">
							<div className="text-[calc(12.5px*var(--font-scale))] font-semibold text-primary">
								Q{params.questions.length > 1 ? qi + 1 : ""} · {q.question}
							</div>
							{q.options?.map((o) => {
								const checked = s.mode === "option" && s.selected.has(o.label);
								return (
									<button
										key={o.label}
										onClick={() => toggleOption(qi, o.label, multi)}
										className={`w-full text-left flex gap-2 items-start px-2.5 py-1.5 rounded-sm border transition-colors ${checked ? "bg-accent-soft border-accent text-primary" : "bg-surface border-hairline text-secondary hover:border-accent"}`}
									>
										<span className="text-accent">
											{multi ? (checked ? "☑" : "☐") : checked ? "◉" : "○"}
										</span>
										<span>
											<span className="font-medium text-primary">
												{o.label}
											</span>{" "}
											<span className="text-tertiary">— {o.description}</span>
										</span>
									</button>
								);
							})}
							{selPreview && (
								<div
									className="ml-6 bg-[#0d1117] text-[#c9d1d9] rounded-sm px-2.5 py-1.5 text-[calc(11px*var(--font-scale))] font-mono overflow-auto"
									data-testid={`ask-preview-${toolCallId}-${qi}`}
								>
									<Markdown
										text={selPreview}
										sessionId={sessionId}
										interactive={false}
										components={{ a: MarkdownLink }}
										className=""
										testId={null}
									/>
								</div>
							)}
							{/* 「其他」也是一种选项，与普通选项互斥；选中后必须输入文字 */}
							<button
								onClick={() => chooseOther(qi)}
								className={`w-full text-left flex gap-2 items-start px-2.5 py-1.5 rounded-sm border transition-colors ${otherActive ? "bg-accent-soft border-accent text-primary" : "bg-surface border-hairline text-secondary hover:border-accent"}`}
							>
								<span className="text-accent">{otherActive ? "◉" : "○"}</span>
								<span className="font-medium text-primary">
									{t("ask.otherOption")}
								</span>
							</button>
							{otherActive && (
								<textarea
									value={s.custom}
									onChange={(e) =>
										patch(qi, (d) => ({ ...d, custom: e.target.value }))
									}
									placeholder={t("ask.customAnswerPlaceholder")}
									rows={1}
									className="w-full bg-transparent border border-hairline rounded-sm text-primary outline-none text-[calc(12.5px*var(--font-scale))] p-2 resize-none"
								/>
							)}
							<div className="flex items-center gap-2">
								<span className="text-[calc(11px*var(--font-scale))] text-tertiary">
									{t("ask.notesLabel")}
								</span>
								<input
									value={s.notes}
									onChange={(e) =>
										patch(qi, (d) => ({ ...d, notes: e.target.value }))
									}
									className="flex-1 bg-transparent border border-hairline rounded-sm text-primary outline-none text-[calc(12px*var(--font-scale))] px-2 py-0.5"
								/>
							</div>
						</div>
					);
				})}
			</div>
			<div className="flex justify-end gap-2 px-4 py-2 border-t border-hairline">
				{onCollapse && (
					<button
						onClick={onCollapse}
						className="text-[calc(12px*var(--font-scale))] px-3 py-1 rounded-pill bg-surface-elevated text-secondary border-0 cursor-pointer mr-auto"
					>
						{t("ask.collapse")}
					</button>
				)}
				{error && (
					<span
						className="text-[calc(11.5px*var(--font-scale))] text-danger mr-auto"
						role="alert"
						data-testid={`ask-error-${toolCallId}`}
					>
						{error}
					</span>
				)}
				<button
					onClick={handleCancel}
					disabled={submitting || canceling}
					className="text-[calc(12px*var(--font-scale))] px-3 py-1 rounded-pill bg-danger-soft text-danger border-0 cursor-pointer disabled:opacity-50"
				>
					{t("common.cancel")}
				</button>
				<button
					onClick={handleSubmit}
					disabled={!allAnswered || submitting || stale}
					className="text-[calc(12px*var(--font-scale))] px-4 py-1 rounded-pill border-0 cursor-pointer disabled:cursor-not-allowed"
					style={{
						background:
							allAnswered && !submitting && !stale
								? "var(--accent)"
								: "var(--hairline-strong)",
						color: "var(--on-accent)",
					}}
				>
					{submitting ? t("ask.submitting") : t("ask.submit")}
				</button>
			</div>
		</div>
	);
}
