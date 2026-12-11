// 侧栏会话定位请求：打开会话（命令面板/侧栏共用入口）时，通知项目列表展开目标项目、
// 滚动到该会话行并保持高亮。仿 explorer-reveal：nonce 让同一会话的重复定位也能
// 触发订阅方（对象引用虽变，语义上仍是新请求）。
import { create } from "zustand";

interface RevealRequest {
	sessionId: string;
	nonce: number;
}

interface SidebarRevealState {
	/** 待处理的定位请求；消费方（ProjectList）处理后置 null */
	reveal: RevealRequest | null;
	/** 请求定位到 sessionId（nonce 单调自增，重复定位同一会话也能触发） */
	revealSession: (sessionId: string) => void;
	/** 清除待处理请求 */
	clear: () => void;
}

// clear 会把 reveal 置空，nonce 用模块级计数保证跨请求单调递增
let nonceSeq = 0;

export const useSidebarRevealStore = create<SidebarRevealState>((set) => ({
	reveal: null,
	revealSession: (sessionId) => set({ reveal: { sessionId, nonce: ++nonceSeq } }),
	clear: () => set({ reveal: null }),
}));
