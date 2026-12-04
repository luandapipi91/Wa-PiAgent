/**
 * 全局 SVG 图标库：替代原 emoji/符号图标。
 * 风格统一对齐主题：24 viewBox、fill none、stroke currentColor、1.6 线宽、圆角端点，
 * 颜色全部继承上下文（currentColor），由调用方 CSS 控制主题色。
 * 实心类（dot/circle 勾选态等）在各自 path 上单独 fill="currentColor"。
 */
import type { ReactNode } from "react";

const S = { fill: "none", stroke: "currentColor" } as const;
const F = { fill: "currentColor", stroke: "none" } as const;

const ICONS = {
	// ── 文件/目录 ──
	folder: (
		<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
	),
	"folder-open": (
		<>
			<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2" />
			<path d="M3 11h15.5a2 2 0 0 1 1.9 2.6l-1.6 4.8a2 2 0 0 1-1.9 1.4H5a2 2 0 0 1-2-2V11z" />
		</>
	),
	file: (
		<>
			<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z" />
			<path d="M14 3v5h5" />
		</>
	),
	home: (
		<>
			<path d="M3 11l9-8 9 8" />
			<path d="M5 10v9a1 1 0 0 0 1 1h4v-5h4v5h4a1 1 0 0 0 1-1v-9" />
		</>
	),
	// ── 状态/提示 ──
	lock: (
		<>
			<rect x="5" y="10.5" width="14" height="9.5" rx="2" />
			<path d="M8 10.5V7a4 4 0 0 1 8 0v3.5" />
		</>
	),
	warning: (
		<>
			<path d="M12 4L2.5 20h19L12 4z" />
			<path d="M12 10v4" />
			<circle cx="12" cy="17" r="0.6" {...F} />
		</>
	),
	lightbulb: (
		<>
			<path d="M9 18h6" />
			<path d="M10 21h4" />
			<path d="M12 3a6 6 0 0 0-3.3 11c.8.6 1.3 1.3 1.3 2.2V16h4v-.2c0-.9.5-1.6 1.3-2.2A6 6 0 0 0 12 3z" />
		</>
	),
	hourglass: (
		<>
			<path d="M6 3h12" />
			<path d="M6 21h12" />
			<path d="M7 3c0 4 3.4 5.4 5 6-1.6.6-5 2-5 6" />
			<path d="M17 3c0 4-3.4 5.4-5 6 1.6.6 5 2 5 6" />
		</>
	),
	question: (
		<>
			<circle cx="12" cy="12" r="8.5" />
			<path d="M9.2 9a2.8 2.8 0 0 1 5.4 1c0 1.6-2.4 2-2.4 3.2" />
			<circle cx="12" cy="16.8" r="0.7" {...F} />
		</>
	),
	dot: <circle cx="12" cy="12" r="5.5" {...F} />,
	circle: <circle cx="12" cy="12" r="7" />,
	// ── 勾选/表单 ──
	check: <path d="M4 12.5l5 5L20 6.5" />,
	x: (
		<>
			<path d="M5 5l14 14" />
			<path d="M19 5L5 19" />
		</>
	),
	"checkbox-checked": (
		<>
			<rect x="4" y="4" width="16" height="16" rx="2.5" />
			<path d="M8 12.5l2.8 2.8L16.5 9" />
		</>
	),
	checkbox: <rect x="4" y="4" width="16" height="16" rx="2.5" />,
	"radio-checked": (
		<>
			<circle cx="12" cy="12" r="7" />
			<circle cx="12" cy="12" r="3" {...F} />
		</>
	),
	radio: <circle cx="12" cy="12" r="7" />,
	// ── 箭头/折叠 ──
	"chevron-down": <path d="M6 9.5l6 6 6-6" />,
	"chevron-left": <path d="M14.5 6l-6 6 6 6" />,
	"chevron-right": <path d="M9.5 6l6 6-6 6" />,
	"arrow-up": (
		<>
			<path d="M12 19V5" />
			<path d="M5.5 11.5L12 5l6.5 6.5" />
		</>
	),
	"arrow-down": (
		<>
			<path d="M12 5v14" />
			<path d="M5.5 12.5L12 19l6.5-6.5" />
		</>
	),
	"upload-arrow": (
		<>
			<path d="M12 16V4" />
			<path d="M6 9.5L12 4l6 5.5" />
			<path d="M4 20h16" />
		</>
	),
	"download-arrow": (
		<>
			<path d="M12 8v12" />
			<path d="M6 14.5L12 20l6-5.5" />
			<path d="M4 4h16" />
		</>
	),
	// ── 操作 ──
	copy: (
		<>
			<rect x="9" y="9" width="11" height="11" rx="2" />
			<path d="M15 5.5A2.5 2.5 0 0 0 12.5 3h-7A2.5 2.5 0 0 0 3 5.5v7A2.5 2.5 0 0 0 5.5 15" />
		</>
	),
	refresh: (
		<>
			<path d="M20 11.5A8 8 0 1 0 18.4 16" />
			<path d="M20 5v6.5h-6.5" />
		</>
	),
	reply: (
		<>
			<path d="M9 14l-5-5 5-5" />
			<path d="M4 9h9a7 7 0 0 1 7 7v3" />
		</>
	),
	share: (
		<>
			<path d="M12 15V3" />
			<path d="M6.5 7.5L12 2l5.5 5.5" />
			<path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" />
		</>
	),
	code: (
		<>
			<polyline points="16 18 22 12 16 6" />
			<polyline points="8 6 2 12 8 18" />
		</>
	),
	edit: (
		<>
			<path d="M14.5 5.5l4 4L8 20H4v-4L14.5 5.5z" />
			<path d="M12.5 7.5l4 4" />
		</>
	),
	trash: (
		<>
			<path d="M4 7h16" />
			<path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
			<path d="M6 7l1 13a1 1 0 0 0 1 .9h8a1 1 0 0 0 1-.9L18 7" />
			<path d="M10 11v6M14 11v6" />
		</>
	),
	eye: (
		<>
			<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
			<circle cx="12" cy="12" r="3" />
		</>
	),
	search: (
		<>
			<circle cx="11" cy="11" r="6.5" />
			<path d="M16 16l4.5 4.5" />
		</>
	),
	settings: (
		<>
			<circle cx="12" cy="12" r="3" />
			<path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M18.5 5.5l-1.7 1.7M7.2 16.8l-1.7 1.7" />
		</>
	),
	plus: (
		<>
			<path d="M12 5v14" />
			<path d="M5 12h14" />
		</>
	),
	minus: <path d="M5 12h14" />,
	// ── 业务对象 ──
	rocket: (
		<>
			<path
				d="M12 15c-1.5-1.5-2-4-1-7 1.2-3.4 4-5.5 8-6-.5 4-2.6 6.8-6 8-3 1-5.5.5-7-1l6 6z"
				transform="rotate(45 12 12)"
			/>
			<path d="M9 15c-2 .5-3.5 2-4 5 3-.5 4.5-2 5-4" />
		</>
	),
	bolt: <path d="M13 2L4.5 13.5H11l-1 8.5L18.5 10.5H12l1-8.5z" />,
	// ── 人/群 ──
	user: (
		<>
			<circle cx="12" cy="8" r="4" />
			<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
		</>
	),
	users: (
		<>
			<circle cx="9" cy="7" r="4" />
			<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
			<path d="M22 21v-2a4 4 0 0 0-3-3.87" />
			<path d="M16 3.13a4 4 0 0 1 0 7.75" />
		</>
	),
	// 派遣/委派：左侧水平箭头指向右侧小人
	delegate: (
		<>
			{/* 剪贴板层：轮廓 + 顶部夹子 + 横线，跟随工具栏文字色；下方行线逐行变短避让人形 */}
			<g data-part="clipboard">
				<rect x="4.5" y="4" width="15" height="17" rx="2" />
				<rect x="9" y="2.5" width="6" height="3.5" rx="1" />
				<path d="M8 9.5h8" />
				<path d="M8 13h6" />
				<path d="M8 16.5h4" />
			</g>
			{/* 人形层：头圆 + 肩身弧叠在右下角，主题印章红 */}
			<g data-part="person" stroke="var(--brand)">
				<circle cx="18" cy="16" r="2.5" />
				<path d="M23.5 22.5v-1a3 3 0 0 0-3-3h-1a3 3 0 0 0-3 3v1" />
			</g>
		</>
	),
	robot: (
		<>
			<rect x="5" y="9" width="14" height="10" rx="2.5" />
			<path d="M12 9V5.5" />
			<circle cx="12" cy="4" r="1.2" />
			<circle cx="9.5" cy="13.5" r="0.7" {...F} />
			<circle cx="14.5" cy="13.5" r="0.7" {...F} />
			<path d="M9.5 16.5h5" />
			<path d="M5 12H3v4h2M19 12h2v4h-2" />
		</>
	),
	wrench: (
		<path d="M14.5 6.5a4.2 4.2 0 0 0-5.6 5.6L4 17l3 3 4.9-4.9a4.2 4.2 0 0 0 5.6-5.6l-2.8 2.8-2.2-.7-.7-2.2 2.7-2.9z" />
	),
	image: (
		<>
			<rect x="3.5" y="5" width="17" height="14" rx="2" />
			<circle cx="9" cy="10" r="1.6" />
			<path d="M4.5 17.5l4.5-4.5 3 3 3.5-3.5 4 4" />
		</>
	),
	paperclip: (
		<path d="M18 11.5l-7.3 7.3a4.24 4.24 0 0 1-6-6l8-8a2.83 2.83 0 0 1 4 4l-7.3 7.3a1.41 1.41 0 0 1-2-2L14 8.5" />
	),
	mic: (
		<>
			<rect x="9" y="5" width="6" height="7" rx="3" />
			<path d="M18 9v2a6 6 0 0 1-12 0v-2" />
			<path d="M12 17V19" />
		</>
	),
	"mic-solid": (
		<>
			<rect x="9" y="5" width="6" height="7" rx="3" {...F} />
			<path d="M18 9v2a6 6 0 0 1-12 0v-2" />
			<path d="M12 17V19" />
		</>
	),
	monitor: (
		<>
			<rect x="3" y="4.5" width="18" height="12.5" rx="2" />
			<path d="M9 21h6M12 17v4" />
		</>
	),
	columns: (
		<>
			<rect x="3" y="4.5" width="18" height="15" rx="2" />
			<path d="M12 4.5v15" />
		</>
	),
	inbox: (
		<>
			<path d="M5.5 5.2L2.5 12v6a2 2 0 0 0 2 2h15a2 2 0 0 0 2-2v-6l-3-6.8a2 2 0 0 0-1.8-1.2H7.3a2 2 0 0 0-1.8 1.2z" />
			<path d="M2.5 12h5.5l2 3h4l2-3h5.5" />
		</>
	),
	smartphone: (
		<>
			<rect x="7" y="2.5" width="10" height="19" rx="2.5" />
			<path d="M10.5 18.5h3" />
		</>
	),
	pause: (
		<>
			<rect x="7" y="5" width="3.2" height="14" rx="1" {...F} />
			<rect x="13.8" y="5" width="3.2" height="14" rx="1" {...F} />
		</>
	),
	play: <path d="M8 5.5v13l10.5-6.5L8 5.5z" {...F} />,
	stop: <rect x="6.5" y="6.5" width="11" height="11" rx="1.5" {...F} />,
	camera: (
		<>
			<path d="M4 8h3.2l1.8-2.5h6L16.8 8H20a1.5 1.5 0 0 1 1.5 1.5V18a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 18V9.5A1.5 1.5 0 0 1 4 8z" />
			<circle cx="12" cy="13.5" r="3.2" />
		</>
	),
	note: (
		<>
			<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z" />
			<path d="M14 3v5h5" />
			<path d="M9 12.5h6M9 16h6" />
		</>
	),
	book: (
		<>
			<path d="M2.5 4h5.5a4 4 0 0 1 4 4v12.5a3 3 0 0 0-3-3H2.5z" />
			<path d="M21.5 4H16a4 4 0 0 0-4 4v12.5a3 3 0 0 1 3-3h6.5z" />
		</>
	),
	pin: (
		<>
			<path d="M12 21s-6.5-5.2-6.5-10.5a6.5 6.5 0 0 1 13 0C18.5 15.8 12 21 12 21z" />
			<circle cx="12" cy="10.5" r="2.2" />
		</>
	),
	brain: (
		<>
			<path d="M9.5 4.5A2.8 2.8 0 0 0 5 7a3 3 0 0 0-1.5 5.4A3 3 0 0 0 5 18a2.8 2.8 0 0 0 4.5 1.5c.5.4 1.5.5 2.5.5V6c-1 0-2-.5-2.5-1.5z" />
			<path d="M14.5 4.5A2.8 2.8 0 0 1 19 7a3 3 0 0 1 1.5 5.4A3 3 0 0 1 19 18a2.8 2.8 0 0 1-4.5 1.5c-.5.4-1.5.5-2.5.5" />
		</>
	),
	globe: (
		<>
			<circle cx="12" cy="12" r="8.5" />
			<path d="M3.5 12h17" />
			<path d="M12 3.5c2.3 2.3 3.5 5.2 3.5 8.5s-1.2 6.2-3.5 8.5c-2.3-2.3-3.5-5.2-3.5-8.5s1.2-6.2 3.5-8.5z" />
		</>
	),
	plug: (
		<>
			<path d="M9 3v5M15 3v5" />
			<path d="M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0V8z" />
			<path d="M12 17v4" />
		</>
	),
	clipboard: (
		<>
			<rect x="5.5" y="4.5" width="13" height="16" rx="2" />
			<path d="M9 4.5V3.8A1.8 1.8 0 0 1 10.8 2h2.4A1.8 1.8 0 0 1 15 3.8v.7" />
			<path d="M9 11h6M9 15h4" />
		</>
	),
	thought: (
		<>
			<path d="M4 9a4.5 4.5 0 0 1 8.7-1.5A5 5 0 0 1 20 10a3.5 3.5 0 0 1-2 6.7V17a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-.3A4.5 4.5 0 0 1 4 9z" />
			<circle cx="9" cy="12.5" r="0.6" {...F} />
			<circle cx="12.5" cy="12.5" r="0.6" {...F} />
			<circle cx="16" cy="12.5" r="0.6" {...F} />
		</>
	),
	float: (
		<>
			<rect x="3.5" y="4.5" width="12" height="9" rx="2" />
			<rect x="8.5" y="10" width="12" height="9" rx="2" />
		</>
	),
	command: (
		<path d="M9 9h6v6H9zM9 9H7.5A2.5 2.5 0 1 1 10 6.5V9zM15 9V6.5A2.5 2.5 0 1 1 16.5 9H15zM9 15H7.5A2.5 2.5 0 1 0 10 17.5V15zM15 15v2.5a2.5 2.5 0 1 0 2.5-2.5H15z" />
	),
	// 预览元素附件（inspect 语义）：虚线方框 + 点击光标
	element: (
		<>
			<rect
				x="3.5"
				y="3.5"
				width="13"
				height="13"
				rx="2"
				strokeDasharray="3 2.5"
			/>
			<path d="M13.5 13.5l7 2.8-2.9.9-.9 2.9-2.2-6.6z" {...F} />
		</>
	),
	// ── Git ──
	// 分支图标（对齐 lucide git-branch：主干竖线 + 顶部圆点 + 分出支线圆点）
	branch: (
		<>
			<circle cx="6" cy="6" r="2.5" />
			<circle cx="6" cy="18" r="2.5" />
			<circle cx="18" cy="8" r="2.5" />
			<path d="M6 8.5v7" />
			<path d="M18 10.5a7 7 0 0 1-7 7" />
		</>
	),
	// Git 图谱图标：两条泳道竖线 + 节点 + 合并斜线
	gitGraph: (
		<>
			<path d="M7 3v18" />
			<path d="M17 3v6a6 6 0 0 1-6 6" />
			<circle cx="7" cy="7" r="2.2" />
			<circle cx="7" cy="17" r="2.2" />
			<circle cx="17" cy="7" r="2.2" />
		</>
	),
	// GitHub 标记（stroke 风格，与其余图标同口径）
	github: (
		<>
			<path d="M9 19c-5 1.5-5-2.5-7-3" />
			<path d="M16 22v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22" />
		</>
	),
	download: (
		<>
			<path d="M12 4v11" />
			<path d="M7.5 11l4.5 4.5L16.5 11" />
			<path d="M5 19h14" />
		</>
	),
	"chevron-up": <path d="M6 15l6-6 6 6" />,
	// 手掌（拖动/平移）：掌指 + 拇指，stroke 风格与其余图标同口径
	hand: (
		<>
			<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12" />
			<path d="M11 12V4.5a1.5 1.5 0 0 1 3 0V12" />
			<path d="M14 12V6.5a1.5 1.5 0 0 1 3 0V14" />
			<path d="M17 13.5a1.5 1.5 0 0 1 3 0V16a6 6 0 0 1-6 6h-2.4a6 6 0 0 1-5.2-3l-2.5-4.6a1.5 1.5 0 0 1 2.6-1.5L8 15" />
		</>
	),
	// ── 智能体头像图标库 ──
	// 工程：分层图层
	layers: (
		<>
			<path d="M12 3l9 5-9 5-9-5 9-5z" />
			<path d="M3.5 12.5L12 17l8.5-4.5" />
			<path d="M3.5 16.5L12 21l8.5-4.5" />
		</>
	),
	// 工程：数据库（圆柱）
	database: (
		<>
			<ellipse cx="12" cy="5.5" rx="8" ry="3" />
			<path d="M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13" />
			<path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
		</>
	),
	// 工程：终端
	terminal: (
		<>
			<rect x="3" y="4" width="18" height="16" rx="2" />
			<path d="M7 9l3.5 3L7 15" />
			<path d="M12.5 15.5H17" />
		</>
	),
	// 工程：CPU
	cpu: (
		<>
			<rect x="6" y="6" width="12" height="12" rx="1.5" />
			<rect x="9.5" y="9.5" width="5" height="5" rx="0.8" />
			<path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" />
		</>
	),
	// 工程：软件包
	package: (
		<>
			<path d="M12 3l8.5 4.5v9L12 21l-8.5-4.5v-9L12 3z" />
			<path d="M3.8 7.8L12 12l8.2-4.2" />
			<path d="M12 12v8.5" />
		</>
	),
	// 智能与调查：地图
	map: (
		<>
			<path d="M9 4L3 6v14l6-2 6 2 6-2V4l-6 2-6-2z" />
			<path d="M9 4v14M15 6v14" />
		</>
	),
	// 智能与调查：指南针
	compass: (
		<>
			<circle cx="12" cy="12" r="8.5" />
			<path d="M15.5 8.5l-2 5-5 2 2-5 5-2z" />
		</>
	),
	// 智能与调查：拼图
	puzzle: (
		<path d="M9.5 4.5a1.8 1.8 0 0 1 3.6 0V6H16a1.5 1.5 0 0 1 1.5 1.5v2.6h1.4a1.8 1.8 0 0 1 0 3.6H17.5V19a1.5 1.5 0 0 1-1.5 1.5h-3.1V19a1.8 1.8 0 0 0-3.6 0v1.5H6A1.5 1.5 0 0 1 4.5 19v-3.1H6a1.8 1.8 0 0 0 0-3.6H4.5V7.5A1.5 1.5 0 0 1 6 6h3.5V4.5z" />
	),
	// 质量与数据：烧瓶
	flask: (
		<>
			<path d="M9.5 3h5M10.5 3v6l-5.5 9.2A1.8 1.8 0 0 0 6.5 21h11a1.8 1.8 0 0 0 1.5-2.8L13.5 9V3" />
			<path d="M7.8 14.5h8.4" />
		</>
	),
	// 质量与数据：柱状图
	"chart-bar": (
		<>
			<path d="M4 4v16h16" />
			<path d="M8.5 16v-5M13 16V8M17.5 16v-8" />
		</>
	),
	// 质量与数据：审查检索（放大镜 + 对勾）
	"scan-search": (
		<>
			<path d="M8.5 3.5H5.5a2 2 0 0 0-2 2v3M15.5 3.5h3a2 2 0 0 1 2 2v3M8.5 20.5h-3a2 2 0 0 1-2-2v-3M15.5 20.5h3a2 2 0 0 0 2-2v-3" />
			<circle cx="11.5" cy="11.5" r="3.8" />
			<path d="M14.5 14.5l3.5 3.5" />
		</>
	),
	// 质量与数据：盾牌
	shield: <path d="M12 3l7.5 3v5.5c0 4.5-3 8-7.5 9.5-4.5-1.5-7.5-5-7.5-9.5V6L12 3z" />,
	// 质量与数据：bug
	bug: (
		<>
			<rect x="8" y="7.5" width="8" height="11" rx="4" />
			<path d="M9.5 7.7a2.5 2.5 0 0 1 5 0" />
			<path d="M12 7.5V5" />
			<path d="M8 10.5H4.5M8 14.5H4.5M8 18.5l-2.5 2M16 10.5h3.5M16 14.5h3.5M16 18.5l2.5 2" />
		</>
	),
	// 质量与数据：仪表盘
	gauge: (
		<>
			<path d="M4.5 17.5a8.5 8.5 0 1 1 15 0" />
			<path d="M12 13.5l4-5" />
			<circle cx="12" cy="14.5" r="1.6" {...F} />
		</>
	),
	// 设计与协作：调色盘
	palette: (
		<>
			<path d="M12 3a9 9 0 0 0 0 18c1.5 0 2.2-.9 2.2-1.9 0-1.5-1.3-1.9-1.3-3 0-.9.8-1.6 1.9-1.6h1.7c2.5 0 4.5-2 4.5-4.6C21 6 17 3 12 3z" />
			<circle cx="7.8" cy="10.5" r="1.2" {...F} />
			<circle cx="11" cy="7.3" r="1.2" {...F} />
			<circle cx="15.5" cy="8.3" r="1.2" {...F} />
		</>
	),
	// 设计与协作：钢笔
	"pen-tool": (
		<>
			<path d="M12 19l7-7-3.5-8.5L15 7l-8 8-2 6 6-2 1-1z" />
			<circle cx="11" cy="13" r="1.6" />
			<path d="M15 7l-4 4" />
		</>
	),
	// 设计与协作：笔记书写
	"notebook-pen": (
		<>
			<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H18a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 18 20H5.5A1.5 1.5 0 0 1 4 18.5v-13z" />
			<path d="M8 4v16" />
			<path d="M12.5 9.5h4M12.5 13h2.5" />
		</>
	),
	// 设计与协作：看板
	kanban: (
		<>
			<rect x="4" y="4" width="16" height="16" rx="1.5" />
			<path d="M9.5 8v8M14.5 8v4.5" />
		</>
	),
	// 设计与协作：消息
	message: <path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-4.5 3.5V6z" />,
	// 设计与协作：日历
	calendar: (
		<>
			<rect x="4" y="5.5" width="16" height="15" rx="1.8" />
			<path d="M4 10h16M8.5 3.5v3.5M15.5 3.5v3.5" />
		</>
	),
	// 设计与协作：闪耀（默认项/亮点）
	sparkles: (
		<>
			<path d="M12 4.5l1.7 4.3 4.3 1.7-4.3 1.7L12 16.5l-1.7-4.3L6 10.5l4.3-1.7L12 4.5z" />
			<path d="M19 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z" />
			<path d="M5 16.5l.6 1.4 1.4.6-1.4.6L5 20.5l-.6-1.4-1.4-.6 1.4-.6.6-1.4z" />
		</>
	),
	// 通用：星
	star: (
		<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1.1 5.8L12 16.8l-5.3 2.8 1.1-5.8-4.3-4.1 5.9-.8L12 3.5z" />
	),
	// 通用：云
	cloud: (
		<path d="M7 18.5a4.5 4.5 0 0 1-.4-9A6 6 0 0 1 18.2 11a4 4 0 0 1-.7 7.5H7z" />
	),
} as const satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

