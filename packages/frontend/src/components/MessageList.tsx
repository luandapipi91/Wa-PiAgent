import type {
	SessionMessage,
	ToolResultMessage,
	PromptEvent,
	AgentName,
	AttachmentRef,
	DelegationSpec,
	ThinkingLevel,
} from "@wa-pi/shared";
import {
	HOST_DELEGATION_CUSTOM_TYPE,
	isModelAvailable,
	KERNEL_INTERCEPTED_COMMANDS,
	buildHostDelegationUserText,
} from "@wa-pi/shared";
import { useTranslation } from "../i18n/useTranslation";
import { useSessionStore } from "../store/session";
import { useProjectsStore } from "../store/projects";
import { useProvidersStore } from "../store/providers";
import { useSkillsStore } from "../store/skills";
import { useCommandsStore } from "../store/commands";
import {
	resolveThinking,
	useComposerPrefsStore,
	type DelegationDraft,
} from "../store/composer-prefs";
import { useUiPrefsStore } from "../store/ui-prefs";
import { api } from "../api-client";
import { fmtTok } from "../util/format";
import { Icon } from "./ui/Icon";
import {
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ClipboardEvent,
} from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { useToastStore } from "../store/toast";
import { copyToClipboard } from "../util/clipboard";
import { useAgentsStore } from "../store/agents";
import { useContactsStore } from "../store/contacts";
import { TaskDoneFrog } from "./ui/frog/TaskDoneFrog";
import { DelegateCard } from "./blocks/DelegateCard";
import { BackgroundTaskCard } from "./blocks/BackgroundTaskCard";
import {
	parseBackgroundWriteBack,
	BackgroundWriteBackChip,
} from "./blocks/BackgroundWriteBackChip";
import { HostDelegationCard } from "./delegation/HostDelegationCard";
import { useThrottledValue } from "./blocks/useThrottledValue";
import { ExportButton } from "./blocks/ExportButton";
import { FileChangeSummary } from "./blocks/FileChangeSummary";
import { InlineVideo } from "./blocks/InlineVideo";
import { Markdown } from "./blocks/Markdown";
import { MarkdownImage } from "./blocks/MarkdownImage";
import {
	splitMediaParagraphs,
	collectMediaItems,
	mediaUrlTransform,
	sameFilePath,
	type MediaItem,
} from "./blocks/media-utils";
import { ThinkingCard } from "./blocks/ThinkingCard";
import { TurnSummary } from "./blocks/TurnSummary";
import { OutputsCard } from "./blocks/OutputsCard";
import { OutputsTab } from "./blocks/OutputsTab";
import {
	togglePreservingViewport,
	isViewportToggleInFlight,
	registerViewportFollowGuard,
} from "./blocks/toggleViewport";
import { ToolCallsSegment } from "./blocks/ToolCallNested";
import { AnsiText } from "./ui/AnsiText";
import { mediaKindOf } from "./blocks/file-path";
import { attachmentThumbSrc, resolveAbsolutePath } from "./blocks/FilePill";
import { openFileOrPreview } from "../open-file-preview";
import {
	textToHtml,
	ensureChipStyles,
	registerAgentMeta,
	restoreFilePathTokens,
	renderAttachmentTail,
	parseAttachmentTailPaths,
	attachmentPathsToHtml,
	rangeHasToken,
	selectionToTokenText,
	restoreKnownCommands,
} from "../quick-invoke/tokens";

/** 消息内媒体清单：附件路径 → 图片/视频项（按出现顺序，同一文件只留首次）。
 *  用绝对路径做 src（附件尾段多为绝对路径，相对路径按项目 cwd 补全），与画廊定位同口径。 */
function mediaItemsFromAttachmentPaths(
	paths: string[],
	sessionId: string,
): MediaItem[] {
	const items: MediaItem[] = [];
	for (const p of paths) {
		const abs = resolveAbsolutePath(p, sessionId);
		const kind = mediaKindOf(abs);
		if (!kind) continue;
		if (items.some((it) => sameFilePath(it.src, abs))) continue;
		items.push({ src: abs, kind, name: abs.split("/").pop() || abs });
	}
	return items;
}

/** 消息内附件 chip（「附件:文件名」）点击：图片/视频 → 媒体画廊，其余 → 文件预览。
 *  与 FilePill 同一分发口径（openFileOrPreview 内部再分发 html → 浏览器面板）。
 *  路径按项目 cwd 补全：chip 的 data-token 存路径原文（上传多在上传目录，为绝对路径）。
 *  画廊以 gallery=message 打开，items 取「整条消息的附件媒体」（siblingPaths）——
 *  多条图片附件能按 图1→图2→图3 顺序切换，而不是被同目录历史文件顶替。 */
function openAttachmentChip(
	rawPath: string,
	sessionId: string,
	siblingPaths?: string[],
): void {
	const abs = resolveAbsolutePath(rawPath, sessionId);
	const kind = mediaKindOf(abs);
	if (kind) {
		const siblings = siblingPaths?.length ? siblingPaths : [rawPath];
		const all = mediaItemsFromAttachmentPaths(siblings, sessionId);
		const idx = all.findIndex(
			(it) => it.kind === kind && sameFilePath(it.src, abs),
		);
		useSessionStore.getState().openMediaPreview(
			idx >= 0
				? all
				: [{ src: abs, kind, name: abs.split("/").pop() || abs }],
			idx >= 0 ? idx : 0,
			sessionId,
			{ gallery: "message" },
		);
		return;
	}
	openFileOrPreview(abs, sessionId);
}

const EMPTY: SessionMessage[] = [];
const EMPTY_FILE_CHANGES: import("@wa-pi/shared").FileChangeSnapshot[] = [];

/** 会话新建中加载页窗口（ms）：发送 prompt 后超过该时长无回调则自动隐藏（兜底，防扩展命令无 agent turn 永久悬挂）。 */
export const INITIALIZING_WINDOW_MS = 20_000;

/** 切换会话骨架屏最短显示时长（ms）：缓存命中时拉取仅几毫秒，骨架一闪而过反而像闪烁；
 *  补足最短时长保证每次切换都有可感知的过渡。列表挂载不等此值（贴底列表提前就绪，骨架到点让位）。 */
export const SKELETON_MIN_DISPLAY_MS = 500;

interface Props {
	sessionId: string;
	/** 只读回放（如任务执行详情）：隐藏「重新发送」等交互按钮 */
	readOnly?: boolean;
}

export interface RenderedRow {
	main: SessionMessage;
	toolResults: Map<string, ToolResultMessage>;
	/** main 消息在 store messagesBySession 数组中的下标。渲染行会折叠 toolResult、
	 *  合并同回合 assistant，行下标远小于消息下标——「重新发送」截断必须用这个值。 */
	srcIndex: number;
	/** 合并行中专用的 streaming 起始 index（内容数组中从该 index 开始为新到达的流式块） */
	streamingStartIdx?: number;
	/** 与 main.message.content 等长：每个内容块所属 assistant 消息的 timestamp。
	 *  同回合多条 assistant 合并成一行后，块下标仍能反查到「发起该工具调用的那条消息」——
	 *  pi 每条 assistant 消息自带 timestamp（实测 167/173 条只含 1 个 toolCall），
	 *  它就是该次工具调用的发起时间，不需要前端另计。 */
	blockTimestamps?: number[];
	/** 本行包含的所有 JSONL 条目 id（同回合多条 assistant 折叠成一行时有多项）：
	 *  面板正文命中要跳到折叠行里的任意一条消息，不能只看 main 的 entryId。 */
	entryIds?: string[];
}

/** Virtuoso 列表项：消息行或独立流式占位行 */
export type VirtuosoRow =
	| { kind: "message"; key: string; row: RenderedRow; index: number }
	| { kind: "streaming"; key: string; streaming: SessionMessage };

// 行高估算常量：按实测校准。
// heightEstimates 不需要精确，但**宁低勿高**：用户向上滚动时，未测量行逐个被真实测量，
// 总高度=估算与实际混合值。高估会让总高骤减，浏览器把 scrollTop 钳到新的最大值（贴底），
// 表现为「鼠标往上滚就自动贴底、一直滚不上去」（真实长会话实测：估算总和 41028px、
// 真实 5669px，高估 7.2 倍——大头是折叠行把 thinking/toolCall 的展开高度也算进去了）。
// 所以折叠态按**折叠后**的形态估算：过程只算一行 TurnSummary，正文只算最后一段。
const EST_ROW_META = 22; // 角色元信息行（agent 名 · 时间）
const EST_ROW_BASE_USER = 55; // user 气泡内边距（无元信息行，实测 1 行消息 77px）
const EST_ROW_BASE_ASSISTANT = 51; // assistant 折叠行：元信息行 + 正文气泡内边距（实测 3 段正文 184px）
const EST_ROW_BASE_ASSISTANT_BARE = EST_ROW_META; // assistant 无正文行只有元信息（实测「本轮过程 · N 个步骤」一行 51px）
const EST_ROW_BASE_DEFAULT = 28; // 其它角色（无元信息行）
const EST_LINE_HEIGHT = 22; // 正文单行高度（2026-12-29 实测：14px × 1.6 = 22.4px；旧值 25 按已废弃字号估的，每行虚高 2.6px）
const EST_PARA_GAP = 16; // 空行分隔的段落间距（2026-12-29 实测 <p> margin-bottom 16px；与行高合计 38.4px/段，旧值 43 高估 ~11%）
const EST_CJK_PER_LINE = 80; // 正文每行可容纳的字符数（中文正文约 55；代码/JSON/日志行短且换行密集，按 80 避免把单行再折成多行）
const EST_NOTICE_HEIGHT = 56; // 系统提示行（extension_notify 等居中提示）
const EST_TURN_SUMMARY = 30; // TurnSummary 折叠摘要行（「本轮过程 · N 个步骤」）
const EST_OUTPUTS_TAB = 26; // 折叠态多段正文的「过程输出」凸起标签行
const EST_MIN_ROW_HEIGHT = 60; // 行最小高度（空内容/极短消息，0 会让 sizeTree 塌缩）

/**
 * 文本估算高度：换行即一行（每行至少一行高里的字符宽度折算），空行分隔的段落额外计段间距。
 * 区分「行」与「段」是关键：代码/JSON/日志类文本靠单换行堆叠（无段间距），
 * 普通 markdown 正文靠空行分段（段间有 margin，实测 600 段长消息 41.8px/段）。
 */
function estimateTextHeight(text: unknown): number {
	if (typeof text !== "string" || text.length === 0) return 0;
	let height = 0;
	const paras = text.split(/\n[ \t]*\n/);
	paras.forEach((para, index) => {
		let lines = 0;
		for (const line of para.split("\n")) {
			lines += Math.max(1, Math.ceil(line.length / EST_CJK_PER_LINE));
		}
		height += lines * EST_LINE_HEIGHT;
		if (index > 0) height += EST_PARA_GAP;
	});
	return height;
}

/** 按角色取行基础高度：user 无元信息行（只有气泡内边距），assistant 有 agent 名。 */
function baseHeightOf(role: unknown): number {
	if (role === "user") return EST_ROW_BASE_USER;
	if (role === "assistant") return EST_ROW_BASE_ASSISTANT;
	return EST_ROW_BASE_DEFAULT;
}

/** 消息体估算高度：区分 custom 提示、字符串内容、内容块数组（text/thinking/toolCall/image）。 */
function estimateContentHeight(message: any): number {
	if (message?.role === "custom") return EST_NOTICE_HEIGHT;
	const role = message?.role;
	const content = message?.content;
	const base = baseHeightOf(role);
	if (typeof content === "string") {
		return base + estimateTextHeight(content);
	}
	if (!Array.isArray(content)) return base;
	const texts: string[] = [];
	let hasProcess = false;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as any;
		if (b.type === "text") {
			if (typeof b.text === "string" && b.text.length > 0) texts.push(b.text);
		} else if (b.type === "thinking" || b.type === "toolCall") {
			hasProcess = true;
		}
		// image 块是气泡内的缩略 chip（非大图），随正文同行排布，不单独占行高
	}
	if (role === "assistant") {
		// 历史轮默认折叠（TurnSummary）：「过程」只占一行摘要；折叠态正文只显示最后一段
		// （多段时上方另有「过程输出」凸起标签）。thinking/toolCall 不计高——这正是
		// 旧公式高估 7 倍的来源（真实会话一行 160 个过程块估算 9911px、实际 1000px）。
		let height = texts.length > 0 ? EST_ROW_BASE_ASSISTANT : EST_ROW_BASE_ASSISTANT_BARE;
		if (hasProcess) height += EST_TURN_SUMMARY;
		if (texts.length > 1) height += EST_OUTPUTS_TAB;
		if (texts.length > 0) height += estimateTextHeight(texts[texts.length - 1]);
		return height;
	}
	// user / 其它：正文气泡全量渲染（多段文本同在一个气泡里）
	let height = base;
	for (const t of texts) height += estimateTextHeight(t);
	return height;
}

/**
 * 首个可见行的定位锚点：Virtuoso 行下标 + 视口顶边在该行内的偏移。
 * 用于回合结束折叠时保持用户阅读位置（scrollToIndex index/align:start/offset）。
 * 调用会强制布局。注意折叠后、浏览器钳位之前 scrollTop 可能仍大于新的最大值，
 * 因此按滚动坐标系（scrollTop + rect 相对差）算行顶边，视口顶边取钳位后的值。
 */
function firstVisibleAnchor(
	scroller: HTMLElement,
): { index: number; offset: number } | null {
	const scrollerTop = scroller.getBoundingClientRect().top;
	const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
	const viewportTop = Math.min(scroller.scrollTop, maxScrollTop);
	for (const it of Array.from(scroller.querySelectorAll("[data-item-index]"))) {
		const rect = it.getBoundingClientRect();
		const itemTop = scroller.scrollTop + (rect.top - scrollerTop);
		if (itemTop + rect.height > viewportTop) {
			return {
				index: Number((it as HTMLElement).dataset.itemIndex),
				offset: Math.max(0, Math.round(viewportTop - itemTop)),
			};
		}
	}
	return null;
}

/**
 * 估算单行高度（px），作为 Virtuoso heightEstimates 的初值。
 * 不精确也没关系：行真正渲染后被真实高度替换；作用是让挂载时的总高度
 * 从「所有未测量行按统一默认高度」变成接近真实，减少上滚过程中滚动条滑块尺寸跳变。
 */
export function estimateRowHeight(vr: VirtuosoRow): number {
	const message =
		vr.kind === "streaming" ? vr.streaming.message : vr.row.main.message;
	return Math.max(EST_MIN_ROW_HEIGHT, estimateContentHeight(message));
}

/** 按 JSONL 条目 id 找到消息行的下标；流式占位行不参与，找不到返回 -1。 */
export function findRowIndex(rows: VirtuosoRow[], entryId: string): number {
	return rows.findIndex(
		(vr) =>
			vr.kind === "message" &&
			(vr.row.entryIds?.includes(entryId) ||
				(vr.row.main.message as { entryId?: string } | undefined)
					?.entryId === entryId),
	);
}

/**
 * 无滚动输入标记时的最小判定幅度（px）：scrollTop 回退小于该值不当用户上翻，
 * 内容/滚动位置的微小变化小于该值不当「折叠伪造贴底」。
 * 虚拟列表行高测量收敛会产生几 px 的 scrollTop 回正（实测 2px，maxScrollTop 不变），
 * 误判会关闭贴底跟随（浮钮出现且不再消失）。真实上翻/折叠幅度远大于该值。
 */
export const NO_INPUT_SCROLL_MIN_DELTA = 12;

/**
 * 发送后的贴底意图窗口（ms）：窗口内内容高度短暂变短（流式占位切换）不算折叠。
 */
export const SEND_INTENT_WINDOW_MS = 1500;

