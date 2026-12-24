// index.html 启动骨架断言：预览窗口改为「立即 show + 骨架兜白屏」策略后，
// bundle（2.5MB 主包）就绪前用户必须看到品牌骨架而非纯白/黑屏。
// 样式必须内联（此时 dist CSS 尚未加载），骨架 DOM 必须在 #root 内（React 挂载时替换）。
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const html = () => readFileSync(join(import.meta.dir, "index.html"), "utf8");

test("index.html：#root 内含启动骨架（bundle 未加载时非白屏）", () => {
	const src = html();
	expect(src).toContain('id="root-loading"');
	// 骨架在 #root 内部：React createRoot().render() 挂载时替换整个容器内容，无需手动清理
	const root = src.slice(src.indexOf('<div id="root">'), src.indexOf("</body>"));
	expect(root).toContain("root-loading");
});

test("index.html：骨架样式内联在 head，不依赖外部 CSS（dist 样式尚未加载）", () => {
	const src = html();
	const head = src.slice(0, src.indexOf("</head>"));
	expect(head).toContain("<style>");
	expect(head).toContain("#root-loading");
	// 内联动画与品牌主色（与 styles.css 默认主题 --brand 一致）
	expect(head).toContain("@keyframes lgbar");
	expect(head).toContain("#4ba26f");
	// 背景与主窗口 CANVAS_BG 一致，show 瞬间到骨架渲染之间无色差闪烁
	expect(head).toContain("#f5f5f7");
});

test("index.html：骨架内含呱呱青蛙 SVG（形象与桌宠 pet.html 同源）", () => {
	const src = html();
	const pet = readFileSync(
		join(import.meta.dirname, "..", "desktop", "src", "assets", "pet.html"),
		"utf8",
	);
	expect(src).toContain('id="gua"');
	// 关键配色与桌宠 frogSvg() 一致（身体/肚皮/脚/腮红）
	for (const c of ["#7ccb5e", "#d8f3c1", "#5aab41", "#f4a8b0"]) {
		expect(src).toContain(c);
		expect(pet).toContain(c);
	}
	// 四种动作 class + 随机切换脚本（bundle 前执行，失败降级默认眨眼）
	for (const a of ["gua-blink", "gua-look", "gua-happy", "gua-sleep"]) {
		expect(src).toContain(a);
	}
	expect(src).toContain("Math.random()");
});

test("index.html：应用入口 script 仍为 main.tsx module（骨架不改变加载链路）", () => {
	const src = html();
	expect(src).toContain('<script type="module" src="/src/main.tsx"></script>');
});
