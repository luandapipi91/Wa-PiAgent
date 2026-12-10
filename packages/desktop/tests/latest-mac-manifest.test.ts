// latest-mac-manifest：构建收尾按实际产物校准 latest-mac.yml 的 sha512/size。
//
// 为什么必须做：afterAllArtifactBuild 钩子里更新过一次 yml，但 electron-builder 会在
// 钩子之后（PublishManager 收尾）再写一次 latest-mac.yml，覆盖掉钩子的更新；而 zip 在
// 钩子里被 ditto 重打包过（字节已变）→ 最终清单里的 zip sha512/size 与实际文件不符，
// electron-updater 下载校验必失败（mac OTA 断更）。Windows 侧同理放在 build.ts 收尾做
// （见 verifyWinReleaseGate），这里保持一致。
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const { syncMacManifest } = require("../scripts/latest-mac-manifest.cjs");

function sha512(buf: Buffer) {
	return createHash("sha512").update(buf).digest("base64");
}

test("syncMacManifest: 两个 arch 的 zip/dmg 按实际文件重算，覆盖错误清单值", () => {
	const dir = mkdtempSync(join(tmpdir(), "latest-mac-"));
	try {
		const files = {
			"WaPi-Setup-0.12.6-x64.zip": Buffer.from("x64-zip-payload"),
			"WaPi-Setup-0.12.6-arm64.zip": Buffer.from("arm64-zip-payload-longer"),
			"WaPi-Setup-0.12.6-x64.dmg": Buffer.from("x64-dmg"),
			"WaPi-Setup-0.12.6-arm64.dmg": Buffer.from("arm64-dmg"),
		};
		for (const [name, buf] of Object.entries(files))
			writeFileSync(join(dir, name), buf);

		const yml = [
			"version: 0.12.6",
			"files:",
			"  - url: WaPi-Setup-0.12.6-x64.zip",
			"    sha512: WRONG_X64",
			"    size: 1",
			"  - url: WaPi-Setup-0.12.6-arm64.zip",
			"    sha512: WRONG_ARM",
			"    size: 2",
			"  - url: WaPi-Setup-0.12.6-x64.dmg",
			"    sha512: WRONG_X64_DMG",
			"    size: 3",
			"  - url: WaPi-Setup-0.12.6-arm64.dmg",
			"    sha512: WRONG_ARM_DMG",
			"    size: 4",
			"path: WaPi-Setup-0.12.6-x64.zip",
			"sha512: WRONG_X64",
			"releaseDate: '2026-12-10T00:00:00.000Z'",
		].join("\n");
		writeFileSync(join(dir, "latest-mac.yml"), yml);

		const r = syncMacManifest(dir);
		expect(r.updated).toBe(true);
		const out = readFileSync(join(dir, "latest-mac.yml"), "utf8");

		// 每个文件的实际 sha512/size 都写回，且互不串
		for (const [name, buf] of Object.entries(files)) {
			expect(out).toContain(`url: ${name}`);
			expect(out).toContain(sha512(buf));
		}
		expect(out).toMatch(
			/url: WaPi-Setup-0\.12\.6-x64\.zip\n\s+sha512: .+\n\s+size: 15/,
		);
		expect(out).toMatch(
			/url: WaPi-Setup-0\.12\.6-arm64\.zip\n\s+sha512: .+\n\s+size: 24/,
		);
		// 顶部 path 指向 x64.zip → 同步为实际哈希
		expect(out).toContain(`path: WaPi-Setup-0.12.6-x64.zip\nsha512: ${sha512(files["WaPi-Setup-0.12.6-x64.zip"])}`);
		expect(out).not.toContain("WRONG_");
		expect(out).toContain("releaseDate: '2026-12-10T00:00:00.000Z'");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("syncMacManifest: 无 latest-mac.yml / 清单指向的文件缺失 → 不写、不抛", () => {
	const dir = mkdtempSync(join(tmpdir(), "latest-mac-empty-"));
	try {
		expect(syncMacManifest(dir)).toEqual({ updated: false, reason: "no-yml" });
		writeFileSync(
			join(dir, "latest-mac.yml"),
			"version: 0.1.0\nfiles:\n  - url: missing.zip\n    sha512: X\n    size: 1\n",
		);
		expect(syncMacManifest(dir)).toEqual({ updated: false, reason: "no-files" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("syncMacManifest: 单文件不存在时跳过该条，其余照常校准", () => {
	const dir = mkdtempSync(join(tmpdir(), "latest-mac-partial-"));
	try {
		writeFileSync(join(dir, "ok.zip"), Buffer.from("ok"));
		writeFileSync(
			join(dir, "latest-mac.yml"),
			"files:\n  - url: ok.zip\n    sha512: OLD\n    size: 1\n  - url: gone.zip\n    sha512: OLD2\n    size: 2\n",
		);
		const r = syncMacManifest(dir);
		expect(r.updated).toBe(true);
		const out = readFileSync(join(dir, "latest-mac.yml"), "utf8");
		expect(out).toContain(sha512(Buffer.from("ok")));
		expect(out).toContain("gone.zip"); // 缺失文件保留原条目（不删除，避免清单结构变化）
		expect(out).toContain("OLD2");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