export function MessageList({ sessionId, readOnly = false }: Props) {
	const { t } = useTranslation();
	const messages = useSessionStore(
		(s) => s.messagesBySession[sessionId] ?? EMPTY,
	);
	const streaming = useSessionStore(
		(s) => s.streamingBySession[sessionId] ?? null,
	);
	/** 面板正文命中后的跳转目标（消息就绪后定位并高亮，然后清空） */
	const jumpTarget = useSessionStore((s) => s.jumpTarget);
	/** 正在高亮闪烁的消息条目 id（1.5 秒后清除） */
	const [flashEntryId, setFlashEntryId] = useState<string | null>(null);
	// 本会话是否有正在运行的子代理（delegate/fleet）。返回布尔：running 期间稳定 true，
	// 不随 progress 内容更新（output/tools 每帧变）重渲染，只有开始/结束转换才触发重渲染。
	// 用于驱动「子代理回复期间自动滚动」——子代理流式内容走 progressByToolCall，不走
	// streamingBySession，主流 streaming effect 覆盖不到。
	const hasRunningSubagent = useSessionStore((s) => {
		const psc = s.progressSessionByToolCall;
		for (const tcId of Object.keys(s.progressByToolCall)) {
			if (psc[tcId] !== sessionId) continue;
			const byAgent = s.progressByToolCall[tcId];
			for (const p of Object.values(byAgent)) {
				if (p.status === "running") return true;
			}
		}
		return false;
	});
	// 本会话 agent 状态：agent_start → "thinking"，agent_end → "idle"。
	// 主 agent 调用普通工具（bash/read/edit 等非 delegate/fleet）时 streaming 已被
	// toolCall 的 message_end 清空，但主 turn 未结束（agent_end 未到）——工具执行中 /
	// toolResult 到达都发生在 thinking 期间。用它覆盖「工具调用阶段自动滚动」。
	const status = useSessionStore((s) => s.statusBySession[sessionId]);
	const historyLoading = useSessionStore(
		(s) => s.historyLoadingBySession[sessionId] ?? false,
	);
	const pendingPromptAt = useSessionStore(
		(s) => s.pendingPromptAtBySession[sessionId] ?? 0,
	);
	const promptError = useSessionStore(
		(s) => s.promptErrorBySession[sessionId] ?? "",
	);
	// 「会话新建中」窗口：发送 prompt 后 20s 内、无消息/流式时显示加载页；到期自动隐藏（兜底）。
	// 时间戳+窗口方案：不依赖回调清除逻辑，回调到达后 messages 非空、条件自然失效；
	// 无回调时窗口到期由下方一次性定时器触发重渲染自然隐藏。
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!pendingPromptAt) return;
		const remain = pendingPromptAt + INITIALIZING_WINDOW_MS - Date.now();
		if (remain <= 0) return;
		const t = setTimeout(() => setNow(Date.now()), remain + 50);
		return () => clearTimeout(t);
	}, [pendingPromptAt]);
	const showSessionInitializing =
		!promptError &&
		pendingPromptAt > 0 &&
		now - pendingPromptAt < INITIALIZING_WINDOW_MS &&
		messages.length === 0 &&
		!streaming;
	// transient 网络错误（Connection error/timeout）时为 "degraded"：
	// 驱动「重新发送」按钮（transient 不进对话流，原 stopReason:error 条件永不命中）。
	const netDegraded = useSessionStore(
		(s) => s.netStatusBySession[sessionId] === "degraded",
	);
	// useMemo 保持历史行引用稳定：流式期间 streaming 每帧变化触发重渲染时，
	// 配合 MessageRow 的 React.memo，历史行整体跳过重渲染（含 Markdown 重解析）。
	const allRows = useMemo(() => preprocess(messages), [messages]);
	// 隐藏自动委派摘要行；allRows（隐藏前序列）供「重新发送」重试锚点搜索——
	// 被隐藏的摘要行仍是委派失败轮的锚点，只是不渲染。
	const { visible: rows, visibleOf } = useMemo(
		() => hideAutoDelegationUserRows(allRows),
		[allRows],
	);
	const session = useProjectsStore((s) =>
		s.sessions.find((x) => x.id === sessionId),
	);
	const agents = useAgentsStore((s) => s.list);
	// 订阅仅为触发重渲染：loadContacts 注册 chip-im 渲染 meta 完成后，
	// 历史消息里的 @im-push-to chip 从「未注册灰化」恢复为正常显示（与上方 agents 订阅同理）
	useContactsStore((s) => s.contacts);

	// 确保 chip 样式注入（幂等，只在首次注入；document 可能为 undefined 时跳过）
	ensureChipStyles();
	// 同步注册所有智能体头像信息供 chip 渲染查找（render 阶段执行，确保 textToHtml 调用时 meta 已就绪）。
	// registerAgentMeta 是幂等 Map.set，每次 render 重写无副作用。
	for (const a of agents) {
		registerAgentMeta(a.displayName, {
			avatar: a.avatar,
			avatarColor: a.avatarColor,
		});
	}

	// 历史加载中：显示居中骨架过渡（每次切换会话都走，含缓存命中；由 SKELETON_MIN_DISPLAY_MS
	// 补足最短显示时长，避免一闪而过）。与「会话新建中」互斥：pending 窗口内只显示一个 loading
	//（新会话发送场景历史请求会与 pending 同时满足，叠加成两个 loading）。
	const showHistoryLoading =
		!promptError &&
		historyLoading &&
		!streaming &&
		!showSessionInitializing;

	// 骨架实际渲染状态：showHistoryLoading 立即显示；结束后补足最短显示时长再隐藏。
	// 覆盖层消失时下方贴底列表已挂载就绪（Virtuoso 门控用 showHistoryLoading，不等最短时长）。
	const [skeletonShown, setSkeletonShown] = useState(false);
	const skeletonShownAtRef = useRef(0);
	const skeletonHideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	// 列表首帧渲染完成信号（Virtuoso rangeChanged 首次回调）。骨架撤除以此为前提：
	// 「先渲染后撤」splash 模式——撤骨架瞬间露出的是已贴底渲染完成的列表，
	// 消除「骨架撤了但列表未就绪」的空帧闪烁（用户实测残留的最后一闪）。
	const [listRendered, setListRendered] = useState(false);
	useEffect(() => {
		// 切换会话：重置（新会话重新走 渲染→放行）
		setListRendered(false);
	}, [sessionId]);


	useEffect(() => {
		if (showHistoryLoading) {
			if (skeletonHideTimerRef.current) clearTimeout(skeletonHideTimerRef.current);
			skeletonShownAtRef.current = Date.now();
			setSkeletonShown(true);
		} else if (skeletonShown) {
			const hide = () => {
				setSkeletonShown(false);
				skeletonHideTimerRef.current = undefined;
			};
			if (!listRendered) {
				// rangeChanged 未触发（空列表/测试环境）：2.5s 兜底强制撤（宁可见内容不白屏）
				skeletonHideTimerRef.current = setTimeout(hide, 2500);
				return;
			}
			const remain = Math.max(
				0,
				SKELETON_MIN_DISPLAY_MS - (Date.now() - skeletonShownAtRef.current),
			);
			skeletonHideTimerRef.current = setTimeout(hide, remain);
		}
	}, [showHistoryLoading, skeletonShown, listRendered]);
	useEffect(
		() => () => {
			if (skeletonHideTimerRef.current) clearTimeout(skeletonHideTimerRef.current);
		},
		[],
	);

	// 「重新发送」：两种触发场景（回合已结束 status!==thinking 且无流式）：
	//  1. 末条是失败的 assistant 回复（stopReason:error，如鉴权/配额 fatal 错误）
	//  2. transient 网络错误（netDegraded）——此类错误不进对话流，末条仍是 user 消息
	// 两种都定位到最后一条 user 消息，在其下方显示按钮；重发或发新消息后按钮自动消失。
	// 回合进行中（status==="thinking"：正常思考 / 工具执行 / pi 自动重试退避）不显示——
	// 重试期间 netDegraded 仍在 + streaming 无 + 末条是 user，曾误命中条件，但回合未结束。
	//
	// 锚点搜索在隐藏前序列（allRows）：委派摘要行被隐藏后仍是委派失败轮的锚点，
	// 否则按钮错位到上一轮 user 行，重发会误透传委派/连带裁掉失败委派轮。
	// resendUserIdx（displayRows 渲染下标）与 resendSrcIndex（messagesBySession
	// 截断/透传下标）解耦：锚点行被隐藏时按钮落到其后第一条可见行（委派卡片附近/该轮末尾），
	// 但重发仍从被隐藏的摘要 user 行截断；此时按钮挂在非锚点行上，重发文本取
	// resendAnchorText（摘要原文），不能取渲染行文本（assistant 错误文字等）。
	let resendUserIdx = -1;
	let resendSrcIndex = -1;
	let resendAnchorText = "";
	const lastMsg = rows[rows.length - 1]?.main.message as any;
	const turnEnded = !streaming && status !== "thinking";
	const isFatalErrorTurn =
		turnEnded && lastMsg?.role === "assistant" && lastMsg?.stopReason === "error";
	// transient 错误后 streaming 占位已被清掉，末条是 user 消息
	const isTransientErrorTurn =
		turnEnded && netDegraded && lastMsg?.role === "user";
	if (!readOnly && (isFatalErrorTurn || isTransientErrorTurn)) {
		for (let i = allRows.length - 1; i >= 0; i--) {
			if ((allRows[i].main.message as any).role === "user") {
				const am = allRows[i].main.message as any;
				resendSrcIndex = allRows[i].srcIndex;
				resendAnchorText =
					typeof am.content === "string"
						? am.content
						: (am.content?.[0]?.text ?? "");
				// 渲染锚点：锚点行可见 → 它本身；被隐藏 → 其后第一条可见行
				for (let j = 0; j < visibleOf.length; j++) {
					if (visibleOf[j] >= i) {
						resendUserIdx = j;
						break;
					}
				}
				break;
			}
		}
	}
	const handleResend = useCallback(
		(text: string, srcIndex: number, attachments?: AttachmentRef[]) => {
			// 过期模型（provider 已删、prefs 残留）直接放弃重发：不裁剪、不发送，
			// 否则消息被裁掉后后端才报模型解析失败，用户丢了原消息。
			const prefs = useComposerPrefsStore.getState().bySession[sessionId];
			if (!isModelAvailable(prefs?.model, useProvidersStore.getState().providers))
				return;
			// @ 委派重发：透传仅认紧邻 —— messages[srcIndex+1] 必须就是 wa-pi-delegation
			// custom 行（落盘相邻由集成测试保障）。不可向后扫：锚点错位/上一轮重发时
			// 会把不相邻的后续轮次卡片行误带委派重新执行，且 truncate 会连带裁掉失败委派轮。
			// 紧邻但 details 缺 delegations（压缩/损坏）→ 保持 undefined 退化为纯文本重发，不抛错。
			let delegationId: string | undefined;
			let delegations: DelegationSpec[] | undefined;
			let drafts: DelegationDraft[] | undefined;
			const msgs =
				useSessionStore.getState().messagesBySession[sessionId] ?? EMPTY;
			const nm = msgs[srcIndex + 1]?.message as any;
			if (
				nm?.role === "custom" &&
				nm?.customType === HOST_DELEGATION_CUSTOM_TYPE &&
				Array.isArray(nm?.details?.delegations)
			) {
				// as 断言：nm 是 any，Array.isArray 不产生收窄，局部常量显式定型供下方 map 使用
				const specs = nm.details.delegations as DelegationSpec[];
				delegations = specs;
				// 重发必须生成新批次 delegationId（host_ 前缀，与首发 Composer 同源），
				// 不复用历史 toolCallId：进度事件按 delegationId 键写入 progressByToolCall，
				// 复用旧 id 会把新批次进度写到旧卡片上
				delegationId = `host_${crypto.randomUUID()}`;
				// 乐观 host 卡片行的回滚凭据需要卡片草稿（校验失败还回输入框）：
				// 由 specs 还原（历史行只存规格，展示名还原不出 → agentLabel 用标识兜底；
				// AttachmentDraft 与 AttachmentRef 同构，attachments 原样透传）
				drafts = specs.map((x) => ({
					id: crypto.randomUUID(),
					agent: x.agent,
					agentLabel: x.agent,
					task: x.task,
					model: x.model,
					thinking: x.thinking,
					attachRounds: x.attachRounds,
					attachments: x.attachments,
				}));
			}
			// 原地重试：先裁掉该用户消息及之后所有行（失败的 assistant/错误），
			// 再乐观重建用户消息 + loading（与首次发送一致，不等 SDK 回声），最后发 prompt。
			// SDK 的 message_start(user) 回声会替换乐观占位（同步 timestamp），避免叠加。
			// 注意：truncate 的 fromIndex 是 messagesBySession 下标，不是渲染行下标。
			useSessionStore.getState().truncate(sessionId, srcIndex);
			const resendStore = useComposerPrefsStore.getState();
			const resendModel = prefs?.model ?? resendStore.defaults.model;
			const payload = buildResendPrompt({
				session,
				sessionId,
				text,
				attachments,
				model: resendModel,
				thinking: resolveThinking(
					resendModel,
					prefs?.thinking,
					resendStore.defaults.thinkingByModel,
				),
				// 委派两栏与会话主模型同源（会话 prefs），但无全局 defaults 回退：
				// undefined 归一为 null（跟随）——重发请求体必须显式携带（null=重置句柄）
				delegateModel: prefs?.delegateModel ?? null,
				delegateThinking: prefs?.delegateThinking ?? null,
				// @ 委派批次（有委派 custom 行时透传；缺省 = 纯文本重发）
				delegationId,
				delegations,
			});
			if (payload && session) {
				useSessionStore
					.getState()
					// 附件一并随重建的乐观消息保留：重试再失败时仍能带着附件重试。
					// 委派重发走乐观 host 卡片（与首发一致）：user 行后追加执行中卡片行，
					// 并记录回滚凭据（delegationId/drafts），校验失败可整行回滚、卡片还回输入框
					.optimisticSend(
						sessionId,
						text,
						session.primaryAgent,
						attachments,
						delegationId && delegations && drafts
							? { delegationId, delegations, drafts }
							: undefined,
					);
				// 重发清除 transient degraded 标记（kernel 侧 prompt 也会清除 netDegraded）
				useSessionStore.getState().clearNetStatus(sessionId);
				void api.post(
					`/api/agents/${encodeURIComponent(payload.projectId)}/${encodeURIComponent(payload.sessionId)}/prompt`,
					{
						agentName: payload.agentName,
						text: payload.text,
						model: payload.model,
						thinking: payload.thinking,
						// 委派两栏随 payload 转发（null=重置跟随）：重发路径与普通发送/新会话
						// 同语义，漏转发会退化为 undefined、kernel 不变更句柄，重置静默失效
						delegateModel: payload.delegateModel,
						delegateThinking: payload.delegateThinking,
						attachments: payload.attachments,
						// @ 委派批次透传（内核重新执行委派并落盘新的结果行）；
						// 纯文本重发时两者均 undefined，JSON 序列化后不会出现在请求体里
						delegationId: payload.delegationId,
						delegations: payload.delegations,
					},
				);
			}
		},
		[session, sessionId],
	);

	const virtuosoRef = useRef<VirtuosoHandle>(null);
	// 每会话只滚一次到最新回复的守卫：记录已初始化的 sessionId。
	// MessageList 跨会话切换不卸载（key={sessionId} 仅重建 Virtuoso），故 ref 持久，
	// 同会话后续消息增长（流式/新轮）不在此抢滚动（由 followOutput 跟随）。
	const didInitScrollRef = useRef<string | null>(null);
	// stickBottom：用户是否「停在底部」。用户向上翻阅即置 false——此时即便 AI 在回复，
	// 也不抢滚动（不阻碍用户阅读历史）；用户回到底部或点浮动按钮再置 true。
	const [stickBottom, setStickBottom] = useState(true);
	// ref 供回调/定时读取最新值（闭包不随渲染刷新）
	const stickBottomRef = useRef(stickBottom);
	stickBottomRef.current = stickBottom;
	// 用户主动滚动输入检测：wheel/touch/keyboard/滚动条拖动 刷新时间戳。
	// 用于区分「用户主动滚动」与「内容高度被动变化」（折叠/展开/流式定稿/图片加载）——
	// 后者不应置 stickBottom=false（贴底时折叠/展开反复出现浮钮的根因）。
	const lastUserScrollInputRef = useRef(0);
	// 最近一次「用户发送」时刻。发送是明确的回底意图：紧随其后的流式占位切换会让内容
	// 高度短暂变短并 clamp 到底部，不能按「折叠伪造贴底」处理（否则贴底跟随被关闭）。
	const lastSendAtRef = useRef(0);
	const markUserScrollInput = useCallback(() => {
		lastUserScrollInputRef.current = Date.now();
		fakeAtBottomRef.current = false;
	}, []);
	const isUserScrollInput = useCallback(() => {
		return Date.now() - lastUserScrollInputRef.current < 350;
	}, []);
	// 滚动条拖动：pointerdown 后 pointermove 持续刷新输入标记（拖动超过 350ms 不中断）
	const pointerDownRef = useRef(false);
	const handlePointerDown = useCallback(() => {
		pointerDownRef.current = true;
		markUserScrollInput();
	}, [markUserScrollInput]);
	const handlePointerMove = useCallback(() => {
		if (pointerDownRef.current) markUserScrollInput();
	}, [markUserScrollInput]);
	const handlePointerUp = useCallback(() => {
		pointerDownRef.current = false;
	}, []);
	// 键盘滚动（PageUp/PageDown/方向键/Home/End/空格）
	const handleKeyDown = useCallback(
		(e: KeyboardEvent) => {
			const SCROLL_KEYS = [
				"PageUp",
				"PageDown",
				"ArrowUp",
				"ArrowDown",
				"Home",
				"End",
				" ",
			];
			if (SCROLL_KEYS.includes(e.key)) markUserScrollInput();
		},
		[markUserScrollInput],
	);
	// 会话内是否曾贴底：atBottomStateChange(true) 置位。进入会话定位重试用它区分
	// 「定位失败从未贴底」（重试）与「用户已贴底后上翻」（不拉回）。
	const everAtBottomRef = useRef(false);
	// 自动滚动激活：主 agent 回复（streaming/thinking）或子代理运行中。
	// followOutput 回调在列表内容增长时触发，闭包每帧随渲染刷新，直接读最新 state。
	const autoScrollActive = !!(
		streaming ||
		hasRunningSubagent ||
		status === "thinking"
	);
	// ref 供 atBottomStateChange 回调读取最新值（回调闭包不随渲染刷新）
	const autoScrollActiveRef = useRef(autoScrollActive);
	autoScrollActiveRef.current = autoScrollActive;

	// 行高重算代数：+1 让 Virtuoso 换 key 重新挂载，从而清空行高缓存（sizeTree）并按
	// heightEstimates + 实测重建。Virtuoso 没有 resetSizes 之类的接口，重挂载是唯一途径。
	// 为什么需要：行被卸载后缓存保留的是「卸载那一刻的高度」。用户展开某轮后点「回到最新」，
	// 展开行被卸载，再上滚时它重新挂载成折叠态、实测高度远小于缓存 → 列表总高骤减
	// （实测 8264→5987，塔 2277px）→ 视口被 clamp 到贴底 / 重置到列表头。
	const [listEpoch, setListEpoch] = useState(0);
	// 会话切换：停留状态归位、行高重算代数归零（避免无用重建）。
	useEffect(() => {
		setStickBottom(true);
		setListEpoch(0);
		everAtBottomRef.current = false;
	}, [sessionId]);

	// 同回合多 block 合并：SDK 对一个 turn 的每个 block（thinking/text/toolCall）发独立
	// message_start/end，store 在每个 block 的 message_end 即定稿进 messages 并清空 streaming。
	// 于是「block N 已定稿 + block N+1 流式中」会同时渲染两条 assistant 行 → 两个机器人头像。
	// 这里把同 agent 的流式增量并入最后一条已定稿 assistant 行，让整个回合始终是一个头像/一行。
	const lastRow = rows[rows.length - 1];
	const mergeStreamingIntoLast =
		!!streaming &&
		!!lastRow &&
		(lastRow.main.message as any).role === "assistant" &&
		lastRow.main.agentName === streaming.agentName;

	let displayRows = rows;
	if (mergeStreamingIntoLast) {
		const lastMain = lastRow.main.message as any;
		const streamingMain = streaming!.message as any;
		const merged: RenderedRow = {
			main: {
				agentName: lastRow.main.agentName,
				message: {
					...lastMain,
					content: [...(lastMain.content ?? []), ...(streamingMain.content ?? [])],
				},
			},
			toolResults: lastRow.toolResults,
			srcIndex: lastRow.srcIndex,
			streamingStartIdx: (lastMain.content ?? []).length,
			entryIds: lastRow.entryIds,
		};
		displayRows = [...rows.slice(0, -1), merged];
	}

	// virtuoso 数据：displayRows + 独立流式占位行（未合并进末行时追加在末尾）。
	// computeItemKey 消费。key 基础为 agentName:timestamp，重复时追加序号后缀保证唯一
	// （同 turn 多 assistant 被 custom 消息隔断、不同 turn 巧合同 timestamp 等场景）。
	const lastContentIdx = useMemo(() => {
		// 找最后一条"内容消息"（非 custom 系统提示行）：
		// custom 行（extension_notify 通知 / agent_switch / compaction_status / reload_config）
		// 仅作为系统间距提示渲染居中行，不承载实际消息内容。文件修改清单应挂在最后一条
		// 真正的消息内容下，而非最后一条系统提示行——否则末尾插入 notify 通知（如插件反馈）
		// 会抢占 i === displayRows.length - 1，把文件修改清单顶掉。
		return lastContentRowIndex(displayRows);
	}, [displayRows]);

	const listRows = useMemo<VirtuosoRow[]>(() => {
		const seen = new Map<string, number>();
		const out: VirtuosoRow[] = displayRows.map((row, i) => {
			let key = `${row.main.agentName ?? ""}:${(row.main.message as any).timestamp}`;
			const n = seen.get(key) ?? 0;
			seen.set(key, n + 1);
			if (n > 0) key = `${key}#${n}`;
			return { kind: "message" as const, key, row, index: i };
		});
		if (streaming && !mergeStreamingIntoLast) {
			out.push({
				kind: "streaming",
				key: `streaming:${(streaming.message as any).timestamp}`,
				streaming,
			});
		}
		return out;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [displayRows, streaming, mergeStreamingIntoLast]);

	// 列表重挂载的 key：会话 + 高度重算代数
	const listKey = `${sessionId}:${listEpoch}`;
	// 行高估算（见 estimateRowHeight）：作为 Virtuoso heightEstimates 的初值。
	// 只在列表首次挂载（历史就绪、listRows 即全量历史）时构建一次——
	// heightEstimates 是库的输入信号，流式期间每 token 重算会反复重建 sizeTree，
	// 反而引入跳动。换会话或重算代数变化（整列重挂载）时重建。
	const rowEstimatesRef = useRef<{ key: string; values: number[] } | null>(
		null,
	);
	if (rowEstimatesRef.current && rowEstimatesRef.current.key !== listKey) {
		rowEstimatesRef.current = null;
	}
	if (!rowEstimatesRef.current && !showHistoryLoading && listRows.length > 0) {
		rowEstimatesRef.current = {
			key: listKey,
			values: listRows.map(estimateRowHeight),
		};
	}
	const heightEstimates = rowEstimatesRef.current?.values;

	// 面板正文命中：消息就绪后定位到目标行并高亮；找不到（被压缩/别的分支）只打开会话
	useEffect(() => {
		if (!jumpTarget || jumpTarget.sessionId !== sessionId) return;
		if (messages.length === 0) return; // 等历史加载（5 秒兜底见下一个 effect）
		const index = findRowIndex(listRows, jumpTarget.entryId);
		if (index >= 0) {
			virtuosoRef.current?.scrollToIndex({
				index,
				align: "center",
				behavior: "auto",
			});
			setFlashEntryId(jumpTarget.entryId);
			// 用户意图是看命中消息：关掉贴底跟随，别让流式/收敛逻辑把人拽走
			setStickBottom(false);
		}
		useSessionStore.getState().clearJump();
	}, [jumpTarget, sessionId, messages.length, listRows]);

	// 跳转目标一直等不到消息（加载失败/会话为空）：5 秒后放弃，只保留「打开会话」
	useEffect(() => {
		if (!jumpTarget || jumpTarget.sessionId !== sessionId) return;
		if (messages.length > 0) return;
		const target = jumpTarget;
		const timer = setTimeout(() => {
			const cur = useSessionStore.getState().jumpTarget;
			if (
				cur &&
				cur.sessionId === target.sessionId &&
				cur.entryId === target.entryId
			) {
				useSessionStore.getState().clearJump();
			}
		}, 5000);
		return () => clearTimeout(timer);
	}, [jumpTarget, sessionId, messages.length]);

	// 高亮闪烁：1.5 秒后自动消退
	useEffect(() => {
		if (!flashEntryId) return;
		const timer = setTimeout(() => setFlashEntryId(null), 1500);
		return () => clearTimeout(timer);
	}, [flashEntryId]);

	useEffect(() => {
		// 空列表（无消息）没有内容可等：直接视为渲染完成（rangeChanged 不会触发）
		if (listRows.length === 0) setListRendered(true);
	}, [listRows.length]);


	// 浮动按钮「滚动到底部」：跳到最后一项并恢复贴底跟随。
	const scrollToEnd = useCallback(() => {
		virtuosoRef.current?.scrollToIndex({
			index: listRows.length - 1,
			align: "end",
			behavior: "auto",
		});
	}, [listRows.length]);
	// 「回到最新」：先按当前形态重算行高，再贴底。
	// 背景：行卸载后 Virtuoso 缓存的是卸载那一刻的高度；若行在视口外、状态已经变了
	// （如展开的行被收起），上滚时重新挂载会当场改高度 → 总高塔缩 → 视口被拽走。
	// 跳到尾部的瞬间所有行都会经历卸载/重挂，是校正缓存的正确时机：
	// 换 key 重挂 → 缓存清空 → 只有折叠形态的高度（与用户此刻看到的一致）→ 上滚不再变。
	// 代价：所有行内临时状态（本轮过程/过程输出展开态）随之归位——与直接跳到末尾的
	// 视觉效果一致，用户不会看到额外变化。
	const handleScrollToBottom = useCallback(() => {
		fakeAtBottomRef.current = false;
		userScrolledAwayRef.current = false;
		setStickBottom(true);
		setListEpoch((e) => e + 1);
	}, []);

	// 发送消息恢复贴底跟随。
	// 背景：进入会话定位到底存在竞态（scrollToEnd 与 Virtuoso 数据就绪竞争）——偶发定位
	// 失败后视口停在中部/顶部，atBottomStateChange(false) 把 stickBottom 置 false；此后用户
	// 发送新消息，三条自动滚动路径（强制贴底 effect / 200ms interval / followOutput）全部
	// 依赖 stickBottom=true → 全部失效 → 新消息在视口外（「发送消息不自动滚到底」）。
	// 发送动作本身是明确的「回到最新」意图（标准 IM 行为），应恢复跟随。检测信号：
	// 历史已加载（didInitScrollRef 已设置）后，最后一条 user 消息的时间戳变化 = 用户新发送/
	// 回声。历史首次填充时 didInitScrollRef 未设置，不触发（避免初始化滚动被重复拉起）。
	// 该恢复不影响 319fd76b 语义：AI 回复中（无新 user 消息）用户上翻仍不抢滚动。
	const lastUserTs = useMemo(() => {
		for (let i = displayRows.length - 1; i >= 0; i--) {
			const m = displayRows[i].main.message as any;
			if (m.role === "user") return m.timestamp as number | undefined;
		}
		return undefined;
	}, [displayRows]);
	const prevUserTsRef = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!didInitScrollRef.current?.startsWith(`${sessionId}:`)) return;
		if (lastUserTs === undefined) return;
		// 历史首次就绪：只记录基线，不当成「用户新发送」触发重算/重建
		// （否则每次进会话都白重建一次列表，历史行 Markdown 要多解析一遍）
		if (prevUserTsRef.current === undefined) {
			prevUserTsRef.current = lastUserTs;
			lastSendAtRef.current = Date.now();
			setStickBottom(true);
			return;
		}
		if (lastUserTs !== prevUserTsRef.current) {
			prevUserTsRef.current = lastUserTs;
			lastSendAtRef.current = Date.now();
			setStickBottom(true);
			// 发送 = 明确的「回到最新」意图，与浮钮同语义：重算行高再贴底。
			// 否则用户上翻很远后直接发消息，上方未挂载行的旧高度仍留在缓存里，
			// 下次上滚依旧会塌（与浮钮同一根因）。
			setListEpoch((e) => e + 1);
		}
	}, [lastUserTs, sessionId]);

	// 进入会话（含切换）：历史消息到达后定位到最新回复。依赖 listRows.length 是关键——
	// SessionView 异步 api.get(.../messages) 加载历史，首访空缓存时本 effect 首次运行
	// listRows 仍为空（早退）；历史到达后 listRows.length 由 0 变非空才重跑滚到底。
	// 若仅依赖 [sessionId]，历史到达后不重跑 → 用户停在历史顶部（回归）。didInitScrollRef
	// 守卫每会话只滚一次：同会话后续消息增长由 followOutput 跟随，不在此抢滚动。
	//
	// 已知竞态：Virtuoso 首次大数据渲染（虚拟化测量未就绪）时 scrollToIndex 可能静默失败，
	// 偶发导致视口停在顶部/中部，atBottomStateChange(false) 把 stickBottom 置 false——
	// 此后用户发送消息三条自动滚动路径全失效（已由「发送恢复贴底」逻辑兜底，但进入会话
	// 本身看不到最新回复仍是体验问题）。此处补强：仅当 !autoScrollActive（idle，无 interval
	// 兜底）时启用 200ms 收敛——thinking/流式中 interval 已持续贴底，重试会与用户极快上翻
	// 冲突（回归防护用例）。重试仅当从未贴底（定位失败）时进行；已贴底后用户上翻绝不拉回。
	// useLayoutEffect：定位在 paint 前完成——历史就绪挂载列表后首帧即已贴底，
	// 用户看不到「顶部首屏 → 跳底」过程（进入会话闪烁的最后一环）。
	useLayoutEffect(() => {
		// 面板正文命中带跳转目标时，首帧不贴底：贴底 + 200ms 收敛会把视口从命中行拽回底部
		const hasPendingJump =
			useSessionStore.getState().jumpTarget?.sessionId === sessionId;
		if (
			listRows.length > 0 &&
			didInitScrollRef.current !== listKey &&
			!hasPendingJump
		) {
			didInitScrollRef.current = listKey;
			// paint 前同步贴底：直接置 scrollTop（不等 virtuoso scrollToIndex 的异步
			// 调度——那是「首屏（顶部）→跳底」闪烁的最后一块）。估算高度下先贴到估算
			// 底部，测量收敛后仍在底部附近；随后 scrollToIndex 精确校正 + 200ms 收敛兜底。
			const el = scrollerElRef.current;
			if (el) el.scrollTop = el.scrollHeight;
			// 虚拟化未测量完成时 scrollToIndex 可能抛错（happy-dom/首帧时序）：吞掉，
			// 由下方 200ms 收敛 interval 兜底贴底。
			try {
				scrollToEnd();
			} catch {
				/* 首帧测量未就绪，交由收敛逻辑 */
			}
			if (!autoScrollActiveRef.current) {
				// Virtuoso 虚拟化首次大数据渲染时 scrollToIndex 定位不精确（估算行高），
				// idle 无 interval/强制贴底兜底 → 视口可能停在中部。此处 200ms 收敛：
				// 渲染逐步收敛后 scrollToIndex 精确到底（真实 atBottomStateChange(true) →
				// everAtBottomRef 置位），即停止——避免把进入会话后 3s 内用户的上翻拉回。
				// 3s 上限兜底（防意外永不贴底）。仅 idle 时启用。
				// stickBottom=false（用户已上翻）也退出：everAtBottomRef 只能识别「曾贴底后上翻」，
				// 识别不了「定位重试期间用户直接上翻」——回合结束重挂载后立即上翻的场景必须尊重用户。
				const startedAt = Date.now();
				const converge = setInterval(() => {
					const el = scrollerElRef.current;
					if (
						!el ||
						!stickBottomRef.current ||
						everAtBottomRef.current ||
						Date.now() - startedAt > 3000
					) {
						clearInterval(converge);
						return;
					}
					if (
						el.scrollHeight - el.clientHeight - el.scrollTop > 40 &&
						listRows.length > 0
					) {
						scrollToEnd();
					}
				}, 200);
				return () => clearInterval(converge);
			}
		}
	}, [listKey, listRows.length, scrollToEnd]);

	// 压缩状态消息（compaction_start 插入「正在压缩…」/ compaction_end 替换「已压缩…」）
	// 是 idle 状态下的内容增长——三条自动滚动路径（followOutput / 强制贴底 effect / 200ms interval）
	// 全部依赖 autoScrollActive（streaming/子代理/thinking），压缩时均为 false，故不会自动滚到底。
	// 用户停在底部时，压缩状态消息插入/替换应跟随滚到底（否则看不到「正在压缩/已压缩」提示）。
	// 仅当 stickBottom=true（用户意图看最新）时滚动，不打扰上翻阅读历史的用户。
	// 用「最后一条 compaction_status 消息的 content+timestamp」作标识：插入/替换都会变化。
	const lastCompactionKey = useMemo(() => {
		for (let i = displayRows.length - 1; i >= 0; i--) {
			const m = displayRows[i].main.message as any;
			if (m?.customType === "compaction_status") {
				return `${m.content}:${m.timestamp}`;
			}
		}
		return null;
		// pi-lens-ignore: no-explicit-any
	}, [displayRows]);
	useEffect(() => {
		if (lastCompactionKey && stickBottom) {
			scrollToEnd();
		}
	}, [lastCompactionKey, stickBottom, scrollToEnd]);

	// 流式期间的强制贴底滚动（恢复 virtuoso 改造前的「每帧贴底」语义）。
	// followOutput 在「用户消息已追加但 autoScrollActive 尚未置真」的窗口里返回 false 不滚，
	// 之后 isAtBottom 变 false 导致 followOutput 死锁永不跟随。此 effect 在 autoScrollActive
	// 置真（thinking/streaming 开始）或行数增长时强制定位到末行，把 isAtBottom 推回 true，
	// followOutput 随后接管 token 增长的平滑跟随。stickBottom=false（用户上翻阅读历史）时不抢滚动。
	useEffect(() => {
		if (stickBottom && autoScrollActive && listRows.length > 0) {
			scrollToEnd();
		}
	}, [listRows.length, autoScrollActive, stickBottom, scrollToEnd]);

	// 子代理 progress 增长不改变 listRows.length，上面依赖 listRows.length 的 effect 不触发。
	// 此 interval 在 autoScrollActive && stickBottom 期间每 200ms 强制定位到末行，
	// 确保 DelegateCard 内部内容增长（子代理输出/工具结果追加）时视口跟随。
	useEffect(() => {
		if (!autoScrollActive || !stickBottom) return;
		const interval = setInterval(() => {
			scrollToEnd();
		}, 200);
		return () => clearInterval(interval);
	}, [autoScrollActive, stickBottom, listRows.length, scrollToEnd]);

	// atBottomStateChange：区分「用户主动滚离底部」与「内容高度被动变化导致离底」。
	// 用户主动滚动（wheel/touch/键盘/滚动条，含触摸惯性——无输入事件但 scrollTop
	// 变化）→ 停止跟随；内容折叠/展开导致被动离底（如用户贴底时上方某行展开，最新
	// 内容被顶到视口下方）→ 保持贴底并自动滚回底部。
	// autoScrollActive 期间内容增长导致的暂时性 not-at-bottom 仍忽略（程序化贴底竞态）。
	// 用户滚动离底由 handleScrollerScroll 同步置 stickBottom=false + userScrolledAwayRef；
	// 但 Virtuoso 的 scroll 监听器先于本组件注册，同一用户手势里 atBottomStateChange(false)
	// 可能先于 handleScrollerScroll 触发（此时 stickBottomRef 仍是 true）——延迟一帧再
	// 决定是否拉回，让 scroll 事件先处理完用户滚动标记，避免误拉回惯性上翻的用户。
	const handleAtBottomChange = useCallback(
		(atBottom: boolean) => {
			if (atBottom) {
				// 假贴底抑制（粘性）：折叠长卡 clamp 伪造的贴底（见 handleScrollerScroll 内
				// 注释），不恢复贴底跟随，直到用户真实滚动输入或显式回底
				if (fakeAtBottomRef.current) return;
				everAtBottomRef.current = true;
				userScrolledAwayRef.current = false;
				setStickBottom(true);
			} else if (stickBottomRef.current) {
				if (atBottomTimerRef.current) clearTimeout(atBottomTimerRef.current);
				atBottomTimerRef.current = setTimeout(() => {
					atBottomTimerRef.current = undefined;
					if (userScrolledAwayRef.current) {
						// 用户刚上翻（含惯性滚动）→ 不拉回，停止跟随
						userScrolledAwayRef.current = false;
					} else if (stickBottomRef.current) {
						// 手动展开/收起（过程输出、凸起标签、摘要行）触发的离底不是用户意图变化：
						// 此刻用户正在读当前位置，回底会把他看的内容顶出视区（用户反馈的问题）。
						if (isViewportToggleInFlight()) return;
						// 内容高度变化（折叠/展开）被动离底：用户意图贴底 → 滚回底部
						scrollToEnd();
					}
				}, 0);
			}
		},
		[scrollToEnd],
	);

	// 卸载时清理延迟判断 timer（防卸载后 scrollToEnd 触发）
	useEffect(() => {
		return () => {
			if (atBottomTimerRef.current) clearTimeout(atBottomTimerRef.current);
		};
	}, []);

	// 用户主动上翻 → 无条件停止自动跟随。
	// 67760b5 的 atBottomStateChange 守卫在 autoScrollActive 期间忽略 not-at-bottom，
	// 但那无法区分「内容增长导致的暂时性离底」与「用户主动翻阅历史」——AI 回复中
	// 用户手动滚动会被无视，200ms interval 持续拉回底部。
	//
	// 完整方案：监听 Virtuoso 滚动容器的原生 scroll 事件，覆盖所有用户滚动路径
	// （wheel / touch / 滚动条拖动 / 键盘 PageUp/方向键）。用 scrollTop 方向区分
	// 「程序化贴底」与「用户上翻」：程序化 scrollToEnd 总是向下滚（scrollTop 增大），
	// 用户翻阅历史是向上滚（scrollTop 减小）。内容增长不产生 scroll 事件，
	// autoScrollActive 守卫仍挡住 atBottomStateChange 的程序化离底竞态，两路互补。
	const lastScrollTopRef = useRef(0);
	// 最近一次 scroll 时的 maxScrollTop（scrollHeight - clientHeight），用于区分
	// 「用户滚动上翻」与「内容折叠被动 clamp」：内容折叠时 maxScrollTop 同步减小，
	// 无 clamp 理由时 scrollTop 减小只能是用户滚动（含触摸惯性——惯性阶段无输入事件）。
	// -1 = 未测量：attachScroller 后首个 scroll 事件只记录基线（内容可能尚未就绪）。
	const lastMaxScrollTopRef = useRef(-1);
	// 最近一次 scroll 时的内容总高。maxScrollTop 减小可能来自两种变化：内容变短
	// （折叠，scrollHeight 减小）或视口变高（输入框展开，clientHeight 增大）。
	// 「折叠伪造贴底」判定只应对前者成立，用该 ref 区分（见 handleScrollerScroll）。
	const lastScrollHeightRef = useRef(-1);
	// 最近一次 scroll 事件是否判定为「用户上翻」（同步标记，供 handleAtBottomChange
	// 在 Virtuoso 先于本组件执行 scroll 监听时区分「用户滚动离底」与「内容被动离底」）。
	const userScrolledAwayRef = useRef(false);
	// 假贴底发生时刻（见 handleScrollerScroll 假贴底分支）：折叠长卡时内容高度骤减把
	// scrollTop clamp 到贴底位置，用户并非主动回底，同帧的 atBottomStateChange(true)
	// 不应恢复贴底跟随（否则后续流式内容增长会触发回拉把视口拽走）
	// 假贴底标记（见 handleScrollerScroll 假贴底分支）：折叠长卡时内容高度骤减把
	// scrollTop clamp 到贴底位置，用户并非主动回底，atBottomStateChange(true) 不应
	// 恢复贴底跟随（否则后续流式内容增长会触发回拉把视口拽走）。粘性置位：恢复视口
	// 后 st 往往仍处于物理贴底，一次性窗口过期后 atBottomStateChange(true) 会再次
	// 误置 stickBottom=true。清除时机=用户真实滚动输入（markUserScrollInput）或
	// 点击浮钮显式回底（handleScrollToBottom）。
	const fakeAtBottomRef = useRef(false);
	// handleAtBottomChange 延迟一帧判断用的 timer（卸载时清理）
	const atBottomTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	const scrollerElRef = useRef<HTMLElement | null>(null);
	const handleScrollerScroll = useCallback(() => {
		const el = scrollerElRef.current;
		if (!el) return;
		const st = el.scrollTop;
		const sh = el.scrollHeight;
		const maxScrollTop = sh - el.clientHeight;
		const prevMax = lastMaxScrollTopRef.current;
		const prevSh = lastScrollHeightRef.current;
		lastMaxScrollTopRef.current = maxScrollTop;
		lastScrollHeightRef.current = sh;
		if (prevMax < 0) {
			// 首帧只记录基线（attachScroller 时内容可能尚未就绪/测试 mock 初始 0）
			lastScrollTopRef.current = st;
			return;
		}
		// 被动 clamp 伪造贴底（优先于上翻判定——条件更具体）：内容高度骤减（折叠长卡）
		// 把 scrollTop 压到贴底位置，但 clamp 前用户并不在底部（在看中间内容）。同一次
		// scroll 事件里 Virtuoso 的 atBottomStateChange(true) 会误置 stickBottom=true，
		// 后续内容增长时触发贴底回拉把用户拽离正在查看的位置（视口飞走，甚至 Virtuoso
		// 在内部高度未收敛时 scrollToIndex 把视口打到列表头）。此处识别并纠正。
		// 注意不能用 isUserScrollInput 区分：点击折叠按钮的 pointerdown 也会刷新输入
		// 标记，350ms 窗口内的 clamp 会被误判成用户滚动。
		if (
			st < lastScrollTopRef.current &&
			maxScrollTop < prevMax &&
			// 幅度阈值：真实折叠是几十~几百 px 的骤减；几 px 的高度微调（贴底后测量收
			// 敛/流式占位切换）也会满足下面的「clamp 前不在底部 + clamp 后贴底」形态，
			// 不加阈值会被误判成折叠，fakeAtBottom 粘性标记会让贴底跟随再也不恢复。
			prevMax - maxScrollTop >= NO_INPUT_SCROLL_MIN_DELTA &&
			lastScrollTopRef.current - st >= NO_INPUT_SCROLL_MIN_DELTA &&
			// 必须是真的内容变短（折叠），不是输入框变高把 maxScrollTop 压小
			prevSh - sh >= NO_INPUT_SCROLL_MIN_DELTA &&
			// 发送后 1.5s 内：内容短暂变短是流式占位切换，用户意图仍是跟随最新
			Date.now() - lastSendAtRef.current > SEND_INTENT_WINDOW_MS &&
			lastScrollTopRef.current < prevMax - 40 &&
			maxScrollTop - st < 40
		) {
			setStickBottom(false);
			userScrolledAwayRef.current = true;
			fakeAtBottomRef.current = true;
		}
		// 用户主动上翻：scrollTop 减小，且（有滚动输入标记 或 maxScrollTop 未减小）。
		// maxScrollTop 未减小 = 内容高度没变（无 clamp 理由），scrollTop 减小只能是
		// 用户滚动（wheel/触摸惯性/键盘/滚动条）——触摸惯性阶段无输入事件，靠此识别。
		// 内容折叠导致被动 clamp：scrollTop 减小且 maxScrollTop 同步减小 → 不是上翻。
		// 向下/贴底（scrollTop 增大或不变）= 程序化贴底或用户在底部 → 保持跟随。
		// 最小位移阈值：无输入标记时，几 px 的 scrollTop 回退是虚拟列表测量收敛的微调
		// （实测进入会话贴底后还有 2px 回正，maxScrollTop 不变），不是用户上翻；有输入
		// 标记时只要回退就按用户意图处理（缓慢拖滚动条 1px 也算）。
		// 「回落后仍贴底」不算上翻：用户上翻必然离底，而贴底跟随中收起卡片时内容收缩、
		// 浏览器把 scrollTop clamp 到新底部（st === max）也是一次回落——它与 pointerdown
		// 同帧发生，有输入标记时会被误判成用户上翻而关掉跟随（展开后「卡在一半」的收起路径）。
		else if (
			st <
				lastScrollTopRef.current -
					(isUserScrollInput() ? 1 : NO_INPUT_SCROLL_MIN_DELTA) &&
			(isUserScrollInput() || maxScrollTop >= prevMax) &&
			maxScrollTop - st > 1
		) {
			setStickBottom(false);
			userScrolledAwayRef.current = true;
		}
		lastScrollTopRef.current = st;
	}, [isUserScrollInput]);
	// Virtuoso scrollerRef：拿到内部滚动容器，挂原生 scroll 监听（滚动条/键盘等
	// 非 wheel/touch 输入路径只产生原生 scroll 事件）。组件卸载时 ref 回调传 null，
	// 由 React 合成事件系统之外的原生 listener 手动移除。类型允许 Window
	//（Virtuoso 在 window 滚动场景下用 Window 作为 scroller），实际仅处理 HTMLElement。
	// 额外挂用户滚动输入监听（wheel/touchstart/keydown/pointerdown+move）：标记
	// 「用户主动滚动」，与内容高度被动变化（折叠/展开/流式定稿）区分。
	const attachScroller = useCallback(
		(el: HTMLElement | Window | null) => {
			if (scrollerElRef.current && scrollerElRef.current !== el) {
				const prev = scrollerElRef.current;
				prev.removeEventListener("scroll", handleScrollerScroll);
				prev.removeEventListener("wheel", markUserScrollInput);
				prev.removeEventListener("touchstart", markUserScrollInput);
				prev.removeEventListener("keydown", handleKeyDown);
				prev.removeEventListener("pointerdown", handlePointerDown);
				prev.removeEventListener("pointermove", handlePointerMove);
				prev.removeEventListener("pointerup", handlePointerUp);
			}
			if (el instanceof HTMLElement) {
				scrollerElRef.current = el;
				// 贴底跟随中（用户停在底部 + 流式/思考进行中）手动展开/收起过程卡：视口归跟随
				// 逻辑独占，toggleViewport 不做锚点回位/露出补偿（两套逻辑抢视口会把程序化回落
				// 判成用户上翻而关掉跟随，见 toggleViewport 的 followGuards 注释）。
				// guard 读 ref，始终取最新值。
				registerViewportFollowGuard(
					el,
					() => stickBottomRef.current && autoScrollActiveRef.current,
				);
				// 与 Virtuoso 自身一致标 passive：该 listener 不 preventDefault，且避免未来误加
				el.addEventListener("scroll", handleScrollerScroll, { passive: true });
				el.addEventListener("wheel", markUserScrollInput, { passive: true });
				el.addEventListener("touchstart", markUserScrollInput, {
					passive: true,
				});
				el.addEventListener("keydown", handleKeyDown, { passive: true });
				el.addEventListener("pointerdown", handlePointerDown, {
					passive: true,
				});
				el.addEventListener("pointermove", handlePointerMove, {
					passive: true,
				});
				el.addEventListener("pointerup", handlePointerUp, { passive: true });
				lastScrollTopRef.current = el.scrollTop;
				lastMaxScrollTopRef.current = -1; // 首个 scroll 事件只记录基线
				lastScrollHeightRef.current = -1;
			} else {
				// window 滚动模式下 Virtuoso 传 null（当前布局 absolute inset-0 不会触发），
				// 上翻检测在该模式静默不生效；若未来改页面级滚动需同步处理。
				scrollerElRef.current = null;
			}
		},
		[
			handleScrollerScroll,
			markUserScrollInput,
			handleKeyDown,
			handlePointerDown,
			handlePointerMove,
			handlePointerUp,
		],
	);

	// 进行中的轮判定：status==="thinking"（agent_start 已到、agent_end 未到）且无独立 streaming
	// 占位时，渲染列表最后一行是已定稿 assistant 行 → 它属于进行中的轮。即使已定稿也不折叠——
	// 一轮 agent 调用中第一个块（thinking+工具）定稿后整轮还在跑（长工具执行/后续 text 流式），
	// 折叠会藏住实时过程；必须等 agent_end（status 回 idle）整轮结束才折叠。
	// 独立 streaming 占位存在时（StreamingRow），进行中内容在占位行里，最后一行是上一个已完成轮，
	// 不标记（历史轮全部可折叠）；合并进末行的流式块由 isStreaming=true 自身阻断折叠。
	const lastDisplayRow = displayRows[displayRows.length - 1];
	// 进行中的轮：status==="thinking"（agent_start 已到、agent_end 未到）且末行是 assistant。
	// 不含 !streaming：streaming 有值但未合并进末行时（agentName 不同 / 末行非 assistant），
	// isStreaming 和 isActiveTurnRow 会同时为 false，导致折叠+按钮提前出现。
	// 去掉 !streaming 后，只要还在 thinking 就阻止折叠和按钮，不管 streaming 状态。
	const isActiveTurnRow =
		status === "thinking" &&
		!!lastDisplayRow &&
		(lastDisplayRow.main.message as any).role === "assistant";

	// 整轮折叠（status thinking→idle/blocked，isActiveTurnRow 随之变 false）：agent_end 到达，
	// 进行中的轮的过程卡片（thinking/toolCalls/delegate/fleet）折叠成 TurnSummary，末行可能
	// 从上万 px 瞬间缩到几百 px。
	//
	// 为什么必须在 useLayoutEffect 里同步处理（2026-12-15 排查，Virtuoso 调试日志取证）：
	// react-virtuoso 内部的「Upward scrolling compensation」会把这次缩短当成「视口上方的内容
	// 变短」，在随后的行高缓存更新（ResizeObserver → 下一帧）里执行
	// scrollBy(-(缩短量 - clamp量))——条件只有「上次滚动方向 up 且不在程序滚动中」，不看是否
	// 贴底。实测：用户停在长回合中部 → 被甩到回合上方 6000px 的历史区；贴底时取决于缓存
	// 更新是否恰好落在程序滚动的 scrollingInProgress 窗口内（竞态，窗口外直接甩到列表顶）。
	// 这笔内部 scrollBy 还会被 handleScrollerScroll 当成用户上翻 → 浮钮出现在贴底位置、跟随关闭。
	//
	// - 用户贴底（stickBottom）：换 key 重挂载列表（与点浮钮/发送同语义）。行高缓存从零
	//   重建，补偿量恒为 0；重挂载后由进入会话定位的 useLayoutEffect 同步贴底。
	// - 用户已上翻阅读：锚定首个可见行（index + 行内偏移）做一次 scrollToIndex。既保住阅读
	//   位置，又让 Virtuoso 的 scrollingInProgress 覆盖随后的行高缓存更新，压掉那笔误补偿。
	//   不重挂载：避免把用户正在回看的展开态旧轮归位。
	// useLayoutEffect：在 DOM 提交后、浏览器布局/ResizeObserver 之前发出，scrollingInProgress
	// 一定先于缓存更新置位；用户也看不到折叠与定位之间的中间态。
	const prevStatusRef = useRef(status);
	useLayoutEffect(() => {
		const was = prevStatusRef.current;
		prevStatusRef.current = status;
		if (was !== "thinking" || status === "thinking") return;
		if (stickBottomRef.current) {
			setListEpoch((e) => e + 1);
			return;
		}
		const el = scrollerElRef.current;
		// 进行中的轮（末行）不在渲染范围内（用户在历史深处）→ 它的行高缓存根本不会更新，
		// 没有误补偿可压，也不必定位；只在末行仍挂载时锚定。
		const turnRowMounted = !!el?.querySelector(
			`[data-item-index="${listRows.length - 1}"]`,
		);
		const anchor = el && turnRowMounted ? firstVisibleAnchor(el) : null;
		if (anchor) {
			virtuosoRef.current?.scrollToIndex({
				index: anchor.index,
				align: "start",
				offset: anchor.offset,
				behavior: "auto",
			});
		}
	}, [status, listRows.length]);

	// 复制语义保留：选区含 chip 时把剪贴板改写为 token 原文（粘贴回输入框可还原 chip）。
	// 纯文本选区放行（浏览器默认复制，保留 markdown 渲染形态）。与输入框 ComposerTextarea.handleCopy 同机制。
	const handleCopyWithTokens = (e: ClipboardEvent) => {
		const sel = window.getSelection();
		if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
		const range = sel.getRangeAt(0);
		if (!rangeHasToken(range)) return;
		const tokenText = selectionToTokenText(range);
		if (!tokenText) return;
		e.preventDefault();
		e.clipboardData.setData("text/plain", tokenText);
		e.clipboardData.setData("text/html", tokenText);
	};

	return (
		<div
			className="relative flex-1 min-h-0 overflow-hidden"
			onCopy={handleCopyWithTokens}
		>
			<TaskDoneFrog />
			{/* splash 模式（终版）：数据就绪即挂载列表（骨架有不透明背景盖在其上继续
			    显示），骨架撤除等 listRendered（rangeChanged 首次回调=列表首帧渲染完成）
			    —— 撤骨架瞬间露出的是已贴底渲染完成的列表，无空帧、无重叠。
			    挂载条件只看 showHistoryLoading（skeletonShown 由撤除逻辑独立控制）。 */}
			{!showHistoryLoading && (
			<Virtuoso
				key={listKey}
				ref={virtuosoRef}
				scrollerRef={attachScroller}
				data-testid="message-list"
				className="absolute inset-0 pt-4 pb-4 overflow-x-hidden"
				// 会话切换首屏契约：Virtuoso 在历史就绪后才挂载（loading 期间不渲染列表），
				// 挂载即带全量 data → 配合下方的 useLayoutEffect 同步贴底，消除两段式闪烁。
				data={listRows}
				// 预置行高：未测量行按默认高度估算，不再继承离群长行的高度
				// （滚动条虚高 → 上滚连锁塌缩 → 跳顶/被拽回底部）。
				// 官方 API：跳过「首项探针估算」，所有未测量行用该值。
				// 行高估算：未测量行按内容估算值进初始 sizeTree（而非统一默认高度），
				// 上滚时总高度变化幅度更小 → 右侧滚动条滑块尺寸稳定（不抖动）。
				// 已测量行仍以真实测量值为准。
				heightEstimates={heightEstimates}
				rangeChanged={() => setListRendered(true)}
				computeItemKey={(_i, vr) => vr.key}
				increaseViewportBy={400}
				atBottomThreshold={20}
				atBottomStateChange={handleAtBottomChange}
				// 流式/子代理运行中（autoScrollActive）才把 followOutput 交给 Virtuoso；回合结束后传字面
				// false：Virtuoso 内置的「内容增长即回底」自动滚动只看 followOutput !== false，不受
				// stickBottom 控制，idle 期会绕过我们的贴底意图（折叠后浮钮出现在贴底位置的来源之一）。
				// idle 期的跟随由 handleAtBottomChange / lastCompactionKey 等自带 stickBottom 门控的路径负责。
				followOutput={
					autoScrollActive ? (isAtBottom) => (isAtBottom ? "auto" : false) : false
				}
				itemContent={(i, vr) => {
					if (vr.kind === "streaming") {
						return (
							<div className="px-4 pb-4">
								<StreamingRow streaming={vr.streaming} sessionId={sessionId} />
							</div>
						);
					}
					const row = vr.row;
					// 合并后的末行正处于流式中，不挂「重新发送」（流式中本就不显示）
					const isMergedStreamingRow =
						mergeStreamingIntoLast && i === displayRows.length - 1;
					const showResend = !isMergedStreamingRow && i === resendUserIdx;
					const entryId = (
						row.main.message as { entryId?: string } | undefined
					)?.entryId;
					const flashed = Boolean(
						flashEntryId &&
							(row.entryIds?.includes(flashEntryId) ||
								flashEntryId === entryId),
					);
					return (
						<div
							className={`px-4 pb-4${flashed ? " jump-flash" : ""}`}
							data-entry-id={entryId}
						>
							<MessageRow
								row={row}
								sessionId={sessionId}
								showResend={showResend}
								onResend={
									showResend
										? (text: string, attachments?: AttachmentRef[]) =>
												// 锚点行可见（按钮挂在它上面）→ 用渲染行文本（与旧行为一致）；
												// 锚点行被隐藏（按钮挂在卡片行）→ 渲染行是卡片/其他行，
												// 重发文本必须取被隐藏摘要行原文（resendAnchorText）
												handleResend(
													row.srcIndex === resendSrcIndex
														? text
														: resendAnchorText,
													resendSrcIndex,
													attachments,
												)
										: undefined
								}
								isStreaming={isMergedStreamingRow}
								isActiveTurnRow={isActiveTurnRow && i === displayRows.length - 1}
								isLastMessage={i === lastContentIdx}
							/>
						</div>
					);
				}}
			/>
			)}
			{showSessionInitializing && (
				<div
					className="absolute inset-0 flex items-center justify-center pointer-events-none"
					data-testid={`session-initializing-${sessionId}`}
				>
					<SessionSkeleton label={t("message.initializing")} />
				</div>
			)}
			{promptError && messages.length === 0 && !streaming && (
				<div
					className="absolute inset-0 flex items-center justify-center pointer-events-none"
					data-testid={`prompt-error-${sessionId}`}
				>
					<div className="inline-flex items-start gap-2 text-danger text-[calc(13px*var(--font-scale))] max-w-[80%]">
						<span className="mt-0.5 shrink-0">⚠️</span>
						<span>{t("message.promptFailed", { error: promptError })}</span>
					</div>
				</div>
			)}
			{skeletonShown && (
				<div
					className="absolute inset-0 flex items-center justify-center bg-canvas"
					data-testid={`history-loading-${sessionId}`}
				>
					<SessionSkeleton label={t("message.loadSession")} />
				</div>
			)}
			{/* 平时（非回复或用户翻阅历史）不在底部时，显示浮动「滚动到底部」按钮 */}
			{!stickBottom && (
				<button
					type="button"
					onClick={handleScrollToBottom}
					data-testid={`scroll-bottom-${sessionId}`}
					aria-label={t("message.scrollToBottom")}
					title={t("message.scrollToBottom")}
					className="absolute bottom-[37px] right-3 z-10 w-9 h-9 rounded-full bg-surface border border-hairline shadow-md flex items-center justify-center text-secondary hover:text-primary transition-colors"
				>
					↓
				</button>
			)}
		</div>
	);
}

