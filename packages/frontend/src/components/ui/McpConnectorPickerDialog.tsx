import { useMemo, useState } from "react";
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

/** 选择 MCP 连接器弹窗：只列「已启用且已连接」的服务器（名称 + 连接徽章 + 工具数 + 暴露档位），支持搜索、多选。
 *  数据一律来自 useMcpStore 缓存——MCP 清单冷路径 GET 可达 6~7s，弹窗内严禁发起网络请求；
 *  缓存为空时显示引导文案（去设置页添加），由调用方在打开前保证列表已就绪。 */
export function McpConnectorPickerDialog({ onPick, onCancel }: Props) {
	const { t } = useTranslation();
	const servers = useMcpStore((s) => s.servers);
	const toolCounts = useMcpStore((s) => s.toolCounts);
	const [query, setQuery] = useState("");
	const [selectedNames, setSelectedNames] = useState<Set<string>>(new Set());

	// 只列已启用且已连接的服务器（store 缓存的 pi 运行时状态）。
	// enabled 用「非 false」判定：盘上语义是「无键 = 启用」（setEnabled(true) 时 delete enabled），
	// API 直建 / 开关反复切换后的条目可以合法地没有该键，缺省必须视为启用（与 McpCard 同口径）
	const connected = useMemo(
		() => servers.filter((s) => s.enabled !== false && s.state === "connected"),
		[servers],
	);

	// 搜索本地过滤（实时，纯内存，不发请求）
	const visible = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return connected;
		return connected.filter((s) => s.name.toLowerCase().includes(q));
	}, [connected, query]);

	// 多选切换
	const toggle = (name: string) => {
		setSelectedNames((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	};

	// 确认返回按列表原始顺序排列的选中项（映射成 { name } 交给 ComposerInput 拼 token）
	const selected = connected.filter((s) => selectedNames.has(s.name));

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
				{connected.length === 0 ? (
					<div
						className="text-secondary leading-relaxed"
						data-testid="mcp-picker-empty"
					>
						{t("mcpPicker.empty")}
					</div>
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
									// 工具数：本会话内测试缓存优先，回退 pi 报的工具清单长度
									const toolCount = toolCounts[s.name] ?? s.tools?.length;
									return (
										<button
											key={s.name}
											data-testid={`mcp-picker-item-${s.name}`}
											onClick={() => toggle(s.name)}
											className={`flex items-center gap-2 px-2 py-1.5 rounded-sm border text-left ${
												selectedNames.has(s.name)
													? "border-accent bg-accent-soft"
													: "border-hairline hover:bg-surface-hover"
											}`}
										>
											<span className="text-primary min-w-0 truncate">
												{s.name}
											</span>
											<span className="text-tertiary text-xs whitespace-nowrap">
												{toolCount != null
													? t("mcpCard.connectedWithTools", {
															count: toolCount,
														})
													: t("mcpCard.connected")}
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
					style={{ background: "var(--brand)", color: "var(--on-brand)" }}
				>
					{t("common.confirm")}
				</button>
			</div>
		</Modal>
	);
}
