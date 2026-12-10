// 官网下载链接解析测试（download-links.js 的纯函数）。
//
// 背景：官网下载按钮此前取 latest-mac.yml 里「第一个 .dmg」；双架构产物里 x64 排在
// 前面，Apple Silicon 用户会被引导下载 x64 包（Rosetta 转译，体感卡顿）。改为按
// 访问者芯片选对应 dmg，并始终提供双架构显式链接兜底（Safari 无法探测架构）。
import { test, expect } from "bun:test";
import {
	extractFileUrls,
	pickMacDmg,
	pickWindowsExe,
	resolveDownload,
} from "../website/download-links.js";

const MAC_YML = `version: 0.12.6
files:
  - url: WaPi-Setup-0.12.6-x64.zip
    sha512: X1
    size: 1
  - url: WaPi-Setup-0.12.6-arm64.zip
    sha512: X2
    size: 2
  - url: WaPi-Setup-0.12.6-x64.dmg
    sha512: X3
    size: 3
  - url: WaPi-Setup-0.12.6-arm64.dmg
    sha512: X4
    size: 4
path: WaPi-Setup-0.12.6-x64.zip
sha512: X1
`;

const WIN_YML = `version: 0.12.6
files:
  - url: WaPi-Setup-0.12.6.exe
    sha512: W1
    size: 9
path: WaPi-Setup-0.12.6.exe
sha512: W1
`;

test("extractFileUrls: 解析双架构清单的 files[].url（保持原顺序）", () => {
	expect(extractFileUrls(MAC_YML)).toEqual([
		"WaPi-Setup-0.12.6-x64.zip",
		"WaPi-Setup-0.12.6-arm64.zip",
		"WaPi-Setup-0.12.6-x64.dmg",
		"WaPi-Setup-0.12.6-arm64.dmg",
	]);
	expect(extractFileUrls(WIN_YML)).toEqual(["WaPi-Setup-0.12.6.exe"]);
	expect(extractFileUrls("")).toEqual([]);
});

test("pickMacDmg: 按目标架构精确选 dmg（不再取第一个）", () => {
	const urls = extractFileUrls(MAC_YML);
	expect(pickMacDmg(urls, "arm64")).toBe("WaPi-Setup-0.12.6-arm64.dmg");
	expect(pickMacDmg(urls, "x64")).toBe("WaPi-Setup-0.12.6-x64.dmg");
});

test("pickMacDmg: 旧版单架构清单（无 -x64/-arm64 后缀）兜底给同一个 dmg", () => {
	const urls = ["WaPi-Setup-0.10.0.dmg", "WaPi-Setup-0.10.0.zip"];
	expect(pickMacDmg(urls, "x64")).toBe("WaPi-Setup-0.10.0.dmg");
	expect(pickMacDmg(urls, "arm64")).toBe("WaPi-Setup-0.10.0.dmg");
});

test("pickWindowsExe: 只取 .exe（忽略 dmg/zip/blockmap）", () => {
	expect(pickWindowsExe(extractFileUrls(WIN_YML))).toBe("WaPi-Setup-0.12.6.exe");
	expect(pickWindowsExe(["a.dmg", "b.zip"])).toBe(null);
});

test("resolveDownload: Mac+arm64 → arm64 dmg；Mac 架构未知 → x64 dmg（兼容 Intel）且给双架构备选", () => {
	const macUrls = extractFileUrls(MAC_YML);
	const winUrls = extractFileUrls(WIN_YML);

	const arm = resolveDownload({ isMac: true, arch: "arm64", macUrls, winUrls });
	expect(arm.primary).toBe("WaPi-Setup-0.12.6-arm64.dmg");
	expect(arm.macAlternatives).toEqual({
		arm64: "WaPi-Setup-0.12.6-arm64.dmg",
		x64: "WaPi-Setup-0.12.6-x64.dmg",
	});

	const unknown = resolveDownload({ isMac: true, arch: null, macUrls, winUrls });
	// 未知架构默认给 x64：Intel 上 arm64 包完全无法运行，x64 在 arm 上只是慢，可退而求其次
	expect(unknown.primary).toBe("WaPi-Setup-0.12.6-x64.dmg");
	expect(unknown.macAlternatives.arm64).toBe("WaPi-Setup-0.12.6-arm64.dmg");

	const win = resolveDownload({ isMac: false, arch: null, macUrls, winUrls });
	expect(win.primary).toBe("WaPi-Setup-0.12.6.exe");
	expect(win.macAlternatives).toEqual({});
});

test("resolveDownload: 清单缺失/为空时 primary=null（页面保留 GitHub Releases 兜底）", () => {
	expect(
		resolveDownload({ isMac: true, arch: "arm64", macUrls: [], winUrls: [] })
			.primary,
	).toBe(null);
	expect(
		resolveDownload({ isMac: false, arch: null, macUrls: [], winUrls: [] })
			.primary,
	).toBe(null);
});