function preprocess(messages: SessionMessage[]): RenderedRow[] {
	const rows: RenderedRow[] = [];
	let lastAssistantIdx = -1;
	for (let i = 0; i < messages.length; i++) {
		const sm = messages[i];
		const m = sm.message as any;
		if (m.role === "toolResult") {
			if (lastAssistantIdx >= 0)
				rows[lastAssistantIdx].toolResults.set(
					m.toolCallId,
					m as ToolResultMessage,
				);
		} else {
			// subagent-notification 渲染层已过滤（return null），数据层也跳过：
			// 避免占独立行打断同 turn assistant 连续性 → collapseSameTurnAssistants 无法合并 → duplicate key
			if (m.role === "custom" && m.customType === "subagent-notification")
				continue;
			rows.push({
				main: sm,
				toolResults: new Map(),
				srcIndex: i,
				blockTimestamps: blockTimestampsOf(m),
				entryIds:
					typeof (m as { entryId?: unknown })?.entryId === "string"
						? [(m as { entryId: string }).entryId]
						: [],
			});
			lastAssistantIdx = m.role === "assistant" ? rows.length - 1 : -1;
		}
	}
	return collapseSameTurnAssistants(rows);
}

/**
 * 隐藏自动生成的「已委派：…」用户行：该行文本与紧随其后的 host 委派卡片内容重复，
 * 仅在精确等于 buildHostDelegationUserText(next.details.delegations) 时隐藏——
 * 精确相等是硬条件，用户手打的文字（含手动改过的摘要）永不匹配，照常显示。
 *
 * 返回可见行序列与各可见行在原序列中的下标（visibleOf）：「重新发送」的重试锚点
 * 必须在隐藏前的序列里搜（被隐藏的摘要行仍是委派失败轮的锚点），按钮的渲染位置
 * 则要映射回隐藏后序列（锚点行被隐藏时落到其后第一条可见行，即委派卡片附近）。
 */
