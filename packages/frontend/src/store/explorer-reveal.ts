// 文件树定位请求：命令面板回车打开文件时，通知「项目文件」面板展开祖先目录并选中该行。
// nonce 让同一路径的重复定位也能触发订阅方（对象引用虽变，语义上仍是新请求）。
import { create } from "zustand";

interface RevealRequest {
	path: string;
	nonce: number;
}

interface ExplorerRevealState {
	/** 待处理的定位请求；面板处理后置 null */
	reveal: RevealRequest | null;
	/** 请求定位到 path（nonce 单调自增，重复定位同一路径也能触发） */
	revealPath: (path: string) => void;
	/** 清除待处理请求 */
	clear: () => void;
}

// clear 会把 reveal 置空，nonce 用模块级计数保证跨请求单调递增
let nonceSeq = 0;

export const useExplorerRevealStore = create<ExplorerRevealState>((set) => ({
	reveal: null,
	revealPath: (path) => set({ reveal: { path, nonce: ++nonceSeq } }),
	clear: () => set({ reveal: null }),
}));
