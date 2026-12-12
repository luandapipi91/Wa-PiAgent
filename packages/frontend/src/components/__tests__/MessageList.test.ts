// lastContentRowIndex 纯函数单元测试：
// 验证"文件修改清单应挂在最后一条真正的消息内容下，而非最后一条系统提示行"的判定逻辑。
// 回归场景：末尾插入 extension_notify（插件通知 / 如 /lens-toggle 执行结果）这类 custom
// 系统提示行时，lastContentRowIndex 仍应指向最后一条 assistant 消息，从而文件修改清单不被顶掉。
import { describe, expect, test } from "bun:test";
import {
	estimateRowHeight,
	lastContentRowIndex,
	type RenderedRow,
	type VirtuosoRow,
} from "../MessageList";

function message(over: Record<string, unknown> = {}): any {
	return { role: "assistant", content: [{ type: "text", text: "hi" }], ...over };
}

function row(over: Record<string, unknown> = {}): RenderedRow {
	return {
		main: {
			agentName: "agent",
			message: (over.message as any) ?? message(),
		},
		toolResults: new Map(),
		srcIndex: 0,
	};
}

describe("lastContentRowIndex", () => {
	test("空数组返回 -1", () => {
		expect(lastContentRowIndex([])).toBe(-1);
	});

	test("普通 assistant 消息，返回最后一条索引", () => {
		const rows = [row({}), row({ message: message() }), row({})];
		expect(lastContentRowIndex(rows)).toBe(2);
	});

	test("末尾是 custom 系统提示（extension_notify），仍返回最后一条 assistant 索引", () => {
		const rows = [
			row({}),
			row({}),
			// 末尾插入的两条 custom 系统提示行（插件通知）
			row({
				message: {
					type: "custom",
					customType: "extension_notify",
					content: "lens-toggle 已执行",
					timestamp: 1,
				},
			}),
		];
		expect(lastContentRowIndex(rows)).toBe(1);
	});

	test("末尾是 agent_switch / compaction_status 等其它 custom，同样跳过", () => {
		const rows = [
			row({}),
			row({
				message: {
					role: "custom",
					customType: "agent_switch",
					content: "切换到 agent-b",
					timestamp: 2,
				},
			}),
		];
		expect(lastContentRowIndex(rows)).toBe(0);
	});

	test("全部是 custom 系统提示行返回 -1", () => {
		const rows = [
			row({
				message: {
					type: "custom_message",
					customType: "compaction_status",
					content: "压缩中",
					timestamp: 3,
				},
			}),
		];
		expect(lastContentRowIndex(rows)).toBe(-1);
	});

	test("custom 行夹在中间，仍返回最后一条真实内容", () => {
		const rows = [
			row({}),
			row({
				message: {
					type: "custom",
					customType: "extension_notify",
					content: "中间提示",
					timestamp: 4,
				},
			}),
			row({}),
		];
		expect(lastContentRowIndex(rows)).toBe(2);
	});
});


