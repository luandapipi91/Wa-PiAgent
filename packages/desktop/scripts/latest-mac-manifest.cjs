// 构建收尾：按实际产物文件校准 latest-mac.yml 的 sha512/size。
//
// 为什么必须放在 build.ts 收尾（electron-builder 子进程退出后）：
//   ① afterAllArtifactBuild 钩子里虽然更新过一次 yml，但 electron-builder 会在钩子之后
//      （PublishManager 收尾）再写一次 latest-mac.yml，把钩子的更新覆盖掉；
//   ② 钩子里对 zip 做了 ditto 重打包（保留 framework 符号链接），zip 字节已变。
//   → 最终清单不校准就会与实际文件不符，electron-updater 下载校验失败（mac OTA 断更）。
//   Windows 侧同理（verifyWindowsRelease），两侧都必须在构建收尾以文件实际值为准。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { rewriteLatestMacYml } = require("./after-all-artifact-build.cjs");

/**
 * 读 latest-mac.yml，对清单里每个 url 找到实际文件并重算 sha512/size，写回。
 * - 文件缺失的条目原样保留（不删条目，避免清单结构变化导致 updater 行为异常）；
 * - 无 yml / 无任何可校准文件 → updated: false，不写文件。
 */
function syncMacManifest(releaseDir) {
	const ymlPath = path.join(releaseDir, "latest-mac.yml");
	if (!fs.existsSync(ymlPath)) return { updated: false, reason: "no-yml" };

	const yml = fs.readFileSync(ymlPath, "utf8");
	const urls = [...yml.matchAll(/^\s*(?:-\s*)?url:\s*(\S+)/gm)].map(
		(m) => m[1],
	);
	const entries = [];
	for (const file of urls) {
		const p = path.join(releaseDir, file);
		if (!fs.existsSync(p)) continue;
		const buf = fs.readFileSync(p);
		entries.push({
			file,
			sha512: crypto.createHash("sha512").update(buf).digest("base64"),
			size: buf.length,
		});
	}
	if (entries.length === 0) return { updated: false, reason: "no-files" };

	fs.writeFileSync(ymlPath, rewriteLatestMacYml(yml, entries));
	return { updated: true, files: entries.map((e) => e.file) };
}

module.exports = { syncMacManifest };
