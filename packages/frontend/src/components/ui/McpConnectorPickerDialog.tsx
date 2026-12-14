import { useEffect, useMemo, useState } from "react";
import { SYSTEM_PROJECT_ID } from "@wa-pi/shared";
import { useTranslation } from "../../i18n/useTranslation";
import {
	GLOBAL_MCP_SCOPE_KEY,
	type McpServerEntry,
	useMcpStore,
} from "../../store/mcp";
import { exposureLabelKey } from "../mcp/exposure";
import { Modal } from "./Modal";

/** 「连接器」命令选中的 MCP 服务器（ComposerInput 据此构造 @use-mcp token） */
export interface McpConnectorPick {
	name: string;
}

interface Props {
	/** 当前会话所属项目 ID；有值且非默认工作区时同时加载项目连接器与全局连接器 */
	projectId?: string;
	/** 多选确认：按弹窗列表顺序返回全部选中服务器（ComposerInput 逐台生成 @use-mcp chip） */
	onPick: (servers: McpConnectorPick[]) => void;
	onCancel: () => void;
}

/** 选择 MCP 连接器弹窗：同时列出全局 + 当前项目的全部已启用服务器——已连接可选，未探测/失败灰显禁选，enabled=false 不列。
 *  每次挂载（重开）都触发一次 loadScope 重探（与管理页 McpPage 同行为）：首次探测暂不可用
 *  （failed/needs-auth 等）的台，重开时经全量重探 + probe SSE 刷新，不沿用旧探测结论。
 *  重探期间骨架清单由 store 按 serverName 保留旧 state 展示（已连接台不闪灰显），
 *  probe 逐台到达后覆盖为新结论；除这次 loadScope 外弹窗不发任何其他网络请求。 */
export function McpConnectorPickerDialog({
	projectId,
	onPick,
	onCancel,
}: Props) {
	const { t } = useTranslation();
	const servers = useMcpStore((s) => s.servers);
	const serversByScope = useMcpStore((s) => s.serversByScope);
	const selectedProjectId = useMcpStore((s) => s.selectedProjectId);
	const toolCounts = useMcpStore((s) => s.toolCounts);
	const loading = useMcpStore((s) => s.loading);
	const loadingScopes = useMcpStore((s) => s.loadingScopes);
	const [query, setQuery] = useState("");
	const [selectedNames, setSelectedNames] = useState<Set<string>>(new Set());

	const effectiveProject =
		projectId && projectId !== SYSTEM_PROJECT_ID ? projectId : null;

	// 重开即重探：每次挂载都分别触发全局与当前项目（如有）的 loadScope。
	useEffect(() => {
		const s = useMcpStore.getState();
		if (!s.loadingScopes[GLOBAL_MCP_SCOPE_KEY]) s.loadScope(null);
		if (effectiveProject && !s.loadingScopes[effectiveProject]) {
			s.loadScope(effectiveProject);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- 仅挂载时触发一次
	}, [effectiveProject]);

	const isLoading =
		loading ||
		Boolean(loadingScopes[GLOBAL_MCP_SCOPE_KEY]) ||
		Boolean(effectiveProject && loadingScopes[effectiveProject]);

	// 全局 + 项目清单：优先读 serversByScope，未命中时按 selectedProjectId 回退 servers（兼容测试直接写 servers）
	const projectServers = useMemo<McpServerEntry[]>(() => {
		if (!effectiveProject) return [];
		return (
			serversByScope[effectiveProject] ??
			(selectedProjectId === effectiveProject ? servers : [])
		);
	}, [effectiveProject, serversByScope, selectedProjectId, servers]);

	const globalServers = useMemo<McpServerEntry[]>(() => {
		return (
			serversByScope[GLOBAL_MCP_SCOPE_KEY] ??
			(selectedProjectId == null ? servers : [])
		);
	}, [serversByScope, selectedProjectId, servers]);

	// 列出全部已启用服务器（enabled 用「非 false」判定）；同名时项目级覆盖全局（与 pi 运行时语义一致）
	const availableProject = useMemo(
		() => projectServers.filter((s) => s.enabled !== false),
		[projectServers],
	);
	const availableGlobal = useMemo(() => {
		const projectNames = new Set(availableProject.map((s) => s.name));
		return globalServers.filter(
			(s) => s.enabled !== false && !projectNames.has(s.name),
		);
	}, [globalServers, availableProject]);

	const available = useMemo(
		() => [...availableProject, ...availableGlobal],
		[availableProject, availableGlobal],
	);
	const isSelectable = (s: { state?: string }) => s.state === "connected";

	// 搜索本地过滤（实时，纯内存，不发请求）
	const visibleProject = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return availableProject;
		return availableProject.filter((s) => s.name.toLowerCase().includes(q));
	}, [availableProject, query]);

	const visibleGlobal = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return availableGlobal;
		return availableGlobal.filter((s) => s.name.toLowerCase().includes(q));
	}, [availableGlobal, query]);

	const hasVisible = visibleProject.length > 0 || visibleGlobal.length > 0;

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

	const renderItem = (s: McpServerEntry, scopeTag: string) => {
		const selectable = isSelectable(s);
		const isPicked = selectable && selectedNames.has(s.name);
		return (
			<button
				key={`${scopeTag}:${s.name}`}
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
				<span className="text-primary min-w-0 truncate">{s.name}</span>
				<span className="text-tertiary text-xs whitespace-nowrap">
					{selectable
						? (() => {
								// 工具数：本会话内测试缓存优先，回退 pi 报的工具清单长度
								const toolCount = toolCounts[s.name] ?? s.tools?.length;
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
	};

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
					isLoading ? (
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
						{!hasVisible ? (
							<div
								className="text-secondary leading-relaxed"
								data-testid="mcp-picker-empty"
							>
								{t("mcpPicker.noMatch")}
							</div>
						) : (
							<div className="flex flex-col gap-3">
								{visibleProject.length > 0 && (
									<div
										className="flex flex-col gap-1"
										data-testid="mcp-picker-group-project"
									>
										<div className="text-xs text-tertiary font-medium px-0.5">
											{t("mcpPicker.projectGroup")}
										</div>
										{visibleProject.map((s) => renderItem(s, "project"))}
									</div>
								)}
								{visibleGlobal.length > 0 && (
									<div
										className="flex flex-col gap-1"
										data-testid="mcp-picker-group-global"
									>
										<div className="text-xs text-tertiary font-medium px-0.5">
											{t("mcpPicker.globalGroup")}
										</div>
										{visibleGlobal.map((s) => renderItem(s, "global"))}
									</div>
								)}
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
