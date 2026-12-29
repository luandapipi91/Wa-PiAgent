// Windows「系统模式」主题（SystemUsesLightTheme）读取。纯解析 + 可注入 execFile 便于单测。
//
// 为什么不用 Electron 的 nativeTheme.shouldUseDarkColorsForSystemIntegratedUI：
// - 首次原生主题更新前它回退成 shouldUseDarkColors（跟的是「应用模式」），启动就可能读错；
// - Electron 39–44 在 updated 之后它会返回错误/颠倒/过期的值（electron#52308，43.1.0 复现，open）；
// - Electron 45 起 themeSource 被设成 light/dark 时 OS 切换不再发 updated（PR #54595）。
// 直接用系统自带 reg.exe 读注册表：SystemUsesLightTheme 是 DWORD，0=深色，1=浅色。
const { execFile } = require("node:child_process");

// Windows 主题变更广播消息号：WM_SETTINGCHANGE（lParam="ImmersiveColorSet"）与 WM_THEMECHANGED
const WM_SETTINGCHANGE = 0x001a;
const WM_THEMECHANGED = 0x001d;

const THEME_REG_KEY =
	"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";

/** 解析 `reg query ... /v SystemUsesLightTheme` 输出：0x0 → dark、0x1 → light，其余 null */
function parseSystemThemeRegOutput(output) {
	if (typeof output !== "string") return null;
	const m = output.match(/SystemUsesLightTheme\s+REG_DWORD\s+0x([01])\b/i);
	if (!m) return null;
	return m[1] === "0" ? "dark" : "light";
}

/** 读 Windows 系统模式主题；失败返回 null（调用方保持现状，不瞎猜） */
function readWindowsSystemTheme(execFileImpl = execFile) {
	return new Promise((resolve) => {
		let done = false;
		let guard = null;
		const finish = (value) => {
			if (done) return;
			done = true;
			if (guard) clearTimeout(guard);
			resolve(value);
		};
		// 兜底超时：测试 mock / 异常环境回调可能永不触发
		guard = setTimeout(() => finish(null), 3000);
		try {
			execFileImpl(
				"reg",
				["query", THEME_REG_KEY, "/v", "SystemUsesLightTheme"],
				{ timeout: 3000, windowsHide: true },
				(err, stdout) =>
					finish(err ? null : parseSystemThemeRegOutput(String(stdout))),
			);
		} catch {
			finish(null);
		}
	});
}

module.exports = {
	THEME_REG_KEY,
	WM_SETTINGCHANGE,
	WM_THEMECHANGED,
	parseSystemThemeRegOutput,
	readWindowsSystemTheme,
};
