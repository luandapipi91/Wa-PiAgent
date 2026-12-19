// cua-deploy 部署/首装 seed/重装单测（先红后绿），结构照抄 pi-speed-deploy.test.ts。
// 额外钉住「两个内置扩展互不干扰」。
import { test, expect } from "bun:test";
import {
	mkdtemp,
	readFile,
	readdir,
	rm,
	writeFile,
	mkdir,
} from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	CUA_PKG_NAME,
	ensureCuaReady,
	reinstallCuaPackage,
	markCuaUninstalled,
	isCuaInstalled,
	cuaExtDir,
} from "../src/cua-deploy";
import { ensurePiSpeedReady } from "../src/pi-speed-deploy";

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "wa-cua-deploy-"));
	const srcDir = join(root, "src");
	await mkdir(srcDir, { recursive: true });
	const sourceFile = join(srcDir, "cua.extension.ts");
	await writeFile(sourceFile, "// fake extension source\n", "utf8");
	return {
		root,
		sourceFile,
		settingsPath: join(root, "settings.json"),
		extDir: join(root, "pi-extensions", "cua"),
		seedMarker: join(root, ".wa-pi-seeded-cua"),
		uninstallMarker: join(root, ".wa-pi-uninstalled-cua"),
	};
}

test("首次启动：部署目录 pi-extensions/cua + 写 packages + 写 seed 标记", async () => {
	const s = await setup();
	const r = await ensureCuaReady({ rootDir: s.root, sourceFile: s.sourceFile });
	expect(r.seeded).toBe(true);

	expect(existsSync(join(s.extDir, "index.ts"))).toBe(true);
	const pkg = JSON.parse(await readFile(join(s.extDir, "package.json"), "utf8"));
	expect(pkg.name).toBe(CUA_PKG_NAME);
	expect(pkg.pi.extensions).toEqual(["./index.ts"]);

	const settings = JSON.parse(await readFile(s.settingsPath, "utf8"));
	expect(settings.packages).toEqual([s.extDir]);
	expect(existsSync(s.seedMarker)).toBe(true);
	expect(await isCuaInstalled(s.root)).toBe(true);
});

test("用户主动卸载后不再自动装回；重装写回并清除卸载标记", async () => {
	const s = await setup();
	await ensureCuaReady({ rootDir: s.root, sourceFile: s.sourceFile });
	await markCuaUninstalled(s.root); // 真实卸载路径（路由会调它）
	await writeFile(s.settingsPath, JSON.stringify({ packages: [] }, null, 2));
	await ensureCuaReady({ rootDir: s.root, sourceFile: s.sourceFile });
	expect(JSON.parse(await readFile(s.settingsPath, "utf8")).packages).toEqual([]);
	expect(await isCuaInstalled(s.root)).toBe(false);

	await reinstallCuaPackage({ rootDir: s.root, sourceFile: s.sourceFile });
	expect(JSON.parse(await readFile(s.settingsPath, "utf8")).packages).toEqual([
		s.extDir,
	]);
	expect(existsSync(s.uninstallMarker)).toBe(false);
});

test("两个内置扩展互不干扰：seed cua 不动 pi-speed 的条目与标记；卸载 cua 不影响 pi-speed", async () => {
	const s = await setup();
	const piSpeedDir = join(s.root, "pi-extensions", "pi-speed");
	await ensurePiSpeedReady({ rootDir: s.root, sourceFile: s.sourceFile });
	await ensureCuaReady({ rootDir: s.root, sourceFile: s.sourceFile });
	expect(JSON.parse(await readFile(s.settingsPath, "utf8")).packages).toEqual([
		piSpeedDir,
		s.extDir,
	]);
	expect(existsSync(join(s.root, ".wa-pi-seeded-pi-speed"))).toBe(true);
	expect(existsSync(s.seedMarker)).toBe(true);

	await markCuaUninstalled(s.root);
	await writeFile(
		s.settingsPath,
		JSON.stringify({ packages: [piSpeedDir] }, null, 2),
	);
	await ensureCuaReady({ rootDir: s.root, sourceFile: s.sourceFile });
	expect(JSON.parse(await readFile(s.settingsPath, "utf8")).packages).toEqual([
		piSpeedDir,
	]);
	expect(await isCuaInstalled(s.root)).toBe(false);
});

test("cuaExtDir / isCuaInstalled 按 settings.packages 判定", async () => {
	const s = await setup();
	expect(cuaExtDir(s.root)).toBe(s.extDir);
	expect(await isCuaInstalled(s.root)).toBe(false);
	await ensureCuaReady({ rootDir: s.root, sourceFile: s.sourceFile });
	expect(await isCuaInstalled(s.root)).toBe(true);
	await writeFile(s.settingsPath, JSON.stringify({ packages: [] }, null, 2));
	expect(await isCuaInstalled(s.root)).toBe(false);
});

test("清理", async () => {
	const dirs = await readdir(tmpdir());
	const mine = dirs.filter((d) => d.startsWith("wa-cua-deploy-"));
	for (const d of mine) await rm(join(tmpdir(), d), { recursive: true, force: true });
});

test("部署：5 份官方安装脚本（编译期内嵌）随扩展写到 pi-extensions/cua/cua-driver/，内容为真实脚本", async () => {
	const s = await setup();
	await ensureCuaReady({ rootDir: s.root, sourceFile: s.sourceFile });
	const dir = join(s.extDir, "cua-driver");
	const expectHead: Record<string, string> = {
		"install.ps1": "# cua-driver-rs installer",
		"_install-common.psm1": "# _install-common.psm1",
		"install.sh": "#!/bin/bash",
		"_install-rust.sh": "#!/usr/bin/env bash",
		"_install-common.sh": "# _install-common.sh",
	};
	for (const [f, head] of Object.entries(expectHead)) {
		const content = readFileSync(join(dir, f), "utf8");
		expect(content.startsWith(head)).toBe(true);
		expect(content.length).toBeGreaterThan(1000);
	}
	// pi-speed 不受影响：没有附加文件目录
	expect(existsSync(join(s.root, "pi-extensions", "pi-speed", "extras"))).toBe(false);
});
