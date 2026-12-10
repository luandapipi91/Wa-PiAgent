import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listArtifacts, injectReleaseNotes, historyArtifact, orderArtifactsForUpload, releaseArtifacts } from "./publish-oss";

describe("listArtifacts", () => {
	const dir = mkdtempSync(join(tmpdir(), "r2-artifacts-"));
	beforeEach(() => {
		// targets 匹配项（Win + macOS 双架构）
		writeFileSync(join(dir, "latest.yml"), "a");
		writeFileSync(join(dir, "latest-mac.yml"), "a");
		writeFileSync(join(dir, "WaPi-Setup-1.2.3.exe"), "a");
		writeFileSync(join(dir, "WaPi-Setup-1.2.3.exe.blockmap"), "a");
		for (const arch of ["x64", "arm64"]) {
			writeFileSync(join(dir, `WaPi-Setup-1.2.3-${arch}.dmg`), "a");
			writeFileSync(join(dir, `WaPi-Setup-1.2.3-${arch}.dmg.blockmap`), "a");
			writeFileSync(join(dir, `WaPi-Setup-1.2.3-${arch}.zip`), "a");
			writeFileSync(join(dir, `WaPi-Setup-1.2.3-${arch}.zip.blockmap`), "a");
		}
		// 应被排除：无关文件 + Linux 产物（当前不走自动更新）+ 旧版单架构 mac 名（已被 -x64/-arm64 取代）
		writeFileSync(join(dir, "README.txt"), "a");
		writeFileSync(join(dir, "latest-linux.yml"), "a");
		writeFileSync(join(dir, "WaPi-Setup-1.2.3.AppImage"), "a");
		writeFileSync(join(dir, "WaPi-Setup-1.2.3.dmg"), "a");
		writeFileSync(join(dir, "WaPi-Setup-1.2.3.zip"), "a");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("两个架构的 dmg/zip 全部纳入，旧版无架构后缀的产物不纳入", () => {
		const out = listArtifacts(dir, "1.2.3");
		const keys = out.map((a) => a.key).sort();
		expect(keys).toEqual([
			"releases/WaPi-Setup-1.2.3-arm64.dmg",
			"releases/WaPi-Setup-1.2.3-arm64.dmg.blockmap",
			"releases/WaPi-Setup-1.2.3-arm64.zip",
			"releases/WaPi-Setup-1.2.3-arm64.zip.blockmap",
			"releases/WaPi-Setup-1.2.3-x64.dmg",
			"releases/WaPi-Setup-1.2.3-x64.dmg.blockmap",
			"releases/WaPi-Setup-1.2.3-x64.zip",
			"releases/WaPi-Setup-1.2.3-x64.zip.blockmap",
			"releases/WaPi-Setup-1.2.3.exe",
			"releases/WaPi-Setup-1.2.3.exe.blockmap",
			"releases/latest-mac.yml",
			"releases/latest.yml",
		]);
	});
});

describe("版本历史上传（内核代拉的数据源）", () => {
	it("historyArtifact 指向 releases/version-history.json", () => {
		const a = historyArtifact("/tmp/history.json");
		expect(a).toEqual({
			path: "/tmp/history.json",
			key: "releases/version-history.json",
		});
	});

	it("releaseArtifacts：清单同时含发布目录产物与 version-history.json", () => {
		const dir = mkdtempSync(join(tmpdir(), "r2-release-artifacts-"));
		try {
			writeFileSync(join(dir, "latest.yml"), "a");
			writeFileSync(join(dir, "WaPi-Setup-1.2.3.exe"), "a");
			const history = join(dir, "history.json");
			writeFileSync(history, "[]");
			const keys = releaseArtifacts(dir, "1.2.3", history).map((a) => a.key).sort();
			expect(keys).toEqual([
				"releases/WaPi-Setup-1.2.3.exe",
				"releases/latest.yml",
				"releases/version-history.json",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("排序把 version-history.json 与 latest*.yml 一起放最后（清单类）", () => {
		const ordered = orderArtifactsForUpload([
			historyArtifact("/tmp/history.json"),
			{ path: "/tmp/latest.yml", key: "releases/latest.yml" },
			{ path: "/tmp/a.exe", key: "releases/WaPi-Setup-1.2.3.exe" },
		]);
		expect(ordered.map((a) => a.key)).toEqual([
			"releases/WaPi-Setup-1.2.3.exe",
			"releases/version-history.json",
			"releases/latest.yml",
		]);
	});
});

describe("injectReleaseNotes", () => {
	it("history 文件不存在时原样返回 yml", () => {
		const yml = "version: 1.2.3\nfiles: []\n";
		expect(injectReleaseNotes(yml, join(tmpdir(), "no-such-history.json"))).toBe(
			yml,
		);
	});

	it("无 releaseNotes 时追加 YAML 字面量块", () => {
		const history = join(tmpdir(), "h1.json");
		writeFileSync(
			history,
			JSON.stringify([
				{
					version: "1.2.3",
					sections: { 新增: ["功能 A"], 修复: ["Bug B"] },
				},
			]),
		);
		const out = injectReleaseNotes("version: 1.2.3\nfiles: []\n", history);
		expect(out).toContain("releaseNotes: |-");
		expect(out).toContain("【新增】");
		expect(out).toContain("- 功能 A");
		expect(out).toContain("- Bug B");
	});

	it("已有 releaseNotes 时整体覆盖", () => {
		const history = join(tmpdir(), "h2.json");
		writeFileSync(
			history,
			JSON.stringify([{ version: "1.3.0", sections: { 修复: ["问题"] } }]),
		);
		const out = injectReleaseNotes(
			"version: 1.2.0\nreleaseNotes: |-\n  旧内容\nfiles: []\n",
			history,
		);
		expect(out).toContain("【修复】");
		expect(out).not.toContain("旧内容");
	});
});

// —— 上传顺序：安装包/blockmap 在前，latest*.yml 清单最后覆盖（防线上悬空）——
describe("orderArtifactsForUpload", () => {
	it("安装包/blockmap 排在清单之前", () => {
		const artifacts = [
			{ path: "/r/latest.yml", key: "releases/latest.yml" },
			{ path: "/r/a.exe", key: "releases/WaPi-Setup-0.2.17.exe" },
			{
				path: "/r/a.exe.blockmap",
				key: "releases/WaPi-Setup-0.2.17.exe.blockmap",
			},
			{ path: "/r/latest-mac.yml", key: "releases/latest-mac.yml" },
		];
		const ordered = orderArtifactsForUpload(artifacts);
		expect(ordered.map((a) => a.key)).toEqual([
			"releases/WaPi-Setup-0.2.17.exe",
			"releases/WaPi-Setup-0.2.17.exe.blockmap",
			"releases/latest.yml",
			"releases/latest-mac.yml",
		]);
	});
});

// —— 桶 CORS 幂等判断：官网跨域读更新清单 ——
import { hasWebsiteCorsRule } from "./publish-oss";

describe("hasWebsiteCorsRule", () => {
	it("无规则时不满足", () => {
		expect(hasWebsiteCorsRule([])).toBe(false);
	});

	it("官网域名 + GET 满足", () => {
		expect(
			hasWebsiteCorsRule([
				{
					AllowedOrigins: ["https://www.wapiagent.top"],
					AllowedMethods: ["GET", "HEAD"],
				},
			]),
		).toBe(true);
	});

	it("本地调试来源（http://localhost:8000）满足", () => {
		expect(
			hasWebsiteCorsRule([
				{ AllowedOrigins: ["http://localhost:8000"], AllowedMethods: ["GET"] },
			]),
		).toBe(true);
	});

	it("只有 PUT 或无关域名时不满足", () => {
		expect(
			hasWebsiteCorsRule([
				{ AllowedOrigins: ["https://example.com"], AllowedMethods: ["GET"] },
				{
					AllowedOrigins: ["https://www.wapiagent.top"],
					AllowedMethods: ["PUT"],
				},
			]),
		).toBe(false);
	});
});

describe("guardWinManifest（上传前清单复核：堵住打包侧漏检导致 OTA 断更）", () => {
	it("清单 sha512 与实际安装包不符 → 就地修正后再放行", async () => {
		const { guardWinManifest } = await import("./publish-oss");
		const dir = mkdtempSync(join(tmpdir(), "guard-win-"));
		try {
			const body = Buffer.from("signed-installer-bytes");
			writeFileSync(join(dir, "WaPi-Setup-9.9.9.exe"), body);
			writeFileSync(
				join(dir, "latest.yml"),
				"version: 9.9.9\nfiles:\n  - url: WaPi-Setup-9.9.9.exe\n    sha512: WRONG\n    size: 1\npath: WaPi-Setup-9.9.9.exe\nsha512: WRONG\n",
			);
			const r = guardWinManifest(dir, "9.9.9");
			expect(r.status).toBe("fixed");
			// 修正后清单必须与文件一致
			const { checkWinYmlHash } = await import("../packages/desktop/scripts/win-sign.cjs");
			const check = checkWinYmlHash({
				ymlPath: join(dir, "latest.yml"),
				installerPath: join(dir, "WaPi-Setup-9.9.9.exe"),
			});
			expect(check.ok).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("清单已一致 → 不动文件", async () => {
		const { guardWinManifest } = await import("./publish-oss");
		const dir = mkdtempSync(join(tmpdir(), "guard-win-ok-"));
		try {
			const body = Buffer.from("bytes");
			writeFileSync(join(dir, "WaPi-Setup-9.9.9.exe"), body);
			const { createHash } = await import("node:crypto");
			const sha = createHash("sha512").update(body).digest("base64");
			writeFileSync(
				join(dir, "latest.yml"),
				`version: 9.9.9\nfiles:\n  - url: WaPi-Setup-9.9.9.exe\n    sha512: ${sha}\n    size: ${body.length}\npath: WaPi-Setup-9.9.9.exe\nsha512: ${sha}\n`,
			);
			const r = guardWinManifest(dir, "9.9.9");
			expect(r.status).toBe("ok");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("无 Windows 清单/安装包（mac-only 发版）→ 跳过", async () => {
		const { guardWinManifest } = await import("./publish-oss");
		const dir = mkdtempSync(join(tmpdir(), "guard-win-skip-"));
		try {
			const r = guardWinManifest(dir, "9.9.9");
			expect(r.status).toBe("skipped");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
