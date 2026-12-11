// 智能体折叠栏：搜索入口保留，但整行不再有鼠标悬停高亮（co 2026-12-11 要求）。
import { test, expect } from "bun:test";
import { render, screen } from "@testing-library/react";
import { AgentListSection } from "./AgentListSection";
import { useAgentsStore } from "../store/agents";

test("智能体行没有鼠标悬停整行高亮，搜索放大镜保留", () => {
	useAgentsStore.setState({ list: [] });
	render(<AgentListSection onMore={() => {}} />);

	// 行按钮不再带 hover 背景类（整行浅灰底的来源）
	expect(
		screen.getByTestId("agent-collapsed").className,
	).not.toContain("group-hover:bg-surface-hover");
	expect(
		screen.getByTestId("agent-collapsed-more").className,
	).not.toContain("group-hover:bg-surface-hover");

	// 统一搜索入口保留
	expect(screen.getByTestId("agent-search")).toBeTruthy();
});
