import { Fragment } from "react";
import type { AttachmentRef } from "@wa-pi/shared";
import { parseExpandedTask } from "../../quick-invoke/expanded-task";
import { ensureChipStyles } from "../../quick-invoke/tokens";
import { resolveAbsolutePath } from "../blocks/FilePill";
import { pathToUploadUrl } from "../../fs-client";
import { openFileOrPreview } from "../../open-file-preview";
import { Icon, type IconName } from "../ui/Icon";

/** 附件 kind → chip 图标（snippet 无 path，仅展示名称） */
const ICON_BY_KIND: Record<AttachmentRef["kind"], IconName> = {
	image: "image",
	audio: "mic",
	folder: "folder",
	snippet: "note",
	file: "file",
};

interface Props {
	/** 已展开的任务文本（$技能/#文件 已按 expandTokens 规则展开为 /skill:x、#path:x）。
	 *  可缺省：历史/异常委派数据可能少 task 字段（见 parseExpandedTask 容错注释）。 */
	task?: string;
	/** 该任务随带的附件（只读展示，不可移除） */
	attachments?: AttachmentRef[];
	className?: string;
	/** 会话 ID：缩略图路径补全与点击打开都需要；缺省时图片只显示名称、附件不可点击 */
	sessionId?: string;
}

/**
 * 展开任务文本 + 附件的只读 chip 渲染（纯展示，无可编辑状态）。
 * 输入框委派卡片、会话内委派任务清单、转录弹窗头部共用。
 *
 * 视觉复用 ensureChipStyles 注入的 .chip 系列样式（与输入框/消息气泡同源）：
 * 技能 → chip-skill（闪电图标），路径 → chip-file（# 前缀 + 完整路径），
 * 附件 → chip-attachment（图片带 ≤32px 缩略图，其余图标 + 名称）。
 * 点击行为与附件托盘同口径：openFileOrPreview（图片进可标注预览）。
 */
export function TaskChips({ task, attachments, className, sessionId }: Props) {
	ensureChipStyles();
	const segs = parseExpandedTask(task);
	const list = attachments ?? [];
	// 空内容不渲染占位（调用方按需自行兜底布局）
	if (segs.length === 0 && list.length === 0) return null;

	const openAttachment = (a: AttachmentRef) => {
		if (!sessionId || a.kind === "snippet" || !a.path) return;
		// 与附件托盘 AttachmentChip 同参数口径：图片直接进可标注预览态
		openFileOrPreview(a.path, sessionId, {
			annotatable: a.kind === "image",
			edit: a.kind === "image",
		});
	};

	return (
		<span className={className}>
			{segs.map((s, i) => {
				if (s.type === "text") return <Fragment key={i}>{s.value}</Fragment>;
				if (s.type === "skill") {
					return (
						<span key={i} className="chip chip-skill">
							<Icon name="bolt" size={12} /> {s.value}
						</span>
					);
				}
				// 展示形态与简报一致：# + 完整路径（含目录），不做文件名裁剪
				return (
					<span key={i} className="chip chip-file">
						#{s.value}
					</span>
				);
			})}
			{list.map((a, i) => {
				const clickable = sessionId != null && a.kind !== "snippet" && !!a.path;
				return (
					<span
						key={`a${i}`}
						className={`chip chip-attachment${clickable ? " cursor-pointer" : ""}`}
						onClick={clickable ? () => openAttachment(a) : undefined}
					>
						{a.kind === "image" && sessionId ? (
							// 缩略图 32px（托盘 56px 太大，chip 行内放不下）。只在有 sessionId
							//（可出缩略图）时渲染 img：无 src 的 img 跨浏览器不一致（Firefox 显示
							// alt 文本与名称重复、Chrome 渲染空盒），且与托盘 AttachmentChip 的
							// 条件渲染模式不一致；无 sessionId 回退图标，名称文字仍在
							<img
								alt={a.name}
								src={pathToUploadUrl(resolveAbsolutePath(a.path, sessionId))}
								className="w-8 h-8 object-cover rounded"
							/>
						) : (
							<Icon name={ICON_BY_KIND[a.kind]} size={12} />
						)}{" "}
						{a.name}
					</span>
				);
			})}
		</span>
	);
}
