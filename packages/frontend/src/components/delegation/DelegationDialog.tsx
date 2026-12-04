/**
 * 任务编辑弹窗：@ 智能体直达委派（host delegation）的草稿编辑器。
 *
 * 布局（紧凑单列 560px）：标题「委派给 · {name}」（头像）→ 模型/思考选择器
 * （DelegateSelector，默认跟随会话委派设置链）→ 任务编辑区（ComposerTextarea，
 * chip 渲染与聊天一致；只开 $技能 / #文件 触发——detectTrigger 结果为 agent 时忽略，
 * 委派对象已在标题锁定，不弹智能体选择器；右下角回形针 + 拖入/粘贴文件经
 * useAttachmentInput 上传）→ 附带会话记录行（开关 + 步进器 1–10 默认 3 +
 * token 估算 + 只读预览）→ 底部 [取消][确认插入卡片]。
 *
 * 确认时 task 保持 chip token 原文形态（$[x] / #[y]），展开（expandTokens）
 * 发生在发送链路；附件 Draft 原样透传（与 AttachmentRef 同构）。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, KeyboardEvent, ReactElement } from "react";
import type {
	AttachmentDraft,
	SessionMessage,
	ThinkingLevel,
} from "@wa-pi/shared";
import {
	buildContextExcerpt,
	estimateExcerptTokens,
	listExcerptRounds,
	HOST_DELEGATION_MAX_ROUNDS,
} from "@wa-pi/shared";
import { Modal } from "../ui/Modal";
import { DelegateSelector } from "../ui/DelegateSelector";
import { ComposerTextarea } from "../ui/ComposerTextarea";
import { QuickInvokeMenu, type MenuItem } from "../ui/QuickInvokeMenu";
import { createPortal } from "react-dom";
import { AttachmentChip } from "../ui/AttachmentChip";
import { AgentAvatar } from "../ui/AgentAvatar";
import { Icon } from "../ui/Icon";
import { FilePicker } from "../ui/FilePicker";
import { useAttachmentInput } from "../ui/use-attachment-input";
import { imageOrdinals } from "../ui/attachment-labels";
import {
	attachmentThumbSrc,
	resolveAbsolutePath,
} from "../blocks/FilePill";
import { pathToUploadUrl } from "../../fs-client";
import { useImageRevisionStore } from "../../store/image-revision";
import { detectTrigger, filterItems } from "../../quick-invoke/trigger";
import {
	parseAttachmentTailPaths,
	renderAttachmentTail,
	textToHtml,
	expandTokens,
} from "../../quick-invoke/tokens";
import {
	useSkillsStore,
	selectAvailableSkillsForProject,
} from "../../store/skills";
import { useProjectsStore } from "../../store/projects";
import { searchFilesStream } from "../../fs-client";
import { useTranslation } from "../../i18n/useTranslation";
import type { DelegationDraft } from "../../store/composer-prefs";

/** 正则元字符转义（选中项替换末尾触发符 + 查询文本用，同 ComposerInput 口径） */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function DelegationDialog(props: {
	agent: { id: string; name: string; avatar?: string; avatarColor?: string };
	draft: DelegationDraft | null; // null = 新建
	defaults: { model: string | null; thinking: ThinkingLevel | null };
	/** 与 Composer 传给 DelegateSelector 的 delegateModels 同源 */
	models: Array<{ id: string; label: string }>;
	history: SessionMessage[];
	isHistoryAvailable: boolean;
	projectId?: string;
	sessionId: string;
	onConfirm: (draft: DelegationDraft) => void;
	onCancel: () => void;
}): ReactElement | null {
	const { agent, draft, defaults, models, history, isHistoryAvailable } = props;
	const { t } = useTranslation();

	const [task, setTask] = useState(draft?.task ?? "");
	const [model, setModel] = useState<string | null>(
		draft ? draft.model : defaults.model,
	);
	const [thinking, setThinking] = useState<ThinkingLevel | null>(
		draft ? draft.thinking : defaults.thinking,
	);
	// 附带轮数：草稿有值（>0 视为附带开启）回填草稿值，否则默认 3；上限 HOST_DELEGATION_MAX_ROUNDS
	const [attachRounds, setAttachRounds] = useState(
		draft && draft.attachRounds > 0 ? draft.attachRounds : 3,
	);
	const [attachEnabled, setAttachEnabled] = useState(
		!!draft && draft.attachRounds > 0,
	);
	const [attachments, setAttachments] = useState<AttachmentDraft[]>(
		draft?.attachments ?? [],
	);

	// === Quick Invoke（$ / #）状态 ===
	const [dismissed, setDismissed] = useState(false);
	const [highlightedIndex, setHighlightedIndex] = useState(-1);
	const [fileResults, setFileResults] = useState<MenuItem[]>([]);
	const cancelSearchRef = useRef<(() => void) | null>(null);

	// 附件上传链路（回形针 / 拖入 / 粘贴），与主输入框共用同一 hook
	const att = useAttachmentInput({
		projectId: props.projectId,
		sessionId: props.sessionId,
		attachments,
		setAttachments,
	});
	const imageOrdinalList = useMemo(
		() => imageOrdinals(attachments),
		[attachments],
	);
	// 标注保存后 revision 变化 → 缩略图换 URL 避开浏览器缓存（同主输入框托盘口径）
	const imageRevisions = useImageRevisionStore((s) => s.revisions);

	const allSkills = useSkillsStore((s) => s.allSkills);
	const currentProjectId = useProjectsStore((s) => s.currentProjectId);
	const effectiveProjectId = props.projectId ?? currentProjectId;
	// 文件搜索 / 文件树选择器定位到当前项目目录
	const projectCwd = useProjectsStore(
		(s) => s.projects.find((p) => p.id === props.projectId)?.cwd,
	);

	// 检测任务文本触发状态：agent（@）与 command（/）两类触发都忽略——
	// 委派对象已在标题锁定（不 @ 其他智能体）；/ 是命令语法，任务文本里出现
	// 「空格 + / + 路径」类片段不应弹候选菜单（弹了也只有空列表 + 误导性 emptyText）
	const rawTrigger = useMemo(() => detectTrigger(task), [task]);
	const trigger =
		rawTrigger?.type === "agent" || rawTrigger?.type === "command"
			? null
			: rawTrigger;
	const triggerType = trigger?.type ?? null;

	// text 变化时重置 dismissed（同 ComposerInput：新触发可再次弹出）
	useEffect(() => {
		setDismissed(false);
	}, [task]);

	// 文件搜索：# 触发且有项目目录时调用 searchFilesStream（同 ComposerInput）
	useEffect(() => {
		if (triggerType !== "file" || !projectCwd) {
			setFileResults([]);
			return;
		}
		cancelSearchRef.current?.();
		cancelSearchRef.current = null;
		const query = trigger!.query;
		const cancel = searchFilesStream(
			query,
			{ roots: [projectCwd], maxResults: 50 },
			{
				onProgress: (matches) => {
					setFileResults(
						matches.map((m) => ({
							id: m.path,
							name: m.name,
							path: m.path.startsWith(projectCwd)
								? m.path.slice(projectCwd.length + 1)
								: m.path,
							isDir: m.isDir,
						})),
					);
				},
				onDone: () => {},
			},
		);
		cancelSearchRef.current = cancel;
		return () => {
			cancel();
		};
	}, [triggerType, trigger?.query, projectCwd]);

	// $ 技能列表过滤（与该会话实际可用技能同口径）
	const skillItems: MenuItem[] = useMemo(() => {
		if (triggerType !== "skill") return [];
		const filtered = filterItems(
			selectAvailableSkillsForProject(allSkills, effectiveProjectId),
			trigger!.query,
		);
		return filtered.map((s) => ({
			id: s.name,
			name: s.name,
			description: s.description,
			source: s.source,
		}));
	}, [triggerType, trigger, allSkills, effectiveProjectId]);

	const menuItems =
		triggerType === "file" ? fileResults : triggerType === "skill" ? skillItems : [];
	const menuOpen = triggerType !== null && !dismissed;

	// === $ / # 菜单定位：portal 到 document.body，按任务框屏幕坐标 fixed 定位 ===
	// 弹窗（Modal）的内容层是 overflow-hidden，菜单若以 absolute 渲染在任务框内，向上/向下
	// 一伸出任务框就会被弹窗裁掉（表现为技能/路径列表顶部缺一截）。所以这里把菜单挂到
	// body 下脱离弹窗的裁切，用任务框的 getBoundingClientRect 算出 fixed 坐标：
	// - 上方空间足够（≥ MENU_NEEDED_HEIGHT）向上弹，贴任务框顶边；否则向下弹贴底边；
	//   两侧都不足时取空间更大的一侧；
	// - max-h 取 min(MENU_MAX_HEIGHT, 所弹方向可用空间)，下限 48px，超出仍可滚动。
	// 技能与 # 两类菜单共用此定位。菜单打开期间监听 resize/scroll 重新量位。
	// happy-dom 无布局（rect 全 0）：测试通过 mock getBoundingClientRect/innerHeight 驱动。
	const taskBoxRef = useRef<HTMLDivElement | null>(null);
	const MENU_NEEDED_HEIGHT = 240;
	const MENU_MAX_HEIGHT = 320;
	const MENU_GAP = 8;
	type MenuPos = {
		left: number;
		width: number;
		top?: number;
		bottom?: number;
		maxHeight: number;
	};
	const [menuPos, setMenuPos] = useState<MenuPos | null>(null);
	useLayoutEffect(() => {
		if (!menuOpen) {
			setMenuPos(null);
			return;
		}
		const box = taskBoxRef.current;
		if (!box) return;
		const measure = () => {
			const rect = box.getBoundingClientRect();
			const above = rect.top - MENU_GAP;
			const below = window.innerHeight - rect.bottom - MENU_GAP;
			const openDownward = above < MENU_NEEDED_HEIGHT && below > above;
			const maxHeight = Math.max(
				48,
				Math.min(MENU_MAX_HEIGHT, openDownward ? below : above),
			);
			setMenuPos(
				openDownward
					? {
							left: rect.left,
							width: rect.width,
							top: rect.bottom + MENU_GAP,
							maxHeight,
						}
					: {
							left: rect.left,
							width: rect.width,
							bottom: window.innerHeight - rect.top + MENU_GAP,
							maxHeight,
						},
			);
		};
		measure();
		window.addEventListener("resize", measure);
		window.addEventListener("scroll", measure, true);
		return () => {
			window.removeEventListener("resize", measure);
			window.removeEventListener("scroll", measure, true);
		};
		// 菜单持续打开时任务框位置不变；query 变化仅为测试重量入口，不影响结果
	}, [menuOpen, triggerType, trigger?.query]);

	// 高亮索引重置（触发类型/查询/候选变化时）
	useEffect(() => {
		setHighlightedIndex(menuItems.length > 0 ? 0 : -1);
	}, [triggerType, trigger?.query, menuItems.length]);

	// 选中项：把末尾触发符 + 查询文本替换为 chip token + 空格（同 ComposerInput 口径）
	const handleSelect = (item: MenuItem) => {
		if (item.disabled) return;
		const token =
			triggerType === "file" ? `#[${item.path ?? item.name}]` : `$[${item.name}]`;
		setDismissed(true);
		if (trigger) {
			const symbol = triggerType === "file" ? "#" : "$";
			const triggerRe = new RegExp(`${escapeRe(symbol)}${escapeRe(trigger.query)}$`);
			setTask(
				triggerRe.test(task) ? task.replace(triggerRe, `${token} `) : `${task}${token} `,
			);
		} else {
			setTask(`${task}${token} `);
		}
	};

	// 粘贴入口：文件 / 超 30 行长文本由 hook 处理（true = 已处理）；
	// 富文本粘贴净化为 textToHtml 产物（chip 语义不丢），同 ComposerInput
	const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
		if (att.handlePaste(e)) return;
		const getData = (type: string) =>
			typeof e.clipboardData.getData === "function"
				? e.clipboardData.getData(type)
				: "";
		const plainText = getData("text/plain");
		if (getData("text/html")) {
			e.preventDefault();
			document.execCommand("insertHTML", false, textToHtml(plainText));
		}
	};

	// 附带摘录的 token 估算与只读预览轮（开关打开时才计算）；
	// history 是 SessionMessage（role 在 .message 里），摘录函数要的是消息本体
	const excerptMessages = useMemo(() => history.map((m) => m.message), [history]);
	const estimateTokens = useMemo(
		() =>
			attachEnabled
				? estimateExcerptTokens(buildContextExcerpt(excerptMessages, attachRounds))
				: 0,
		[attachEnabled, excerptMessages, attachRounds],
	);
	const previewRounds = useMemo(
		() => (attachEnabled ? listExcerptRounds(excerptMessages, attachRounds) : []),
		[attachEnabled, excerptMessages, attachRounds],
	);
	// 预览行取首行并截 40 字（超出加省略号）
	const clipLine = (s: string) => {
		const first = (s.split("\n")[0] ?? "").trim();
		return first.length > 40 ? `${first.slice(0, 40)}…` : first;
	};

	// 确认可用：任务展开后非空（纯空格/$/# token 不算），且没有上传中的附件
	const canConfirm =
		!!expandTokens(task).trim() && att.pendingUploads === 0;

	const confirm = () => {
		if (!canConfirm) return;
		props.onConfirm({
			id: draft?.id ?? crypto.randomUUID(),
			agent: agent.id,
			agentLabel: agent.name,
			// 保持 chip token 原文，展开在发送链路（任务 13）
			task,
			model,
			thinking,
			attachRounds: attachEnabled ? attachRounds : 0,
			attachments,
		});
	};

	// 编辑区键盘：菜单导航优先，其次 Ctrl/Cmd+Enter 确认（普通 Enter 换行，任务文本可多行）
	const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		// IME 组词中的按键不拦截
		if (e.nativeEvent.isComposing || e.keyCode === 229) return;
		if (menuOpen && menuItems.length > 0) {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setHighlightedIndex((i) => (i + 1) % menuItems.length);
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setHighlightedIndex(
					(i) => (i - 1 + menuItems.length) % menuItems.length,
				);
				return;
			}
			if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
				e.preventDefault();
				const item = menuItems[highlightedIndex];
				if (item) handleSelect(item);
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				// 只关菜单不关弹窗：阻断事件继续冒泡到 window（Modal 的 Esc 监听）
				e.nativeEvent.stopPropagation();
				setDismissed(true);
				return;
			}
		}
		if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
			e.preventDefault();
			if (canConfirm) confirm();
		}
	};

	return (
		<Modal onClose={props.onCancel} width={560} data-testid="delegation-dialog">
			<div className="p-5 flex flex-col gap-3">
				{/* 标题行：头像 + 「委派给 · 名称」，右侧同一行是模型 / 思考选择器（默认 = 会话委派设置链） */}
				<header className="flex items-center gap-3">
					<AgentAvatar
						avatar={agent.avatar}
						background={agent.avatarColor}
						className="w-6 h-6 rounded-full shrink-0"
						iconSize={16}
						testId="delegation-dialog-avatar"
					/>
					<h2 className="text-sm font-medium text-primary truncate min-w-0">
						{t("delegation.dialog.title", { agent: agent.name })}
					</h2>
					<div className="ml-auto shrink-0 max-w-[60%]">
						<DelegateSelector
							model={model}
							thinking={thinking}
							models={models}
							onChange={(patch) => {
								if ("model" in patch) setModel(patch.model ?? null);
								if ("thinking" in patch) setThinking(patch.thinking ?? null);
							}}
						/>
					</div>
				</header>

				{/* 任务编辑区：右下角回形针；拖入文件在此容器上传 */}
				<div
					ref={taskBoxRef}
					className="relative rounded-xl border border-hairline bg-surface focus-within:border-accent transition-colors"
					data-testid="delegation-task-box"
					onDragOver={(e) => e.preventDefault()}
					onDrop={att.handleDrop}
				>
					<button
						type="button"
						data-testid="delegation-attach-btn"
						onClick={() => void att.handlePickFiles()}
						disabled={att.pendingUploads > 0}
						title={t("composer.addAttachment")}
						className="absolute right-2 bottom-2 z-10 inline-flex items-center justify-center text-secondary hover:text-primary cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
					>
						<Icon name="paperclip" size={16} />
					</button>
					<input type="file" className="hidden" onChange={att.handleFileSelect} />
					<ComposerTextarea
						text={task}
						onTextChange={setTask}
						onKeyDown={handleKeyDown}
						onPaste={handlePaste}
						placeholder={t("delegation.dialog.taskPlaceholder")}
						testId="delegation-task-input"
						className="rounded-xl min-h-[96px] pb-8"
					/>
					{att.pendingUploads > 0 && (
						<div
							className="px-4 pb-2 text-xs text-tertiary"
							data-testid="upload-spinner"
						>
							{t("composer.uploading")}
						</div>
					)}
					{att.uploadError && (
						<div
							className="px-4 pb-2 text-xs text-danger"
							data-testid="upload-error"
						>
							{att.uploadError}
						</div>
					)}
					{/* $ / # 候选菜单：portal 到 body、fixed 定位（坐标由上方 useLayoutEffect 量出），
					    脱离弹窗 overflow-hidden 的裁切；菜单本体只负责视觉（等宽于任务框、描述最多两行
					    换行、max-h 按可用空间压缩、超出可滚动），层级 z-[60] 高于弹窗（z-50） */}
					{menuOpen &&
						menuPos &&
						createPortal(
							<div
								data-testid="delegation-menu-portal"
								className="fixed z-[60]"
								style={{
									left: menuPos.left,
									width: menuPos.width,
									top: menuPos.top,
									bottom: menuPos.bottom,
								}}
							>
								<QuickInvokeMenu
									type={triggerType!}
									items={menuItems}
									highlightedIndex={highlightedIndex}
									onSelect={handleSelect}
									onHover={setHighlightedIndex}
									emptyText={
										triggerType === "file"
											? t("composer.emptyFile")
											: t("composer.emptySkill")
									}
									wrapDescription
									positionStyle={{ maxHeight: menuPos.maxHeight }}
									positionClassName="relative w-full max-w-full overflow-y-auto bg-surface border border-hairline rounded-xl shadow-xl p-1.5"
								/>
							</div>,
							document.body,
						)}
				</div>

				{/* 附件 chip 列表（编辑区下方） */}
				{attachments.length > 0 && (
					<div
						className="flex flex-wrap items-start gap-2"
						data-testid="attachment-list"
					>
						{attachments.map((a, i) => (
							<AttachmentChip
								key={i}
								attachment={a}
								imageOrdinal={imageOrdinalList[i]}
								// 图片附件传缩略图（与主输入框托盘同款：绝对路径 → /file 上传 URL，
								// 带 revision 参数避免标注后破图）；其余类型保持名称/图标
								thumbnailSrc={
									a.kind === "image" && a.path
										? pathToUploadUrl(
												resolveAbsolutePath(a.path, props.sessionId),
												imageRevisions[resolveAbsolutePath(a.path, props.sessionId)] ?? 0,
											)
										: undefined
								}
								onRemove={() => att.removeAttachment(i)}
							/>
						))}
					</div>
				)}

				{/* 附带会话记录行 */}
				<div className="flex items-center gap-2 flex-wrap text-xs">
					<label
						className={`inline-flex items-center gap-1.5 ${isHistoryAvailable ? "cursor-pointer" : "opacity-50 cursor-not-allowed"}`}
					>
						<input
							type="checkbox"
							data-testid="delegation-attach-toggle"
							checked={attachEnabled}
							disabled={!isHistoryAvailable}
							onChange={(e) => setAttachEnabled(e.target.checked)}
						/>
						<span className="text-secondary">
							{t("delegation.dialog.attachLabel")}
						</span>
					</label>
					{!isHistoryAvailable && (
						<span className="text-tertiary">
							{t("delegation.dialog.attachNoHistory")}
						</span>
					)}
					{attachEnabled && isHistoryAvailable && (
						<>
							<span className="text-secondary">
								{t("delegation.dialog.attachRounds", { count: attachRounds })}
							</span>
							<span className="inline-flex items-center gap-1">
								<button
									type="button"
									data-testid="delegation-attach-dec"
									disabled={attachRounds <= 1}
									onClick={() =>
										setAttachRounds((n) => Math.max(1, n - 1))
									}
									className="w-5 h-5 rounded border border-hairline inline-flex items-center justify-center text-secondary hover:text-primary cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
								>
									−
								</button>
								<span
									data-testid="delegation-attach-rounds"
									className="w-5 text-center text-primary"
								>
									{attachRounds}
								</span>
								<button
									type="button"
									data-testid="delegation-attach-inc"
									disabled={attachRounds >= HOST_DELEGATION_MAX_ROUNDS}
									onClick={() =>
										setAttachRounds((n) =>
											Math.min(HOST_DELEGATION_MAX_ROUNDS, n + 1),
										)
									}
									className="w-5 h-5 rounded border border-hairline inline-flex items-center justify-center text-secondary hover:text-primary cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
								>
									+
								</button>
							</span>
							<span
								className="text-tertiary"
								data-testid="delegation-attach-estimate"
							>
								{t("delegation.dialog.attachEstimate", {
									tokens: estimateTokens,
								})}
							</span>
						</>
					)}
				</div>

					{/* 只读预览：「用户：首行」/「助手：首行」各截 40 字；用户轮的附件尾段不进正文：
					    图片 → 行内 24px 小缩略图，非图片 → 回形针 + 文件名，都跟在用户行末尾（只读预览，不用气泡 chip 样式） */}
					{attachEnabled && isHistoryAvailable && previewRounds.length > 0 && (
						<div
							data-testid="delegation-attach-preview"
							className="max-h-32 overflow-y-auto rounded-lg bg-surface-hover px-3 py-2 text-xs text-secondary flex flex-col gap-1"
						>
							{previewRounds.map((r, i) => {
								const { body } = renderAttachmentTail(r.user);
								const thumbs: string[] = [];
								const files: string[] = [];
								for (const p of parseAttachmentTailPaths(r.user)) {
									const src = attachmentThumbSrc(p, props.sessionId);
									if (src) thumbs.push(src);
									else files.push(p.split(/[\\/]/).pop() || p);
								}
								return (
									<div key={i} className="flex flex-col gap-0.5">
										<div className="flex items-center gap-1.5 min-w-0">
											<span className="text-tertiary shrink-0">
												{t("delegation.dialog.attachPreviewUser")}：
											</span>
											<span className="truncate min-w-0">{clipLine(body)}</span>
											{thumbs.map((src, k) => (
												<img
													key={k}
													src={src}
													alt=""
													draggable={false}
													className="h-6 w-6 rounded-md object-cover border border-hairline shrink-0"
												/>
											))}
											{files.map((name) => (
												<span
													key={name}
													data-testid="attach-preview-file"
													className="shrink-0 inline-flex items-center gap-0.5 px-1.5 rounded bg-surface text-tertiary"
												>
													<Icon name="paperclip" size={10} />
													{name}
												</span>
											))}
										</div>
										{r.assistant && (
											<div className="truncate">
												<span className="text-tertiary">
													{t("delegation.dialog.attachPreviewAssistant")}：
												</span>
												{clipLine(r.assistant)}
											</div>
										)}
									</div>
								);
							})}
						</div>
					)}

				{/* 底部按钮（右对齐） */}
				<footer className="flex justify-end gap-2">
					<button
						type="button"
						data-testid="delegation-cancel"
						onClick={props.onCancel}
						className="px-3 py-1.5 rounded-md border border-hairline text-sm text-secondary hover:text-primary cursor-pointer"
					>
						{t("delegation.dialog.cancel")}
					</button>
					<button
						type="button"
						data-testid="delegation-confirm"
						disabled={!canConfirm}
						onClick={confirm}
						className="px-3 py-1.5 rounded-md text-sm cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
						style={{ background: "var(--brand)", color: "var(--on-brand)" }}
					>
						{t("delegation.dialog.confirm")}
					</button>
				</footer>
			</div>

			{/* 文件树选择目录（Electron 系统对话框不可用时的回退，同 ComposerInput） */}
			{att.pickerOpen && props.projectId && (
				<FilePicker
					onPick={att.handlePick}
					onCancel={() => att.setPickerOpen(false)}
					multiSelect
					defaultPath={projectCwd}
				/>
			)}
		</Modal>
	);
}
