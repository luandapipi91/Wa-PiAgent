import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { AgentListSection } from "../src/components/AgentListSection";
import { useAgentsStore } from "../src/store/agents";

afterEach(() => cleanup());

test("放大镜位于标题与数量角标之间（数字左边）", () => {
  useAgentsStore.setState({ list: [
    { displayName: "a1", avatar: "", avatarColor: "#4f46e5-#2563eb", description: "", model: null, thinking: null, tools: [], skills: [], mcpServers: [], partners: {} },
  ] } as any);
  render(<AgentListSection onMore={() => {}} />);
  const section = screen.getByTestId("agent-list-section");
  const order = Array.from(
    section.querySelectorAll('[data-testid="agent-collapsed"], [data-testid="agent-search"], [data-testid="agent-collapsed-more"]'),
  ).map((n) => n.getAttribute("data-testid"));
  // 智能体 ｜ 🔍 ｜ 9 ›
  expect(order).toEqual(["agent-collapsed", "agent-search", "agent-collapsed-more"]);
  expect(screen.getByTestId("agent-collapsed-more").textContent).toContain("1");
});

test("点击数量角标（数字与箭头）同样打开宫格", () => {
  useAgentsStore.setState({ list: [] } as any);
  const onMore = mock(() => {});
  render(<AgentListSection onMore={onMore} />);
  fireEvent.click(screen.getByTestId("agent-collapsed-more"));
  expect(onMore).toHaveBeenCalledTimes(1);
});

test("渲染折叠栏：标题 + 数量角标 + 箭头", () => {
  useAgentsStore.setState({ list: [
    { displayName: "a1", avatar: "", avatarColor: "#4f46e5-#2563eb", description: "", model: null, thinking: null, tools: [], skills: [], mcpServers: [], partners: {} },
    { displayName: "a2", avatar: "", avatarColor: "#4f46e5-#2563eb", description: "", model: null, thinking: null, tools: [], skills: [], mcpServers: [], partners: {} },
  ] } as any);
  render(<AgentListSection onMore={() => {}} />);
  expect(screen.getByTestId("agent-collapsed")).toBeTruthy();
  expect(screen.getByText("智能体")).toBeTruthy();
  expect(screen.getByText("2")).toBeTruthy();
});

test("点击折叠栏调用 onMore，且不再渲染 top-3 列表", () => {
  // seed 非空 list：若旧的 top-3 列表逻辑仍存在，会渲染 agent-a1 / agent-more
  useAgentsStore.setState({ list: [
    { displayName: "a1", avatar: "", avatarColor: "#4f46e5-#2563eb", description: "", model: "m", thinking: "medium", tools: [], skills: [], mcpServers: [], partners: {} },
    { displayName: "a2", avatar: "", avatarColor: "#4f46e5-#2563eb", description: "", model: "m", thinking: "medium", tools: [], skills: [], mcpServers: [], partners: {} },
  ] } as any);
  const onMore = mock(() => {});
  render(<AgentListSection onMore={onMore} />);
  // 折叠栏取代 top-3 列表：折叠栏存在，列表项与「更多」入口均不渲染
  expect(screen.getByTestId("agent-collapsed")).toBeTruthy();
  expect(screen.queryByTestId("agent-a1")).toBeNull();
  expect(screen.queryByTestId("agent-more")).toBeNull();
  fireEvent.click(screen.getByTestId("agent-collapsed"));
  expect(onMore).toHaveBeenCalledTimes(1);
});

test("放大镜按钮：渲染并派发 wa-pi:open-palette（mode=all）", () => {
  useAgentsStore.setState({ list: [] } as any);
  const seen: any[] = [];
  const onPalette = (e: Event) => seen.push((e as CustomEvent).detail);
  window.addEventListener("wa-pi:open-palette", onPalette);
  try {
    render(<AgentListSection onMore={() => {}} />);
    // 折叠栏入口保持不变（现有测试与用户习惯都依赖它）
    expect(screen.getByTestId("agent-collapsed")).toBeTruthy();
    expect(screen.getByText("智能体")).toBeTruthy();
    fireEvent.click(screen.getByTestId("agent-search"));
    expect(seen).toEqual([{ mode: "all" }]);
  } finally {
    window.removeEventListener("wa-pi:open-palette", onPalette);
  }
});
