// 侧栏会话定位请求 store 单元测试：nonce 单调递增（同一路径重复定位也能触发订阅方）、
// clear 清空待处理请求。仿 explorer-reveal 的测试口径。
import { test, expect, beforeEach } from "bun:test";
import { useSidebarRevealStore } from "../src/store/sidebar-reveal";

beforeEach(() => {
	useSidebarRevealStore.setState({ reveal: null });
});

test("revealSession 生成待处理请求（sessionId 正确）", () => {
	useSidebarRevealStore.getState().revealSession("s1");
	const reveal = useSidebarRevealStore.getState().reveal;
	expect(reveal?.sessionId).toBe("s1");
	expect(typeof reveal?.nonce).toBe("number");
});

test("连续 revealSession nonce 单调递增（重复定位同一会话也触发）", () => {
	useSidebarRevealStore.getState().revealSession("s1");
	const n1 = useSidebarRevealStore.getState().reveal?.nonce;
	useSidebarRevealStore.getState().revealSession("s1");
	const n2 = useSidebarRevealStore.getState().reveal?.nonce;
	expect(n2!).toBeGreaterThan(n1!);
});

test("clear 置空待处理请求", () => {
	useSidebarRevealStore.getState().revealSession("s1");
	expect(useSidebarRevealStore.getState().reveal).not.toBeNull();
	useSidebarRevealStore.getState().clear();
	expect(useSidebarRevealStore.getState().reveal).toBeNull();
});