/** 运行时（字符串）判断是否是已定义的图标名，用于 avatar="icon:xxx" 等外部输入校验 */
export function isIconName(name: string): name is IconName {
	return Object.prototype.hasOwnProperty.call(ICONS, name);
}

interface IconProps {
	name: IconName;
	/** 边长（px），默认 14；布局缩放场景可传 "1em" */
	size?: number | string;
	strokeWidth?: number;
	className?: string;
	style?: React.CSSProperties;
	testId?: string;
}

/** 全局统一 SVG 图标：颜色继承 currentColor，尺寸默认 14px */
export function Icon({
	name,
	size = 14,
	strokeWidth = 1.6,
	className,
	style,
	testId,
}: IconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={strokeWidth}
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
			style={style}
			// 标记图标名：测试与排查可据此定位具体图标（如 data-icon="delegate"）
			data-icon={name}
			data-testid={testId}
			aria-hidden="true"
		>
			{ICONS[name]}
		</svg>
	);
}

/** 内联 SVG 字符串（contenteditable chip 等 innerHTML 场景），与 Icon 同一套图形 */
export function iconSvg(name: IconName, size = 12, strokeWidth = 1.8): string {
	const node = ICONS[name] as any;
	const render = (n: any): string => {
		if (n == null || typeof n === "boolean") return "";
		if (Array.isArray(n)) return n.map(render).join("");
		if (n.type === Symbol.for("react.fragment")) return render(n.props.children);
		const p = n.props ?? {};
		const attrs = Object.entries(p)
			.filter(([k]) => k !== "children")
			.map(([k, v]) => {
				const attr =
					k === "strokeWidth"
						? "stroke-width"
						: k === "strokeDasharray"
							? "stroke-dasharray"
							: k;
				return `${attr}="${v}"`;
			})
			.join(" ");
		const inner = render(p.children);
		return inner
			? `<${n.type} ${attrs}>${inner}</${n.type}>`
			: `<${n.type} ${attrs}/>`;
	};
	return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-0.125em" aria-hidden="true">${render(node)}</svg>`;
}
