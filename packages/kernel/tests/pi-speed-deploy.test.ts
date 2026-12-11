// pi-speed 首装 seed / 重装逻辑单测（先红后绿）。
//
// 需求（2026-12-11 拍板）：
// - 首次启动部署扩展目录并把绝对路径写入 settings.packages（用户可像普通插件一样卸载）。
// - 只 seed 一次：用户卸载后，后续启动/升级不得自动装回（否则「可卸载」是假的）。
// - 卸载只移除条目，目录保留 → 用户点「安装」时写回路径即可，无需联网。
// - 写 settings 必须原子写，且不改动其它字段（历史上出现过整文件覆盖丢包的故障）。
import { test, expect } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	PI_SPEED_PKG_NAME,
	ensurePiSpeedReady,
	reinstallPiSpeedPackage,
} from "../src/pi-speed-deploy";

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "pi-speed-"));
	const srcDir = join(root, "src");
	await mkdir(srcDir, { recursive: true });
	const sourceFile = join(srcDir, "pi-speed.extension.ts");
	await writeFile(sourceFile, "// fake extension source\n", "utf8");
	return {
		root,
		sourceFile,
		settingsPath: join(root, "settings.json"),
		extDir: join(root, "pi-extensions", "pi-speed"),
		markerPath: join(root, ".wa-pi-seeded-pi-speed"),
	};
}

test("首次启动：部署目录 + 写 packages + 写一次性标记", async () => {
	const s = await setup();
	const r = await ensurePiSpeedReady({
		rootDir: s.root,
		sourceFile: s.sourceFile,
	});
	expect(r.seeded).toBe(true);

	// 部署目录里有入口与 package.json
	expect(existsSync(join(s.extDir, "index.ts"))).toBe(true);
	const pkg = JSON.parse(await readFile(join(s.extDir, "package.json"), "utf8"));
	expect(pkg.name).toBe(PI_SPEED_PKG_NAME);
	expect(pkg.pi.extensions).toEqual(["./index.ts"]);

	// settings.packages 写入绝对路径
	const settings = JSON.parse(await readFile(s.settingsPath, "utf8"));
	expect(settings.packages).toEqual([s.extDir]);

	// 一次性标记
	expect(existsSync(s.markerPath)).toBe(true);
});

test("第二次启动：幂等，不重复追加", async () => {
	const s = await setup();
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	const settings = JSON.parse(await readFile(s.settingsPath, "utf8"));
	expect(settings.packages).toEqual([s.extDir]);
});

test("用户主动卸载后：不再自动装回", async () => {
	const s = await setup();
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	const { markPiSpeedUninstalled } = await import("../src/pi-speed-deploy");
	await markPiSpeedUninstalled(s.root); // 真实卸载路径（路由会调它）
	await writeFile(s.settingsPath, JSON.stringify({ packages: [] }, null, 2));
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	const settings = JSON.parse(await readFile(s.settingsPath, "utf8"));
	expect(settings.packages).toEqual([]);
});

test("已 seed 但条目被并发写覆盖丢失（无卸载标记）：启动时补回", async () => {
	const s = await setup();
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	// 模拟其它进程整文件写回 settings，条目丢失——但用户没主动卸载
	await writeFile(s.settingsPath, JSON.stringify({ packages: [] }, null, 2));
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	const settings = JSON.parse(await readFile(s.settingsPath, "utf8"));
	expect(settings.packages).toEqual([s.extDir]);
});

test("重装：把路径写回 packages 并清除卸载标记（目录保留时不需要重新部署）", async () => {
	const s = await setup();
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	await writeFile(s.settingsPath, JSON.stringify({ packages: [] }, null, 2));

	await reinstallPiSpeedPackage({
		rootDir: s.root,
		sourceFile: s.sourceFile,
	});
	const settings = JSON.parse(await readFile(s.settingsPath, "utf8"));
	expect(settings.packages).toEqual([s.extDir]);
	expect(existsSync(join(s.root, ".wa-pi-uninstalled-pi-speed"))).toBe(false);
});

test("保留其它字段与其它扩展条目（不做整文件覆盖）", async () => {
	const s = await setup();
	await writeFile(
		s.settingsPath,
		JSON.stringify(
			{ packages: ["npm:other-a@1.0.0"], sessionDir: "/tmp/s", retry: { maxRetries: 3 } },
			null,
			2,
		),
	);
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	const settings = JSON.parse(await readFile(s.settingsPath, "utf8"));
	expect(settings.packages).toEqual(["npm:other-a@1.0.0", s.extDir]);
	expect(settings.sessionDir).toBe("/tmp/s");
	expect(settings.retry).toEqual({ maxRetries: 3 });
});

test("settings.json 损坏时不崩溃，按空配置处理", async () => {
	const s = await setup();
	await writeFile(s.settingsPath, "{ not json");
	const r = await ensurePiSpeedReady({
		rootDir: s.root,
		sourceFile: s.sourceFile,
	});
	expect(r.seeded).toBe(true);
	const settings = JSON.parse(await readFile(s.settingsPath, "utf8"));
	expect(settings.packages).toEqual([s.extDir]);
});

test("部署目录每次启动刷新内容（跟随 app 版本升级）", async () => {
	const s = await setup();
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	await writeFile(s.sourceFile, "// v2\n", "utf8");
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	const content = await readFile(join(s.extDir, "index.ts"), "utf8");
	expect(content).toContain("v2");
});

test("sourceFile 不存在时：不写 packages，不影响启动", async () => {
	const s = await setup();
	const r = await ensurePiSpeedReady({
		rootDir: s.root,
		sourceFile: join(s.root, "missing.ts"),
	});
	expect(r.seeded).toBe(false);
	expect(r.error).toBeTruthy();
	// 目录与条目都不应出现
	expect(existsSync(s.settingsPath)).toBe(false);
});

test("清理", async () => {
	const dirs = await readdir(tmpdir());
	const mine = dirs.filter((d) => d.startsWith("pi-speed-"));
	for (const d of mine) await rm(join(tmpdir(), d), { recursive: true, force: true });
});

test("isPiSpeedInstalled：按 settings.packages 判定", async () => {
	const s = await setup();
	const { isPiSpeedInstalled } = await import("../src/pi-speed-deploy");
	expect(await isPiSpeedInstalled(s.root)).toBe(false);
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	expect(await isPiSpeedInstalled(s.root)).toBe(true);
	await writeFile(s.settingsPath, JSON.stringify({ packages: [] }, null, 2));
	expect(await isPiSpeedInstalled(s.root)).toBe(false);
});