function hideAutoDelegationUserRows(rows: RenderedRow[]): {
	visible: RenderedRow[];
	visibleOf: number[];
} {
	const visible: RenderedRow[] = [];
	const visibleOf: number[] = [];
	for (let i = 0; i < rows.length; i++) {
		const m = rows[i].main.message as any;
		const next = rows[i + 1]?.main.message as any;
		if (
			m.role === "user" &&
			next?.role === "custom" &&
			next?.customType === HOST_DELEGATION_CUSTOM_TYPE &&
			Array.isArray(next?.details?.delegations) &&
			(typeof m.content === "string" ? m.content : m.content?.[0]?.text) ===
				buildHostDelegationUserText(next.details.delegations)
		) {
			continue;
		}
		visible.push(rows[i]);
		visibleOf.push(i);
	}
	return { visible, visibleOf };
}

/** 每个内容块对应的消息 timestamp（非 assistant 消息或缺失 timestamp 时为 undefined 占位） */
function blockTimestampsOf(message: any): number[] | undefined {
	const content = message?.content;
	if (!Array.isArray(content)) return undefined;
	const ts =
		typeof message?.timestamp === "number" && message.timestamp > 0
			? message.timestamp
			: undefined;
	if (ts === undefined) return undefined;
	return content.map(() => ts);
}

