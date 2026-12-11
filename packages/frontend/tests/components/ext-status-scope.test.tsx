// 扩展状态条/挂件渲染范围契约（trace 卡顿修复④）：
// E2E 探针实测 extension_status×20 → SessionView 整树渲染 20 次（每条事件新建
// extStatusBySession 整表对象，SessionView 订阅对象引用被逐条击穿，2.1s 长任务）。
// 修复：状态条/挂件的订阅下沉到子组件（ExtStatusBar/ExtWidgetDock 自订阅 + memo），
// extension_status 只重渲染状态条本身，SessionView 不再感知。
import { test, expect, beforeEach } from "bun:test";
import { render, screen, act } from "@testing-library/react";
import { Profiler } from "react";
import * as SV from "../../src/components/SessionView";
import { useSessionStore } from "../../src/store/session";

beforeEach(() => {
	useSessionStore.setState({
		extStatusBySession: {},
		extWidgetBySession: {},
	});
});

test("ExtStatusBar 存在且是 memo 组件", () => {
	const C = (SV as any).ExtStatusBar;
	expect(C).toBeTruthy();
	expect(C.$$typeof).toBe(Symbol.for("react.memo"));
});

test("ExtWidgetDock 是 memo 组件", () => {
	const C = (SV as any).ExtWidgetDock;
	expect(C).toBeTruthy();
	expect(C.$$typeof).toBe(Symbol.for("react.memo"));
});

test("ExtStatusBar：无关字段 set 不重渲染，extStatus 更新才渲染且内容正确", () => {
	const C = (SV as any).ExtStatusBar;
	let renders = 0;
	render(
		<Profiler
			id="ext-status"
			onRender={() => {
				renders++;
			}}
		>
			<C sessionId="s-x" />
		</Profiler>,
	);
	expect(screen.queryByTestId("ext-status-bar")).toBeNull();
	// 无关字段（streamingBySession）set：不重渲染
	act(() => {
		useSessionStore.setState({ statusBySession: {} });
	});
	// extStatus set：渲染并显示内容
	act(() => {
		useSessionStore.setState({
			extStatusBySession: { "s-x": { task: "**进行中**" } },
		});
	});
	expect(screen.getByTestId("ext-status-bar")).toBeTruthy();
	// 注意：无关字段 set 与 extStatus set 的两次 act 至少后者触发渲染
	expect(renders).toBeGreaterThan(0);
	const before = renders;
	// 再次无关字段 set：不再渲染
	act(() => {
		useSessionStore.setState({ statusBySession: { "s-x": "thinking" } });
	});
	expect(renders).toBe(before);
});

test("ExtStatusBar：圆点颜色跟随状态文本的首个 truecolor 色码", () => {
	const C = (SV as any).ExtStatusBar;
	act(() => {
		useSessionStore.setState({
			extStatusBySession: {
				"s-dot": {
					speed: "\u001b[38;2;239;68;68m~10 tok/s\u001b[0m · TTFT 900ms",
				},
			},
		});
	});
	render(<C sessionId="s-dot" />);
	const dot = screen.getByTestId("ext-status-dot");
	expect(dot.style.background).toBe("rgb(239, 68, 68)");
});

test("ExtStatusBar：无颜色码时圆点回落 accent", () => {
	const C = (SV as any).ExtStatusBar;
	act(() => {
		useSessionStore.setState({
			extStatusBySession: { "s-plain": { task: "进行中" } },
		});
	});
	render(<C sessionId="s-plain" />);
	const dots = screen.getAllByTestId("ext-status-dot");
	const last = dots[dots.length - 1]!;
	expect(last.style.background).toBe("var(--accent)");
});
