import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../i18n/useTranslation";
import { useMcpStore } from "../../store/mcp";
import { exposureLabelKey } from "../mcp/exposure";
import { Modal } from "./Modal";

/** 「连接器」命令选中的 MCP 服务器（ComposerInput 据此构造 @use-mcp token） */
export interface McpConnectorPick {
	name: string;
}

interface Props {
	/** 多选确认：按弹窗列表顺序返回全部选中服务器（ComposerInput 逐台生成 @use-mcp chip） */
	onPick: (servers: McpConnectorPick[]) => void;
	onCancel: () => void;
}

/** 选择 MCP 连接器弹窗：列出全部已启用服务器——已连接可选，未探测/失败灰显禁选，enabled=false 不列。
 *  数据来自 useMcpStore 缓存；store 为空（新会话场景）时打开即触发一次 load 后台预热，
 *  清单骨架先上屏（未探测条目灰显「探测中」），probe SSE 逐台到达后自动变为可选——
 *  除这次预热 load 外弹窗不发任何其他网络请求。 */
export function McpConnectorPickerDialog({ onPick, onCancel }: Props) {
	const { t } = useTranslation();
	const servers = useMcpStore((s) => s.servers);
	const toolCounts = useMcpStore((s) => s.toolCounts);
	const loading = useMcpStore((s) => s.loading);
	const [query, setQuery] = useState("");
	const [selectedNames, setSelectedNames] = useState<Set<string>>(new Set());

	// 新会话场景：store 清单还没拉过 → 打开即预热一次（load 幂等、seq 防过期，冷路径不阻塞 UI，
	// 列表随后台探测渐进填充）。已有数据 / 正在加载时不重复触发。
	useEffect(() => {
		const s = useMcpStore.getState();
		if (s.servers.length === 0 && !s.loading) s.load();
		// eslint-disable-next-line react-hooks/exhaustive-deps -- 仅打开时判断一次
	}, []);

	// 列出全部已启用服务器（enabled 用「非 false」判定：盘上语义「无键 = 启用」，与 McpCard 同口径）。
	// 可选 = pi 已探测到 connected；未探测（无 state）/失败等仅展示 + 状态徽章，禁选。
	const available = useMemo(
		() => servers.filter((s) => s.enabled !== false),
		[servers],
	);
	const isSelectable = (s: { state?: string }) => s.state === "connected";

	// 搜索本地过滤（实时，纯内存，不发请求）
	const visible = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return available;
		return available.filter((s) => s.name.toLowerCase().includes(q));
	}, [available, query]);

	// 多选切换（仅可选服务器）
	const toggle = (name: string) => {
		setSelectedNames((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	};

	// 确认返回按列表原始顺序排列的选中项（映射成 { name } 交给 ComposerInput 拼 token）
	const selected = available.filter(
		(s) => isSelectable(s) && selectedNames.has(s.name),
	);

	return (
		<Modal onClose={onCancel} data-testid="mcp-picker-dialog">
			<div className="p-4 border-b border-hairline flex items-center justify-between">
				<div className="text-primary font-bold text-sm">
					{t("mcpPicker.title")}
				</div>
				<button
					onClick={onCancel}
					className="text-tertiary text-xs"
					data-testid="mcp-picker-close"
					aria-label={t("common.close")}
				>
					✕
				</button>
			</div>
			<div className="p-4 text-sm max-h-80 overflow-y-auto">
				{available.length === 0 ? (
					loading ? (
						<div
							className="text-secondary leading-relaxed"
							data-testid="mcp-picker-loading"
						>
							{t("mcpPicker.loading")}
						</div>
					) : (
						<div
							className="text-secondary leading-relaxed"
							data-testid="mcp-picker-empty"
						>
							{t("mcpPicker.empty")}
						</div>
					)
				) : (
					<>
						<input
							data-testid="mcp-picker-search"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder={t("mcpPicker.searchPlaceholder")}
							className="w-full mb-3 px-2.5 py-1.5 rounded-md border border-hairline bg-surface text-primary text-sm outline-none focus:border-accent"
						/>
						{visible.length === 0 ? (
							<div
								className="text-secondary leading-relaxed"
								data-testid="mcp-picker-empty"
							>
								{t("mcpPicker.noMatch")}
							</div>
						) : (
							<div className="flex flex-col gap-1">
								{visible.map((s) => {
									const selectable = isSelectable(s);
									const isPicked = selectable && selectedNames.has(s.name);
									return (
										<button
											key={s.name}
											data-testid={`mcp-picker-item-${s.name}`}
											onClick={() => selectable && toggle(s.name)}
											disabled={!selectable}
											className={`flex items-center gap-2 px-2 py-1.5 rounded-sm border text-left ${
												!selectable
													? "border-hairline opacity-50 cursor-not-allowed"
													: isPicked
														? "border-accent bg-accent-soft"
														: "border-hairline hover:bg-surface-hover"
											}`}
										>
											<span className="text-primary min-w-0 truncate">
												{s.name}
											</span>
											<span className="text-tertiary text-xs whitespace-nowrap">
												{selectable
													? (() => {
															// 工具数：本会话内测试缓存优先，回退 pi 报的工具清单长度
															const toolCount =
																toolCounts[s.name] ?? s.tools?.length;
															return toolCount != null
																? t("mcpCard.connectedWithTools", {
																		count: toolCount,
																	})
																: t("mcpCard.connected");
														})()
													: !s.state
														? t("mcpPicker.probing")
														: t("mcpPicker.unavailable")}
											</span>
											{/* 暴露档位（复用 mcpForm.exposure* 文案）；pi 未报时缺省不显示 */}
											{s.exposure && (
												<span className="text-tertiary text-xs border border-hairline rounded px-1.5 py-0.5 whitespace-nowrap ml-auto">
													{t(exposureLabelKey(s.exposure))}
												</span>
											)}
										</button>
									);
								})}
							</div>
						)}
					</>
				)}
			</div>
			<div className="flex justify-end gap-2 p-3 border-t border-hairline">
				<button
					data-testid="mcp-picker-cancel"
					onClick={onCancel}
					className="px-3 py-1.5 rounded-sm text-sm bg-surface-hover text-secondary border border-hairline"
				>
					{t("common.cancel")}
				</button>
				<button
					data-testid="mcp-picker-ok"
					disabled={selected.length === 0}
					onClick={() =>
						selected.length > 0 &&
						onPick(selected.map((s) => ({ name: s.name })))
					}
					className="px-3 py-1.5 rounded-sm text-sm disabled:opacity-50"
				>
					{t("common.confirm")}
				</button>
			</div>
		</Modal>
	);
}