/** 拼接两条消息的块级时间戳；任一侧缺失则整行降级为 undefined（不猜）。 */
function concatBlockTimestamps(
	prev: number[] | undefined,
	prevLen: number,
	next: number[] | undefined,
	nextLen: number,
): number[] | undefined {
	if (!prev || !next) return undefined;
	return [...prev, ...next].slice(0, prevLen + nextLen);
}

/** 工具调用段内每张卡各自的发起时间：toolCalls 段的 calls 与 content 块一一对应（连续块），
 *  故第 i 个调用取 firstBlockIdx + i 的时间戳。合并行里可能跨多条 assistant 消息，
 *  逐卡取才不会把前面消息的等待时间算进后面的调用。 */
function startTimesOf(
	seg: Extract<Segment, { kind: "toolCalls" }>,
	row: RenderedRow,
): Map<string, number> | undefined {
	const stamps = row.blockTimestamps;
	if (!stamps) return undefined;
	const map = new Map<string, number>();
	for (let i = 0; i < seg.calls.length; i++) {
		const ts = stamps[seg.firstBlockIdx + i];
		if (typeof ts === "number") map.set(seg.calls[i].id, ts);
	}
	return map.size > 0 ? map : undefined;
}

/**
 * 同一 agent 回合内连续的 assistant 行合并成一行（一个头像）。
 * 一个 agent 回合可能被 SDK/历史拆成多条 assistant 消息（工具调用：text+toolCall → toolResult → text），
 * 只要中间没有用户消息（没有换回合），就属于同一回合，应聚合成一条：拼接 content、合并 toolResults。
 * 用户消息天然作为回合边界（role !== assistant 即隔断），不同 agent 也不合并。
 */
