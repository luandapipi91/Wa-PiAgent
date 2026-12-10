// 官网下载链接解析（index.html / index.en.html 共用）。
//
// 背景：双架构 mac 产物（WaPi-Setup-<ver>-x64.dmg / -arm64.dmg）在 latest-mac.yml 里
// x64 排在前面。旧逻辑取「第一个 .dmg」→ Apple Silicon 用户被引导下载 x64 包，
// 在 M 系列上走 Rosetta 全应用转译（体感超级卡顿）。
//
// 策略：
//   1) Chromium 系用 userAgentData.getHighEntropyValues(["architecture"]) 探测 arm/x86；
//   2) Safari 探测不到（UA 永远显示 Intel Mac OS X）→ 主按钮给 x64（Intel 上 arm64 包
//      完全无法运行，反过来只是慢），同时页面常显「Apple Silicon 版 / Intel 版」两个
//      显式链接兜底；
//   3) 清单不可达时保留页面原有的 GitHub Releases 兜底链接。
(function (root, factory) {
	if (typeof module === "object" && module.exports) {
		module.exports = factory();
	} else {
		root.WaPiDownloadLinks = factory();
	}
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
	/** 从 yml 里提取 files[].url（保持原顺序；只认 `- url: xxx` 行） */
	function extractFileUrls(yml) {
		var matches = String(yml || "").match(/^\s*-\s*url:\s*(\S+)\s*$/gm) || [];
		return matches.map(function (line) {
			return line.replace(/^\s*-\s*url:\s*/, "").trim();
		});
	}

	/** 按目标架构挑 mac dmg；旧版单架构清单（无后缀）兜底给唯一 dmg */
	function pickMacDmg(urls, arch) {
		var prefer = arch === "arm64" ? "-arm64.dmg" : "-x64.dmg";
		for (var i = 0; i < urls.length; i++) {
			if (urls[i].slice(-prefer.length) === prefer) return urls[i];
		}
		for (var j = 0; j < urls.length; j++) {
			if (urls[j].slice(-4) === ".dmg") return urls[j];
		}
		return null;
	}

	/** Windows 安装包 */
	function pickWindowsExe(urls) {
		for (var i = 0; i < urls.length; i++) {
			if (urls[i].slice(-4) === ".exe") return urls[i];
		}
		return null;
	}

	/**
	 * 决策：主按钮目标 + mac 双架构备选。
	 * arch: "arm64" | "x64" | null（探测不到）
	 */
	function resolveDownload(input) {
		var macUrls = input.macUrls || [];
		var winUrls = input.winUrls || [];
		var macAlternatives = {};
		if (input.isMac) {
			macAlternatives = {
				arm64: pickMacDmg(macUrls, "arm64"),
				x64: pickMacDmg(macUrls, "x64"),
			};
			return {
				primary: pickMacDmg(macUrls, input.arch || "x64"),
				macAlternatives: macAlternatives,
			};
		}
		return { primary: pickWindowsExe(winUrls), macAlternatives: {} };
	}

	function isMacUA(ua) {
		return /Mac|iPhone|iPad/i.test(ua || "");
	}

	/** Chromium 系芯片探测（Safari 无此 API → null） */
	function detectMacArch() {
		try {
			var uaData = navigator.userAgentData;
			if (uaData && uaData.getHighEntropyValues) {
				return uaData
					.getHighEntropyValues(["architecture"])
					.then(function (v) {
						if (v.architecture === "arm") return "arm64";
						if (v.architecture === "x86") return "x64";
						return null;
					})
					.catch(function () {
						return null;
					});
			}
		} catch (e) {
			/* ignore */
		}
		return Promise.resolve(null);
	}

	function absolute(url, base) {
		if (!url) return null;
		try {
			return new URL(url, base).href;
		} catch (e) {
			return url;
		}
	}

	function fetchText(url) {
		return fetch(url)
			.then(function (r) {
				if (!r.ok) throw new Error("HTTP " + r.status);
				return r.text();
			})
			.catch(function () {
				return "";
			});
	}

	/** 浏览器接线：拉两个清单 → 绑定主按钮与 mac 双架构链接 */
	function mount(options) {
		var opts = options || {};
		var feedBase = opts.feedBase || "https://oss.wapiagent.top/releases/";
		var doc = opts.document || document;
		var isMac = isMacUA(
			opts.userAgent !== undefined ? opts.userAgent : navigator.userAgent,
		);

		// arch 可由调用方显式指定（测试/调试用）；否则按浏览器能力探测
		var archPromise = opts.arch
			? Promise.resolve(opts.arch)
			: isMac
				? detectMacArch()
				: Promise.resolve(null);

		return Promise.all([
			fetchText(feedBase + "latest-mac.yml"),
			fetchText(feedBase + "latest.yml"),
			archPromise,
		]).then(function (results) {
			var macYml = results[0];
			var winYml = results[1];
			var arch = results[2];
			var decision = resolveDownload({
				isMac: isMac,
				arch: arch,
				macUrls: extractFileUrls(macYml),
				winUrls: extractFileUrls(winYml),
			});
			var version = (
				(macYml.match(/^version:\s*(\S+)\s*$/m) ||
					winYml.match(/^version:\s*(\S+)\s*$/m) ||
					[])[1] ||
				""
			);

			var primary = absolute(decision.primary, feedBase);
			if (primary) {
				doc.querySelectorAll("a[data-dl]").forEach(function (a) {
					a.setAttribute("href", primary);
					if (version) a.setAttribute("title", "v" + version);
					a.removeAttribute("target");
				});
			}

			// mac 双架构显式链接：只在 mac 访客展示（探测不到架构时这里是唯一正确入口）
			if (isMac && decision.macAlternatives) {
				doc.querySelectorAll("[data-mac-alt]").forEach(function (el) {
					el.hidden = false;
				});
				doc.querySelectorAll("[data-dl-arch]").forEach(function (a) {
					var want = a.getAttribute("data-dl-arch");
					var href = absolute(decision.macAlternatives[want], feedBase);
					if (href) a.setAttribute("href", href);
				});
			}
			return decision;
		});
	}

	return {
		extractFileUrls: extractFileUrls,
		pickMacDmg: pickMacDmg,
		pickWindowsExe: pickWindowsExe,
		resolveDownload: resolveDownload,
		isMacUA: isMacUA,
		mount: mount,
	};
});