// 行高估算纯函数单元测试：
// 虚拟列表对未测量行按默认高度估算（defaultItemHeight=120），但真实行高差异极大
// （短消息 77~107px、长回答可达数千 px）。往上滚动时未测量行逐个被真实测量，
// 内容总高度反复重算 → 右侧滚动条滑块尺寸跳变（抖动）。heightEstimates 给每行
// 一个贴近真实的估算，把总高度从第一次渲染就固定在接近真实的量级。
describe("estimateRowHeight", () => {
	function vrow(messageOver: Record<string, unknown> = {}): VirtuosoRow {
		return {
			kind: "message",
			key: "k",
			index: 0,
			row: row({ message: message(messageOver) }),
		};
	}

	test("user 短消息：估算落在真实短消息行高量级（实测约 77px），不是默认 120", () => {
		const h = estimateRowHeight(
			vrow({
				role: "user",
				content: [
					{
						type: "text",
						text: "这是第 1 个用户问题，用于测试发送消息后的自动滚动定位。",
					},
				],
			}),
		);
		expect(h).toBeGreaterThanOrEqual(50);
		expect(h).toBeLessThanOrEqual(140);
	});

	test("assistant 短消息：估算接近真实（实测约 107px）", () => {
		const h = estimateRowHeight(
			vrow({
				role: "assistant",
				content: [
					{
						type: "text",
						text: "回答 1：这是一段较长的助手回复正文，确保整体内容高度显著超过浏览器视口。",
					},
				],
			}),
		);
		expect(h).toBeGreaterThanOrEqual(60);
		expect(h).toBeLessThanOrEqual(180);
	});

	test("长文本消息：估算随内容增长，远大于默认行高", () => {
		const text = Array.from(
			{ length: 600 },
			(_, i) => `第 ${i + 1} 段：这是一段用于撑高消息高度的占位文字，本身没有实际含义。`,
		).join("\n\n");
		const h = estimateRowHeight(
			vrow({ role: "user", content: [{ type: "text", text }] }),
		);
		// 600 段、每段至少占一行（约 24px/行），估算必须达到千级，不能被当成短行
		expect(h).toBeGreaterThan(6000);
	});

	test("文本越长估算越高（单调性）", () => {
		const short = estimateRowHeight(
			vrow({ content: [{ type: "text", text: "短" }] }),
		);
		const long = estimateRowHeight(
			vrow({ content: [{ type: "text", text: "长".repeat(2000) }] }),
		);
		expect(long).toBeGreaterThan(short);
	});

	test("custom 系统提示行：固定小高度", () => {
		const h = estimateRowHeight({
			kind: "message",
			key: "k",
			index: 0,
			row: row({
				message: {
					type: "custom",
					customType: "extension_notify",
					content: "lens-toggle 已执行",
					timestamp: 1,
				},
			}),
		} as VirtuosoRow);
		expect(h).toBeGreaterThan(20);
		expect(h).toBeLessThan(100);
	});

	test("工具调用块：折叠态只计一行 TurnSummary，不随调用数量增长", () => {
		// 历史轮默认折叠成「本轮过程 · N 个步骤」一行，thinking/toolCall 全部隐藏。
		// 旧公式按每个调用 +56px 算，真实长会话一行 160 个过程块被估成 9911px（实际 1000px），
		// 上滚时总高骤减→浏览器把 scrollTop 钳到底部（「往上滚自动贴底」）。
		const text = { type: "text", text: "ok" };
		const noTool = estimateRowHeight(vrow({ content: [text] }));
		const one = estimateRowHeight(
			vrow({
				content: [text, { type: "toolCall", id: "t1", name: "bash", arguments: {} }],
			}),
		);
		const many = estimateRowHeight(
			vrow({
				content: [
					text,
					...Array.from({ length: 30 }, (_, i) => ({
						type: "toolCall",
						id: `t${i}`,
						name: "bash",
						arguments: {},
					})),
				],
			}),
		);
		// 带过程 = 正文 + 一行折叠摘要
		expect(one).toBeGreaterThan(noTool);
		// 折叠后行高与调用数量无关（1 个与 30 个一致）
		expect(many).toBe(one);
	});

	test("streaming 占位行：按已到达内容估算，短内容不低于默认行高", () => {
		const h = estimateRowHeight({
			kind: "streaming",
			key: "streaming:1",
			streaming: {
				agentName: "agent",
				message: message({
					role: "assistant",
					content: [{ type: "text", text: "正在输出" }],
				}),
			},
		} as any);
		expect(h).toBeGreaterThanOrEqual(60);
		expect(h).toBeLessThan(300);
	});

	test("空内容行估算为正数（0 会让初始 sizeTree 塌缩）", () => {
		const h = estimateRowHeight(vrow({ content: [] }));
		expect(h).toBeGreaterThan(0);
	});
});