function collapseSameTurnAssistants(rows: RenderedRow[]): RenderedRow[] {
	const out: RenderedRow[] = [];
	for (const row of rows) {
		const prev = out[out.length - 1];
		const prevMsg = prev?.main.message as any;
		const curMsg = row.main.message as any;
		const sameTurn =
			!!prev &&
			prevMsg.role === "assistant" &&
			curMsg.role === "assistant" &&
			prev.main.agentName === row.main.agentName;
		if (sameTurn) {
			const mergedMsg: any = {
				...prevMsg,
				content: [...(prevMsg.content ?? []), ...(curMsg.content ?? [])],
			};
			// 整轮耗时挂在轮末 assistant 上（后端注入/agent_end 写回），
			// 合并行主消息取第一条 assistant，必须补拷，否则时长丢失（显示「本轮过程」）。
			if (curMsg.turnElapsedMs != null)
				mergedMsg.turnElapsedMs = curMsg.turnElapsedMs;
			prev.main = {
				agentName: prev.main.agentName,
				message: mergedMsg,
			};
			// 块级时间戳同步拼接：合并后仍能反查每块来自哪条消息（shell 耗时依赖）
			prev.blockTimestamps = concatBlockTimestamps(
				prev.blockTimestamps,
				prevMsg.content?.length ?? 0,
				row.blockTimestamps,
				curMsg.content?.length ?? 0,
			);
			for (const [k, v] of row.toolResults) prev.toolResults.set(k, v);
			// 折叠行要记住组内所有条目的 id：正文命中后续 assistant 时仍能定位到本行
			prev.entryIds = [...(prev.entryIds ?? []), ...(row.entryIds ?? [])];
		} else {
			out.push({
				main: row.main,
				toolResults: new Map(row.toolResults),
				srcIndex: row.srcIndex,
				blockTimestamps: row.blockTimestamps,
				entryIds: row.entryIds,
			});
		}
	}
	return out;
}

/**
 * 判断一条消息是否为 custom 系统提示行（extension_notify 通知 / agent_switch / compaction_status 等）。
 * custom 行仅作为系统间距提示渲染居中行，不承载实际消息内容；文件修改清单不应挂在它下面。
 */
function isSystemMessage(m: any): boolean {
	return (
		m?.type === "custom" || m?.type === "custom_message" || m?.role === "custom"
	);
}

/**
 * 找到 displayRows 中最后一条"内容消息"（非 custom 系统提示行）的索引。
 * 没有内容消息时返回 -1。
 * 用途：文件修改清单应挂在最后一条真正的消息内容下，而非最后一条系统提示行——
 * 否则末尾插入 notify 通知（如插件反馈）会抢占 displayRows 末位，把文件修改清单顶掉。
 */
export function lastContentRowIndex(rows: RenderedRow[]): number {
	for (let i = rows.length - 1; i >= 0; i--) {
		if (!isSystemMessage(rows[i].main.message as any)) return i;
	}
	return -1;
}

/**
 * 把技能引用统一改写为 $[name] chip token（渲染为带闪电 SVG 图标的技能 chip）。两种输入形态：
 *
 * 1. <skill name="...">完整内容</skill> XML 块：SDK 的 _expandSkillCommand 把
 *    /skill:name 展开成完整 SKILL.md 内容注入消息，前端只展示技能名。
 * 2. /skill:name 纯文本：输入框里技能是 $[name] chip，发送时 expandTokens 展开为
 *    /skill:name （给 SDK 识别）。当 SDK 未把它再展开成 <skill> XML 时，消息以
 *    纯文本命令形式存储——这条分支兜底把它也渲染为技能 chip，与输入框视觉一致。
 *    约束：只有 knownSkills（已启用技能列表里真实存在的技能名）才渲染，避免任意 /skill:xxx
 *    文本被误判为技能。
 *
 * 两种分支都会吃掉紧跟其后的换行/空格（SDK 注入的 \n\n 或 expandTokens 追加的空格
 * 在 textToHtml 中会变成 <br>/多空格，把技能名和后续文本拆开）。只保留一个空格分隔。
 *
 * @param knownSkills 已知技能名集合（来自 useSkillsStore.skills，即已启用技能）。仅用于过滤
 *   /skill:xxx 纯文本分支；<skill> XML 块分支不做过滤（SDK 已展开即视为有效）。
 */
function formatSkillBlocks(
	content: string,
	knownSkills?: ReadonlySet<string>,
): string {
	// 统一改写为 $[name] chip token：textToHtml 渲染为带闪电图标的技能 chip，
	// 且「重新发送」时 expandTokens 能还原为 /skill:name（技能语义不丢）
	return content
		.replace(
			/<skill name="([^"]+)"[^>]*>[\s\S]*?<\/skill>\s*/g,
			(_m, name) => `$[${name}] `,
		)
		.replace(/\/skill:([^\s/]+)\s*/g, (_m, name) =>
			knownSkills?.has(name) ? `$[${name}] ` : _m,
		);
}

/**
 * 构造「重新发送」的 agent:prompt 负载。
 * 用当前选择的模型重发；缺会话/模型/文本时返回 null（调用方不发）。
 * 纯函数，便于单测（不触网）。
 */
/** 图片扩展名：附件尾段只留路径，重发时按扩展名决定是否作为多模态图片内联。
 *  猜错也无害：内核读图失败会降级为 path 引用文本（见 kernel buildPromptContent）。 */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic)$/i;

/** 取一条消息随带的附件引用（「重新发送」用），两个来源：
 *  1. 消息上本地保留的 attachments——发送时记录，覆盖「请求未达 pi」的失败
 *    （此类失败没有 pi 回声，正文里也不存在附件尾段）
 *  2. 正文尾段 Attachments:\n[path:...]——pi 落盘的历史消息（本地引用已不在）
 *  尾段只有路径：name 取 basename、size 记 0（内核重发只按 path 处理）、kind 按扩展名判定。 */
function resolveMessageAttachments(
	sm: SessionMessage,
): AttachmentRef[] | undefined {
	const local = sm.attachments;
	if (local && local.length > 0) return local;
	const m = sm.message as any;
	const text =
		typeof m.content === "string" ? m.content : (m.content?.[0]?.text ?? "");
	const paths = parseAttachmentTailPaths(text);
	if (paths.length === 0) return undefined;
	return paths.map((p) => {
		const name = p.split(/[\\/]/).pop() || p;
		return IMAGE_EXT_RE.test(p)
			? ({ kind: "image", name, path: p, size: 0 } as AttachmentRef)
			: ({ kind: "file", name, path: p, size: 0 } as AttachmentRef);
	});
}

export function buildResendPrompt(args: {
	session: { projectId: string; primaryAgent: AgentName } | undefined;
	sessionId: string;
	text: string;
	model: string | null | undefined;
	thinking: ThinkingLevel;
	// 必填（非可选）：web 端重发请求体始终显式携带委派两栏（null=重置跟随，
	// 省略=kernel 不变更句柄，会把用户改回「跟随」的操作静默吞掉）
	delegateModel: string | null;
	delegateThinking: ThinkingLevel | null;
	attachments?: AttachmentRef[];
	/** @ 委派批次（重发携带委派时）：取自紧随用户消息的 wa-pi-delegation custom 行。
	 *  缺省/undefined = 纯文本重发（custom 行缺失或缺 details，如压缩/损坏）。 */
	delegationId?: string;
	delegations?: DelegationSpec[];
}): PromptEvent | null {
	if (!args.session || !args.model || !args.text.trim()) return null;
	return {
		type: "agent:prompt",
		projectId: args.session.projectId,
		sessionId: args.sessionId,
		agentName: args.session.primaryAgent,
		text: args.text,
		model: args.model,
		thinking: args.thinking,
		delegateModel: args.delegateModel,
		delegateThinking: args.delegateThinking,
		attachments:
			args.attachments && args.attachments.length > 0
				? args.attachments
				: undefined,
		delegationId: args.delegationId,
		delegations: args.delegations,
	};
}

