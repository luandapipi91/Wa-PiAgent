// 后台 type_text 的引导式拦截（先红后绿）。
// 背景：Windows 上未聚焦窗口的 type_text 不带 element_token 时会走 PostMessage WM_CHAR，
// 文字被静默丢弃（上游 issue #9224；0.84.1 也只覆盖「窗口完全无焦点」的窄场景）。
// PoC 实测：带 element_token 走 UIA ValuePattern 可落地且不抢焦点。
// 实验结论：element_token 不能跨进程（CLI 读出的 token 在 MCP 会话里是 stale），
// 所以扩展无法替模型补参数，只能拦下来引导它在同一会话里先取 token。
import { test, expect } from "bun:test";
import { shouldInjectElementToken, typeTextGuidanceFor } from "../src/cua.extension";

test("shouldInjectElementToken：只有完全不带定位信息时才需要引导", () => {
	expect(shouldInjectElementToken({ text: "x" } as never)).toBe(true);
	expect(
		shouldInjectElementToken({
			text: "x",
			element_token: "s00000001:0",
		} as never),
	).toBe(false);
	expect(shouldInjectElementToken({ text: "x", element_index: 0 } as never)).toBe(
		false,
	);
	expect(shouldInjectElementToken({ text: "x", x: 10, y: 20 } as never)).toBe(
		false,
	);
	// 只给了一个坐标不算坐标定位（driver 要求 x/y 成对）
	expect(shouldInjectElementToken({ text: "x", x: 10 } as never)).toBe(true);
});

const BASE = { level: "auto" as const, platform: "win32", toolName: "mcp__cua_driver__type_text" };

test("typeTextGuidanceFor：Windows 自动档的后台打字缺 token → 拦截并指路", () => {
	const reason = typeTextGuidanceFor({
		...BASE,
		input: { pid: 100, window_id: 200, text: "hello" },
	});
	expect(reason).toBeString();
	// 引导必须点名要调哪个工具、要拿哪个参数，否则模型无从下手
	expect(reason).toContain("get_window_state");
	expect(reason).toContain("element_token");
});

test("typeTextGuidanceFor：已带定位信息 → 放行", () => {
	expect(
		typeTextGuidanceFor({
			...BASE,
			input: { pid: 100, window_id: 200, text: "x", element_token: "s00000002:0" },
		}),
	).toBeUndefined();
	expect(
		typeTextGuidanceFor({
			...BASE,
			input: { pid: 100, window_id: 200, text: "x", x: 5, y: 6 },
		}),
	).toBeUndefined();
});

test("typeTextGuidanceFor：非 auto / 非 win32 / 其他工具 → 放行", () => {
	const input = { pid: 100, window_id: 200, text: "x" };
	expect(
		typeTextGuidanceFor({ ...BASE, level: "guide", input }),
	).toBeUndefined();
	expect(typeTextGuidanceFor({ ...BASE, level: "off", input })).toBeUndefined();
	expect(
		typeTextGuidanceFor({ ...BASE, platform: "darwin", input }),
	).toBeUndefined();
	expect(
		typeTextGuidanceFor({
			...BASE,
			toolName: "mcp__cua_driver__click",
			input,
		}),
	).toBeUndefined();
});

test("typeTextGuidanceFor：缺 pid / window_id 时不拦（让 driver 自己报错）", () => {
	expect(
		typeTextGuidanceFor({ ...BASE, input: { text: "x" } }),
	).toBeUndefined();
});