function formatTime(timestamp: number, yesterdayLabel: string): string {
	const now = new Date();
	const d = new Date(timestamp);

	const isSameDay = (a: Date, b: Date) =>
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate();

	const isYesterday = (a: Date, b: Date) => {
		const yesterday = new Date(b);
		yesterday.setDate(yesterday.getDate() - 1);
		return isSameDay(a, yesterday);
	};

	const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

	if (isSameDay(d, now)) return time;
	if (isYesterday(d, now)) return `${yesterdayLabel} ${time}`;
	return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${time}`;
}

/** 流式行：首字到达前（content 为空）渲染 loading 气泡；有内容后交给 MessageRow。 */
/** 切换会话 / 新会话初始化的加载骨架：模拟对话节奏的占位条 + 状态文案（无 spinner） */
function SessionSkeleton({ label }: { label: string }) {
	const bars = [
		{ w: "85%", align: "self-start" },
		{ w: "60%", align: "self-start" },
		{ w: "45%", align: "self-end" },
		{ w: "75%", align: "self-start" },
	];
	return (
		<div
			className="flex flex-col items-center gap-4"
			style={{ animation: "skeleton-in 0.28s ease-out both" }}
		>
			<div className="flex w-72 max-w-[80%] flex-col gap-2.5">
				{bars.map((b, i) => (
					<span
						key={i}
						className={`h-3 rounded-full bg-hairline animate-pulse ${b.align}`}
						style={{ width: b.w, animationDelay: `${i * 0.12}s` }}
					/>
				))}
			</div>
			<div className="text-[calc(13px*var(--font-scale))] text-tertiary">{label}</div>
		</div>
	);
}

function StreamingRow({
	streaming,
	sessionId,
}: {
	streaming: SessionMessage;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const m = streaming.message as any;
	const hasContent =
		Array.isArray(m.content) &&
		m.content.some(
			(b: any) =>
				(b?.type === "text" &&
					typeof b.text === "string" &&
					b.text.trim().length > 0) ||
				b?.type === "thinking" ||
				b?.type === "toolCall",
		);
	if (hasContent)
		return (
			<MessageRow
				row={{ main: streaming, toolResults: new Map(), srcIndex: -1 }}
				sessionId={sessionId}
				isStreaming
			/>
		);
	return (
		<div className="flex gap-2.5" data-testid={`loading-${sessionId}`}>
			<div className="max-w-[90%]">
				<div className="text-[calc(11px*var(--font-scale))] text-tertiary mb-0.5 font-semibold">
					{streaming.agentName ?? t("message.defaultAgent")} ·{" "}
					{formatTime(m.timestamp, t("common.yesterday"))}
				</div>
				<div
					className="inline-flex items-center gap-2 px-3.5 py-2.5 bg-surface border border-hairline"
					style={{ borderRadius: "4px 14px 14px 14px" }}
				>
					<span
						className="inline-block w-3 h-3 rounded-full"
						style={{
							border: "2px solid var(--accent-soft)",
							borderTopColor: "var(--accent)",
							animation: "spin 0.8s linear infinite",
						}}
					/>
					<span className="text-[calc(12.5px*var(--font-scale))] text-tertiary">
						{t("message.thinking")}
					</span>
				</div>
			</div>
		</div>
	);
}

// React.memo：流式期间只有 props 变化的行（合并的末行 / StreamingRow）重渲染，
// 历史行引用稳定（preprocess 已 useMemo），整行跳过——避免每帧全量重解析 Markdown/Prism。
export const MessageRow = memo(function MessageRow({
	row,
	sessionId,
	showResend,
	onResend,
	isStreaming,
	isActiveTurnRow,
	isLastMessage,
}: {
	row: RenderedRow;
	sessionId: string;
	showResend?: boolean;
	onResend?: (text: string, attachments?: AttachmentRef[]) => void;
	isStreaming?: boolean;
	isActiveTurnRow?: boolean;
	isLastMessage?: boolean;
}) {
	const m = row.main.message as any;
	const fileChanges =
		useSessionStore((s) => s.fileChangesBySession[sessionId]) ??
		EMPTY_FILE_CHANGES;
	// hook 须在顶层、任何 early return 之前
	const { t } = useTranslation();
	// 回复显示模式：concise 只显示本轮最后一条（默认）；full 把正式输出合并成一张卡片
	const replyDisplayMode = useUiPrefsStore((s) => s.replyDisplayMode);
	// 「过程输出」入口与「本轮过程」的展开态都是行内临时状态（同 TurnSummary），不持久化
	const [outputsOpen, setOutputsOpen] = useState(false);
	const [procOpen, setProcOpen] = useState(false);
	// 过程输出是第三个可展开控件：与 TurnSummary/ProcessCard 一致，切换时用锚点保持视口位置
	const outputsTabRef = useRef<HTMLButtonElement | null>(null);
	// 最终回复气泡的 DOM 引用：展开/收起过程输出时以它自身为视口锚点
	// （凸起标签在气泡上方 17px，且展开时箭头翻转，不适合当锚点）。
	const finalBubbleRef = useRef<HTMLDivElement | null>(null);
	const toggleOutputs = () => {
		// 锚点优先用最终回复气泡本身：用户正在读的是它，凸起标签在其上方 17px 且会翻转箭头
		const el = finalBubbleRef.current ?? outputsTabRef.current;
		const apply = () => setOutputsOpen((v) => !v);
		if (el) togglePreservingViewport(el, apply);
		else apply();
	};
	// 技能名集合：用于过滤 /skill:xxx 纯文本渲染——只有已启用技能列表里真实存在的技能名
	// 才渲染为 chip，避免任意 /skill:xxx 文本被误判。selector 返回稳定数组引用，再 useMemo 成 Set，
	// 避免 selector 每次返回新 Set 触发无限重渲染。
	const enabledSkills = useSkillsStore((s) => s.skills);
	const knownSkills = useMemo(
		() => new Set(enabledSkills.map((k) => k.name)),
		[enabledSkills],
	);
	// 已知命令白名单（插件/prompt/builtin + kernel 拦截命令）：聊天窗回显 /cmd 展开形态还原为命令 chip
	const allCommands = useCommandsStore((s) => s.allCommands);
	const knownCommands = useMemo(
		() =>
			new Set<string>([
				...allCommands.map((c) => c.name),
				...KERNEL_INTERCEPTED_COMMANDS,
			]),
		[allCommands],
	);

	// custom 消息（如 agent_switch 分隔行 / pi-subagents 完成通知）：
	// pi 0.86+ 系统提示条目兜底：kernel 已过滤，若仍到达则不渲染（避免落进 assistant 分支出空行）。
	// 注意：须置于全部 hooks 之后（early return 不得跳过 hook）
	if ((m as any).role === "system") return null;

	// 兼容两种字段——前端构造用 type:"custom"，Pi SDK 内存消息用 role:"custom"。
	if (
		m.type === "custom" ||
		m.type === "custom_message" ||
		m.role === "custom"
	) {
		// subagent-notification 是 pi-subagents 在子智能体完成后发的提醒通知，
		// 内容是 task-notification XML，与 delegate toolResult 信息重复（DelegateCard 已展示），过滤。
		if (m.customType === "subagent-notification") return null;
		// host 委派结果消息（kernel 落盘的权威行 / 任务 13 的乐观行）：适配为并行委派卡片，
		// 在 rows 顺序中原位渲染（用户气泡之后、后续 assistant 之前），不走通用居中提示行。
		// details 不完整（压缩/损坏：缺 toolCallId/delegations/subagents 任一）时回退
		// 通用居中提示行，保留文本可见性 —— subagents 缺失若放行会让
		// HostDelegationCard 读 d.subagents.length 抛 TypeError 崩掉整列消息。
		if (
			m.customType === HOST_DELEGATION_CUSTOM_TYPE &&
			m.details?.toolCallId &&
			Array.isArray(m.details?.delegations) &&
			Array.isArray(m.details?.subagents)
		) {
			const card = <HostDelegationCard sessionId={sessionId} message={m} />;
			// 行头时间 = 委派开始时刻（details.startedAt）：自定义消息落盘的 timestamp 是结果回注
			// （子代理跑完）的时刻，会与下方续写回复同分钟；旧数据无 startedAt 时回落 timestamp。
			const delegatedAt =
				typeof m.details?.startedAt === "number" ? m.details.startedAt : m.timestamp;
			// 重试锚点落在被隐藏摘要行之后的本卡片行时（委派错误轮），
			// 按钮渲染在卡片下方——锚点 user 行已隐藏无处可挂
			// 列包裹与 assistant 行同构（flex gap-2.5 > w-[90%] min-w-0）：过程卡片固定 90% 列宽，
			// 左右边缘与上下正文对齐。此前裸 return 铺满整行，手动委派卡片比上方正文宽出一截。
			const body = showResend ? (
				<div className="flex flex-col items-start gap-1">
					{card}
					<button
						type="button"
						data-testid={`resend-${sessionId}-${m.timestamp}`}
						onClick={() => onResend?.("", resolveMessageAttachments(row.main))}
						className="mt-1 inline-flex items-center gap-1 whitespace-nowrap text-[calc(12px*var(--font-scale))] text-secondary hover:text-primary border border-hairline rounded-pill px-2 py-0.5 transition-colors"
					>
						<Icon name="refresh" size={11} /> {t("message.resend")}
					</button>
				</div>
			) : card;
			return (
				<div
					className="flex gap-2.5"
					data-testid={`msg-${sessionId}-${m.timestamp}`}
				>
					<div className="w-[90%] min-w-0">
						{/* 手动委派自成一轮：行头与 assistant 行同款（代理名 · 时间），
						    否则卡片紧接上一条回复，看起来像上一条的尾部/加载中间态 */}
						<div className="text-[calc(11px*var(--font-scale))] text-tertiary mb-0.5 font-semibold">
							{row.main.agentName ?? t("message.defaultAgent")} ·{" "}
							{formatTime(delegatedAt, t("common.yesterday"))}
						</div>
						{body}
					</div>
				</div>
			);
		}
		if (!m.content) return null;
		// 告警类系统提示（MCP 连接失败等）：给个钩子让主题装饰层画红框 + 左红竖条。
		// 判定放宽到「MCP 相关且含失败语义」，避免漏掉措辞变化导致的漏判。
		const isWarn = /MCP/i.test(m.content) && /failed|attention|error/i.test(m.content);
		return (
			<div
				className="text-center text-[calc(11.5px*var(--font-scale))] text-tertiary"
				data-testid={`custom-${sessionId}-${m.timestamp}`}
				data-warn={isWarn ? "true" : undefined}
			>
				—— <AnsiText text={m.content} /> ——
			</div>
		);
	}

	// 上下文压缩摘要消息（role=compactionSummary）：历史重拉时从 jsonl compaction 节点读出，
	// 与 live 的 compaction_end 状态消息同一文案（jsonl 不持久化 estimatedTokensAfter，
	// 两边只一致展示 tokensBefore）。摘要是长篇 markdown，不内联渲染。
	if (m.role === "compactionSummary") {
		const before =
			typeof m.tokensBefore === "number"
				? t("message.compactionBefore", { count: fmtTok(m.tokensBefore) })
				: "";
		return (
			<div
				className="text-center text-[calc(11.5px*var(--font-scale))] text-tertiary"
				data-testid={`compaction-summary-${sessionId}-${m.timestamp}`}
			>
				{t("message.compactionSummary", { before })}
			</div>
		);
	}

	const isUser = m.role === "user";

	if (isUser) {
		// POC：后台任务回写消息隐式展示——一行小字，点开看全文（模型侧照常收到全文）
		const rawUserText =
			typeof m.content === "string" ? m.content : (m.content?.[0]?.text ?? "");
		if (parseBackgroundWriteBack(rawUserText)) {
			return <BackgroundWriteBackChip text={rawUserText} />;
		}
		// 引导附件尾段（kernel buildPromptContent 拼的 Attachments:\n[path:x]）：
		// 提取为「附件:文件名」chip HTML 并剥掉尾段，与排队区 expandedTextToHtml 同款；
		// body 传入后续链路（替代原 stripAttachmentRefs 的剥除职责）
		const { body, html: attachmentHtml } = renderAttachmentTail(
			typeof m.content === "string" ? m.content : (m.content?.[0]?.text ?? ""),
			// 图片附件渲染为「缩略图 + 图片:文件名」，非图片维持「附件:文件名」
			{ thumbnailSrc: (p) => attachmentThumbSrc(p, sessionId) },
		);
		const displayText = restoreFilePathTokens(
			restoreKnownCommands(
				// /cmd 已知命令白名单还原（命令 chip 展开形态 → /[cmd] token）
				formatSkillBlocks(body, knownSkills),
				knownCommands,
			),
			// #path: 锚还原（expandTokens 展开产物 → #[path:x] token 原文）：与排队区
			// expandedTextToHtml 同款还原，保证发送后的文件引用在聊天窗也渲染为 chip
		);
		// textToHtml 把 @[agent]/#[file]/$[skill] token 渲染为 chip。
		// hideTrigger=true：展示场景不显示 @ 触发符（仅显示智能体名 + 头像），与输入框 ComposerTextarea 区分。
		const base = textToHtml(displayText, { hideTrigger: true });
		// 附件 chip 接在正文后（尾段本就在消息末尾）。
		// 正文没有尾段时（乐观占位 / 发送失败无 pi 回声），用消息上本地保留的附件引用补 chip
		// ——与「重新发送」取附件同源，避免「带着附件却看不到附件」的观感。
		const localAttachmentPaths = (row.main.attachments ?? [])
			.filter((a) => "path" in a)
			.map((a) => (a as { path: string }).path);
		const localChipHtml = attachmentHtml
			? ""
			: attachmentPathsToHtml(localAttachmentPaths, {
					thumbnailSrc: (p) => attachmentThumbSrc(p, sessionId),
				});
		const chipHtml = attachmentHtml || localChipHtml;
		const displayHtml = chipHtml ? `${base} ${chipHtml}` : base;
		// 消息内画廊的数据源：尾段（pi 落盘原文）优先，无尾段时用本地保留的附件引用
		const tailPaths = parseAttachmentTailPaths(rawUserText);
		const attachmentPaths = tailPaths.length
			? tailPaths
			: localAttachmentPaths;
		// 附件 chip 是 innerHTML 注入的（React 不接管其事件），在气泡上做事件委托：
		// 只有附件 chip（data-token 以 path: 开头）命中，正文文字 / 其他类型 chip 不触发。
		const onClickBubble = (e: React.MouseEvent<HTMLDivElement>) => {
			const chip = (e.target as HTMLElement | null)?.closest?.(
				'[data-token^="path:"]',
			) as HTMLElement | null;
			if (!chip) return;
			const token = chip.getAttribute("data-token") ?? "";
			const p = token.slice("path:".length);
			if (p) openAttachmentChip(p, sessionId, attachmentPaths);
		};
		return (
			<div
				className="flex flex-row-reverse gap-2.5 max-w-[90%] ml-auto min-w-0"
				data-testid={`msg-${sessionId}-${m.timestamp}`}
			>
				<div className="flex flex-col items-end min-w-0">
					<div className="text-[calc(11px*var(--font-scale))] text-tertiary mb-0.5 font-semibold">
						{t("message.me")} · {formatTime(m.timestamp, t("common.yesterday"))}
					</div>
					<div
						className="px-3.5 py-2.5 text-[calc(13.5px*var(--font-scale))] bg-surface text-primary border border-hairline [overflow-wrap:anywhere] [&_.chip-attachment]:cursor-pointer"
						style={{ borderRadius: "14px 4px 14px 14px", lineHeight: 1.55 }}
						onClick={onClickBubble}
					>
						{/* 抑制指令必须落在开标签属性区（而不是 children 区）：写在 children 里会被
						    React 当成文本节点渲染，气泡顶部会多出一行抑制指令文本。
						    pi-lens 只扫描源文本行（诊断行或紧邻上一行），此处同样生效。 */}
						<p
							// pi-lens-ignore: dangerously-set-inner-html
							dangerouslySetInnerHTML={{ __html: displayHtml }}
						/>
					</div>
					{showResend && (
						<button
							type="button"
							data-testid={`resend-${sessionId}-${m.timestamp}`}
							onClick={() =>
								onResend?.(displayText, resolveMessageAttachments(row.main))
							}
							className="mt-1 self-end inline-flex items-center gap-1 whitespace-nowrap text-[calc(12px*var(--font-scale))] text-secondary hover:text-primary border border-hairline rounded-pill px-2 py-0.5 transition-colors"
						>
							<Icon name="refresh" size={11} /> {t("message.resend")}
						</button>
					)}
				</div>
			</div>
		);
	}

	// 按 content 原始顺序切成渲染段：连续 thinking/text/toolCall 各自合并；
	// delegate 调用不进工具分组，原位内联渲染 DelegateCard（委派过程直接可见）
	const blocks: any[] = Array.isArray(m.content) ? m.content : [];
	const segments = segmentBlocks(blocks);
	const fullText = segments
		.flatMap((s) => (s.kind === "text" ? s.texts : []))
		.join("\n\n");
	let lastTextSegIdx = -1;
	segments.forEach((s, i) => {
		if (s.kind === "text") lastTextSegIdx = i;
	});

	// 错误消息（stopReason === "error"）：红色文字
	const isError = m.stopReason === "error";

	// 宽度稳定性：含过程卡片（thinking/toolCalls/delegate/fleet）的消息列固定 90% 宽。
	// 内容驱动的列（max-w-[90%]）会被卡片展开后的宽内容（JSON/thinking 正文）撑大，
	// 导致展开/收起卡片时整列跳宽；纯文本消息保持 shrink-wrap 气泡不变。
	const hasProcessCard = segments.some(
		(s) =>
			s.kind === "thinking" ||
			s.kind === "toolCalls" ||
			s.kind === "delegate" ||
			s.kind === "fleet",
	);

	// 轮级折叠：整轮已结束（非流式 + 非进行中轮）+ 含过程段 → 过程段折叠为摘要行，
	// 只保留最后一段 text 回复在外（中间 text 段也折叠进摘要行）。
	// 进行中的轮（status==="thinking" 的末行）即使已定稿也不折叠——长工具执行/后续
	// text 流式仍在跑，折叠会藏住实时过程；必须等 agent_end（整轮结束）才折叠。
	const canCollapse = hasProcessCard && !isStreaming && !isActiveTurnRow;
	// 「最终回复」外置：取本轮**最后一段 text** 作为显示（无论其后是否还有过程段）。
	// 中断/停止场景下最后一块常是工具调用或思考，若要求「其后无过程段才外置」，整轮将只剩摘要行、
	// 正文全部被藏进折叠区（用户反馈的核心问题）。因此这里只要求存在 text 段。
	// 代价：中断轮的过渡语也会外置成回复气泡；该轮此前的正文仍可由「过程输出」展开。
	const externalizeFinalText = lastTextSegIdx >= 0;
	// 过程段 + 中间 text 段（外置时除最后一段 text 外全部折叠进摘要行）；最后一段 text 是最终回复，保留在外
	const processSegs = externalizeFinalText
		? segments.filter((_, i) => i !== lastTextSegIdx)
		: segments;
	// 过程输出 = 折叠段里的正式文本（不含思考/工具调用）
	const midTextSegs = processSegs.filter((s) => s.kind === "text");
	const finalTextSeg = externalizeFinalText
		? segments[lastTextSegIdx]
		: undefined;
	// 步骤数只计过程段（thinking/toolCalls/delegate/fleet），中间 text 段不计
	const processSteps = segments.filter((s) => s.kind !== "text").length;

	// 完整输出模式：卡片装本轮所有正式输出（中间输出 + 最终回复）；
	// 只有一段且它就是最终回复时不包卡片，避免「一张卡里一个段落」。
	const allTextSegs = [
		...midTextSegs,
		...(finalTextSeg ? [finalTextSeg] : []),
	];
	const useOutputsCard =
		allTextSegs.length > 1 || (allTextSegs.length === 1 && !finalTextSeg);
	// 错误轮保持现状红色渲染，不套卡片（裁决见设计文档 §6.4）
	const fullModeCard =
		replyDisplayMode === "full" && canCollapse && !isError && useOutputsCard;

	// 单段渲染分发：thinking/toolCalls/delegate/fleet 为过程卡，text 为主回复气泡。
	// 折叠分支与非折叠分支共用，保证两种模式渲染完全一致；key 由调用方传入
	//（折叠分支过程段从 0 起、最终回复 text 段接续；非折叠分支用原 segments index，delegate/fleet
	// 仍以 seg.call.id 为 key）。CopyButton 归属用引用比较 seg === finalTextSeg
	//（折叠分支最终回复段 key 重排后 index 判断不再等价；不外置时 finalTextSeg 为 undefined，
	// 内联过渡语按普通文本段渲染、不挂复制/导出按钮）。
	// 最终回复的操作区（导出 / 复制 / 文件清单）：完整模式的合并卡片把它放在卡片外部，
	// 位次与普通气泡态一致；普通气泡态仍由 renderSeg 内联渲染。
	const renderFinalChrome = () => (
		<>
			<div className="flex justify-end items-center">
				<ExportButton sessionId={sessionId} uptoTimestamp={m.timestamp} />
				<CopyButton
					text={fullText}
					testId={`copy-${sessionId}-${m.timestamp}`}
				/>
			</div>
			{isLastMessage && (
				<FileChangeSummary sessionId={sessionId} files={fileChanges} />
			)}
		</>
	);

	const renderSeg = (
		seg: Segment,
		key: number,
		segIsStreaming: boolean,
		// bubble = 普通气泡（含导出/复制/文件清单）；plain = 只渲染正文，供合并输出卡片使用
		shell: "bubble" | "plain" | "plain-joined" = "bubble",
		// 是否把「导出 / 复制 / 文件清单」挂在这一段下面。默认由 seg === finalTextSeg 决定；
		// 展开时间线时最终回复内联在中段，按钮不能跟着它进中间 → 调用方传 false，改挂整轮末尾。
		showChrome?: boolean,
	) => {
		// 思考过程 — ProcessCard：每段独立成卡（不合并），区分 finalized vs streaming
		if (seg.kind === "thinking") {
			return (
				<ThinkingCard
					key={key}
					thinking={seg.texts.join("\n")}
					isStreaming={segIsStreaming}
				/>
			);
		}
		// 工具调用 — ProcessCard：>1 个连续调用归成组卡，单工具直接单卡；
		// 经 ctx.executeTool() 发起的嵌套调用（codemode → MCP）挂到父卡下（ToolCallsSegment）
		if (seg.kind === "toolCalls") {
			return (
				<ToolCallsSegment
					key={key}
					sessionId={sessionId}
					toolCalls={seg.calls}
					results={row.toolResults}
					isStreaming={segIsStreaming}
					startedAtById={startTimesOf(seg, row)}
				/>
			);
		}
		// 委派调用 — 内联卡片（不进工具分组，与普通内容穿插）
		if (seg.kind === "delegate") {
			return (
				<DelegateCard
					key={seg.call.id}
					sessionId={sessionId}
					toolCall={seg.call}
					result={row.toolResults.get(seg.call.id)}
					isStreaming={segIsStreaming}
				/>
			);
		}
		// 后台任务（background_run）— 内联卡片，从 store 读实时状态
		if (seg.kind === "background") {
			return (
				<BackgroundTaskCard
					key={seg.call.id}
					sessionId={sessionId}
					toolCall={seg.call}
					result={row.toolResults.get(seg.call.id)}
					isStreaming={segIsStreaming}
				/>
			);
		}
		// 并行派发（历史 fleet 记录）— 同样由统一后的 DelegateCard 内联渲染（按序号配对 tasks）
		if (seg.kind === "fleet") {
			return (
				<DelegateCard
					key={seg.call.id}
					sessionId={sessionId}
					toolCall={seg.call}
					result={row.toolResults.get(seg.call.id)}
					isStreaming={segIsStreaming}
				/>
			);
		}
		// 主回复内容 — 文字 + markdown
		if (shell === "plain" || shell === "plain-joined") {
			// plain-joined：与上方合并卡片连成一体（去上边框/上圆角），用于展开态的最终回复段
			return (
				<div
					key={key}
					className={[
						"px-3.5 py-2.5",
						shell === "plain-joined"
							? "border-t border-dashed border-hairline bg-surface"
							: "",
					].join(" ")}
				>
					{seg.texts.map((text, i) => (
						<TextContent
							key={seg.blockIdxs[i]}
							text={text}
							sessionId={sessionId}
							isStreaming={segIsStreaming}
						/>
					))}
				</div>
			);
		}
		return (
			<div
				key={key}
				ref={seg === finalTextSeg ? finalBubbleRef : undefined}
				className="flex flex-col gap-1"
				data-testid="text-bubble"
			>
				<div
					className={`text-[calc(13.5px*var(--font-scale))] px-3.5 py-2.5 bg-surface border border-hairline shadow-sm ${isError ? "text-danger" : "text-primary"}`}
					style={{ lineHeight: 1.55, borderRadius: "4px 14px 14px 14px" }}
				>
					{seg.texts.map((text, i) => (
						<TextContent
							key={seg.blockIdxs[i]}
							text={text}
							sessionId={sessionId}
							isStreaming={segIsStreaming}
						/>
					))}
				</div>
				{(showChrome ?? seg === finalTextSeg) &&
					!isStreaming &&
					!isActiveTurnRow &&
					renderFinalChrome()}
			</div>
		);
	};

	return (
		<div className="flex gap-2.5" data-testid={`msg-${sessionId}-${m.timestamp}`}>
			<div className={`${hasProcessCard ? "w-[90%]" : "max-w-[90%]"} min-w-0`}>
				<div className="text-[calc(11px*var(--font-scale))] text-tertiary mb-0.5 font-semibold">
					{row.main.agentName ?? t("message.defaultAgent")} ·{" "}
					{formatTime(m.timestamp, t("common.yesterday"))}
				</div>

				<div className="flex flex-col gap-1.5">
					{fullModeCard ? (
						<>
							<TurnSummary
								steps={processSteps}
								elapsedMs={m.turnElapsedMs}
								open={procOpen}
								onToggle={() => setProcOpen((v) => !v)}
							>
								{/* 展开态必须按原始顺序渲染「全部段」（含最后一条正文）：
								    否则它会被补到时间线末尾，与真实执行顺序不符
								    （用户反馈：最后一条明明是工具调用，正文却跑到最后） */}
								{(procOpen ? segments : processSegs).map((seg, si) =>
									renderSeg(seg, si, false, "bubble", !procOpen),
								)}
							</TurnSummary>
							{procOpen ? (
								/* 展开态：正文已在时间线里按原序渲染，这里只挂整轮末尾的操作区 */
								!isStreaming && !isActiveTurnRow && renderFinalChrome()
							) : (
								<>
									<OutputsCard>
										{allTextSegs.map((seg, si) =>
											renderSeg(seg, si, false, "plain"),
										)}
									</OutputsCard>
									{renderFinalChrome()}
								</>
							)}
						</>
					) : canCollapse ? (
						<>
							<TurnSummary
								steps={processSteps}
								elapsedMs={m.turnElapsedMs}
								open={procOpen}
								onToggle={() => setProcOpen((v) => !v)}
							>
								{/* 展开态必须按原始顺序渲染「全部段」（含最后一条正文）：
								    否则最后那条正文会被挪到时间线末尾，与真实执行顺序不符
								    （用户反馈：展开后执行顺序被打乱） */}
								{(procOpen ? segments : processSegs).map((seg, si) =>
									// 展开态：按钮不挂在正文上（它内联在中段，按钮必须留在整轮末尾）
									renderSeg(seg, si, false, "bubble", !procOpen),
								)}
							</TurnSummary>
							{/* 展开态：导出/复制/文件清单固定挂整轮末尾（不随正文进中段） */}
							{procOpen && !isStreaming && !isActiveTurnRow && renderFinalChrome()}
							{/* 本轮过程展开时：时间线里已经按原始顺序包含全部正文，
							    卡片、凸起标签、外置的最终回复一律隐藏，避免重复与顺序错乱 */}
							{/* key 必须稳定：无 key 时 React 按位置复用，插入/移除卡片会把下面的
							    最终回复气泡重挂载，视口锚点在 apply() 之后失联、回位被跳过 */}
							{/* 展开态：输出卡片与下方正文拼成一块（无间隙、去掉两者交界处的边框），
							    与完整输出模式的整块观感一致；收起态只有正文气泡 */}
							{!procOpen && finalTextSeg && (
								<div
									key="final-reply"
									className={[
										"relative",
										// 展开时负 margin 抵消父级 gap-1.5（卡片与正文已拼成一块，不再需要间隙）
										!procOpen && outputsOpen && !isError ? "-mb-1.5" : "",
									].join(" ")}
								>
									{!procOpen && outputsOpen && !isError && (
										<OutputsCard key="outputs-card" joined>
											{midTextSegs.map((seg, si) =>
												renderSeg(seg, si, false, "plain"),
											)}
											{/* 展开时最终回复也进同一张卡片的下半段：段间虚线连续、无独立气泡外观 */}
											{renderSeg(
												finalTextSeg,
												processSegs.length,
												false,
												"plain-joined",
											)}
										</OutputsCard>
									)}
									{!procOpen && midTextSegs.length > 0 && !isError && (
										<OutputsTab
											count={midTextSegs.length}
											open={outputsOpen}
											onToggle={toggleOutputs}
											anchorRef={outputsTabRef}
										/>
									)}
									{/* 展开态最终回复已并入上方卡片；收起态渲染独立气泡 */}
									{!(outputsOpen && !procOpen && !isError) &&
										renderSeg(finalTextSeg, processSegs.length, false)}
								</div>
							)}
						</>
					) : (
						segments.map((seg, si) =>
							renderSeg(
								seg,
								si,
								!!isStreaming &&
									(row.streamingStartIdx == null ||
										seg.firstBlockIdx >= row.streamingStartIdx),
							),
						)
					)}
				</div>
			</div>
		</div>
	);
});

// 单 text block 的 Markdown 渲染：渲染 + 流式节流都在统一组件 blocks/Markdown 里，
// 这里只保留 memo 分片——流式合并行中只有内容变化的 block（流式中的末块）重渲染，
// 已定稿 block（text 字符串引用不变）整块跳过，避免每帧全量重解析（超长回复的卡顿热点）。
// 导出仅供测试（markdown-streaming-stability.test.tsx 锁「流式增长不重挂载」契约、
// markdown-streaming-degrade.test.tsx 锁降级契约）。
export const MarkdownBlock = memo(function MarkdownBlock({
	text,
	sessionId,
	mediaItems,
	isStreaming,
	throttleMs = 20,
}: {
	text: string;
	sessionId: string;
	mediaItems: MediaItem[];
	isStreaming?: boolean;
	throttleMs?: number;
}) {
	// mediaItems 用 ref 中转：components 的 useMemo 依赖只能有 sessionId——流式中
	// mediaItems 每帧新引用会让 components 每帧重建，内联渲染函数 type 变化导致
	// 整棵 markdown 树每帧 remount（chip/图片/视频闪烁的根因，契约见
	// tests/blocks/markdown-streaming-stability.test.tsx）。画廊清单由渲染器在
	// 点击时经 getter 读取最新值，功能不受影响。
	// 统一 markdown 组件：节流、媒体清单中转、组件映射都在它内部（契约见其文件头）
	return (
		<Markdown
			text={text}
			sessionId={sessionId}
			mediaItems={mediaItems}
			streaming={!!isStreaming}
			throttleMs={throttleMs}
			urlTransform={mediaUrlTransform}
		/>
	);
});

// 文本块渲染：先过媒体段落拆分——整段完全匹配视频路径/URL 的段落渲染 InlineVideo，
// 整块围栏恰为单个媒体路径的渲染 InlineVideo/MarkdownImage，其余段落走 MarkdownBlock。
// 流式期间未完整段落不匹配整段正则 → 自然按纯文本渲染，message_end 定稿后重算自动切换，无需额外状态。
// mediaItems（画廊清单）useMemo([text]) 保持引用稳定，不破坏 MarkdownBlock 的 memo 跳过语义。
// isStreaming 透传给 MarkdownBlock：流式末块走统一组件的解析节流（见 blocks/Markdown.tsx）。
const TextContent = memo(function TextContent({
	text,
	sessionId,
	isStreaming,
}: {
	text: string;
	sessionId: string;
	isStreaming?: boolean;
}) {
	const parts = useMemo(() => splitMediaParagraphs(text), [text]);
	const mediaItems = useMemo(
			() => collectMediaItems(text, sessionId),
			[text, sessionId],
		);
	if (parts.length === 1 && parts[0].kind === "markdown") {
		return (
			<MarkdownBlock
				text={text}
				sessionId={sessionId}
				mediaItems={mediaItems}
				isStreaming={isStreaming}
			/>
		);
	}
	return (
		<>
			{parts.map((p, i) =>
				p.kind === "video" ? (
					<InlineVideo
						key={i}
						src={p.src}
						name={p.name}
						sessionId={sessionId}
						items={mediaItems}
					/>
				) : p.kind === "image" ? (
					<div key={i}>
						<MarkdownImage src={p.src} sessionId={sessionId} items={mediaItems} />
					</div>
				) : (
					<MarkdownBlock
						key={i}
						text={p.text}
						sessionId={sessionId}
						mediaItems={mediaItems}
						isStreaming={isStreaming}
					/>
				),
			)}
		</>
	);
});

type Segment =
	| { kind: "thinking"; texts: string[]; firstBlockIdx: number }
	| {
			kind: "text";
			texts: string[];
			firstBlockIdx: number;
			blockIdxs: number[];
	  }
	| { kind: "toolCalls"; calls: any[]; firstBlockIdx: number }
	| { kind: "delegate"; call: any; firstBlockIdx: number }
	| { kind: "fleet"; call: any; firstBlockIdx: number }
	| { kind: "background"; call: any; firstBlockIdx: number };

/**
 * 把 assistant content 切成渲染段，保持 SDK 事件到达的时间线顺序。
 * 导出仅供测试（空正文块过滤契约：message-row-empty-thinking.test.tsx）。
 *
 * 规则：
 * - 连续同类型（thinking / text / 普通 toolCall）合并成一个段。
 * - 类型变化时立即结束当前段，按出现顺序开启新段。
 * - delegate/fleet/background_run toolCall 作为切割锚点：遇到时先 flush 当前段，再插入独立段。
 *
 * 例：text₁ → toolCall → text₂ → delegate → text₃ → fleet → text₄
 *   → [text₁][toolCalls][delegate][text₂][fleet][text₃][text₄]
 */
/** 零宽字符不是 ECMAScript 空白字符（trim 去不掉），但渲染出来是不可见的空气泡。
 *  模型输出常夹带 U+200B；过滤时按「去掉零宽字符后是否还有可见字符」判断。 */
const INVISIBLE_CHARS_RE = /[\u200b-\u200f\u2060\ufeff\u00ad]/g;
function isVisibleText(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.replace(INVISIBLE_CHARS_RE, "").trim().length > 0
	);
}

export function segmentBlocks(blocks: any[]): Segment[] {
	const segs: Segment[] = [];
	let cur: Segment | null = null;

	const push = () => {
		if (cur) {
			segs.push(cur);
			cur = null;
		}
	};

	for (let idx = 0; idx < blocks.length; idx++) {
		const b = blocks[idx];
		// 流式累积（message_update 按 contentIndex 赋值）会产出稀疏数组空洞，
		// 历史 JSONL 也可能带 null 元素；for 循环不跳过空洞，必须跳过 undefined
		if (!b) continue;
		if (b.type === "thinking") {
			// 空正文 thinking 块不入渲染流：pi 侧会产出带 thinkingSignature 但正文为空的
			// thinking 块（实测近期会话占比 9~15%），照常入场会渲染成一张正文全空的
			// 「思考过程」卡（用户报告「空的思考」）。规则与空 text 块一致。
			if (!isVisibleText(b.thinking)) continue;
			// thinking 不合并：每段独立成卡，区分 finalized/streaming
			push();
			segs.push({ kind: "thinking", texts: [b.thinking], firstBlockIdx: idx });
		} else if (b.type === "text") {
			if (!isVisibleText(b.text)) continue;
			if (!cur || cur.kind !== "text") {
				push();
				cur = { kind: "text", texts: [], firstBlockIdx: idx, blockIdxs: [] };
			}
			cur.texts.push(b.text);
			cur.blockIdxs.push(idx);
		} else if (b.type === "toolCall") {
			if (b.name === "delegate") {
				push();
				segs.push({ kind: "delegate", call: b, firstBlockIdx: idx });
			} else if (b.name === "fleet") {
				push();
				segs.push({ kind: "fleet", call: b, firstBlockIdx: idx });
			} else if (b.name === "background_run") {
				push();
				segs.push({ kind: "background", call: b, firstBlockIdx: idx });
			} else {
				if (!cur || cur.kind !== "toolCalls") {
					push();
					cur = { kind: "toolCalls", calls: [], firstBlockIdx: idx };
				}
				cur.calls.push(b);
			}
		}
	}
	push();
	return segs;
}

function CopyButton({ text, testId }: { text: string; testId?: string }) {
	const addToast = useToastStore((s) => s.add);
	const { t } = useTranslation();
	const handleCopy = async () => {
		try {
			await copyToClipboard(text);
			addToast(t("common.copiedToClipboard"), "success");
		} catch {
			addToast(t("common.copyFailed"), "error");
		}
	};
	return (
		<button
			type="button"
			data-testid={testId}
			onClick={handleCopy}
			className="p-1 rounded-md text-tertiary opacity-60 hover:opacity-100 hover:text-primary hover:bg-surface-elevated transition-colors"
			title={t("common.copy")}
			aria-label={t("common.copyAnswer")}
		>
			<svg
				xmlns="http://www.w3.org/2000/svg"
				width="14"
				height="14"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth="2"
				strokeLinecap="round"
				strokeLinejoin="round"
			>
				<rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
				<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
			</svg>
		</button>
	);
}
