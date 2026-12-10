// 发版辅助：把 packages/desktop/release/ 产物上传到 Cloudflare R2（公开读），供 electron-updater 拉取。
// 用法：R2_ACCESS_KEY_ID=<id> R2_SECRET_ACCESS_KEY=<secret> bun run scripts/publish-oss.ts <version> [--no-proxy]
// 产物结构（R2 bucket）：
//   releases/latest.yml                      # 版本清单（固定路径，覆盖式）
//   releases/version-history.json           # 完整版本历史（内核代拉，旧版本用户也能看到中间版本更新内容）
//   releases/WaPi-Setup-<version>.exe        # 安装包
//   releases/WaPi-Setup-<version>.exe.blockmap
// releaseNotes：electron-builder 26 不支持 releaseNotesFile，故这里上传前把
// packages/frontend/src/data/version-history.json 第一条内容注入 latest.yml 的 releaseNotes 字段。
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
	GetBucketCorsCommand,
	PutBucketCorsCommand,
	type S3Client,
} from "@aws-sdk/client-s3";
// S3/R2 上传核心自 s3-upload.cjs 复用（S3Client 创建 + 分片/小文件上传），DRY
import {
	createS3Client,
	uploadLarge,
	uploadSmall,
	BUCKET,
	ENDPOINT,
} from "./s3-upload.cjs";

const PREFIX = "releases";
const repoRoot = join(import.meta.dir, "..");

/**
 * 上传前对 Windows 清单做独立复核（幂等）。
 *
 * 为什么需要：0.12.0 实测打包侧 `verifyWindowsRelease` 误报「一致」——afterAllArtifactBuild
 * 二次签名改变安装包字节后，latest.yml 仍记签名前的 sha512（size 恰好相同所以更难发现）。
 * 错误清单一旦上线，electron-updater 校验必失败 → 已装用户 Windows OTA 断更。
 * 这里在发版必经之路上再做一道独立校验：发现失配就地对齐（与打包侧同一实现对），
 * 对齐后仍不一致则拒绝上传。
 */
export function guardWinManifest(
	releaseDir: string,
	version: string,
): { status: "ok" | "fixed" | "skipped"; reason?: string } {
	const ymlPath = join(releaseDir, "latest.yml");
	if (!existsSync(ymlPath)) return { status: "skipped", reason: "无 latest.yml（mac-only 发版）" };
	const ymlText = readFileSync(ymlPath, "utf8");
	const listed =
		(ymlText.match(/^path:\s*(\S+)/m) || [])[1] ||
		(ymlText.match(/^\s+- url:\s*(\S+)/m) || [])[1];
	const installerPath = listed ? join(releaseDir, listed) : "";
	if (!installerPath || !existsSync(installerPath)) {
		return { status: "skipped", reason: `清单指向的安装包不存在：${listed ?? "<未声明>"}` };
	}
	const { checkWinYmlHash, syncWinYmlHash } = require("../packages/desktop/scripts/win-sign.cjs");
	const before = checkWinYmlHash({ ymlPath, installerPath });
	if (before.ok) return { status: "ok" };
	const synced = syncWinYmlHash({ ymlPath, installerPath });
	const afterCheck = checkWinYmlHash({ ymlPath, installerPath });
	if (!afterCheck.ok) {
		throw new Error(
			`Windows 清单无法对齐安装包（${afterCheck.reasons.join("、")}）：${listed}，拒绝上传错误清单`,
		);
	}
	console.warn(
		`⚠ latest.yml 与安装包不一致（${before.reasons.join("、")}）→ 已就地修正${synced.fixed ? "" : "（未改动）"}`,
	);
	return { status: "fixed" };
}

interface Artifact {
	path: string;
	/** R2 key（不含 bucket），如 releases/latest.yml */
	key: string;
}

/** 扫 release 目录，挑出 Windows + macOS 平台的更新产物 */
export function listArtifacts(releaseDir: string, version: string): Artifact[] {
	const names = readdirSync(releaseDir);
	const out: Artifact[] = [];
	// electron-updater 按平台读不同清单：Windows 读 latest.yml，macOS 读 latest-mac.yml。
	// macOS 双架构：产物名带 -x64/-arm64（electron-builder.yml 的 mac.artifactName），
	// 两个 arch 的 dmg/zip 都要上传；electron-updater 按 arch 从 latest-mac.yml 选文件。
	const macArchNames = ["x64", "arm64"].flatMap((arch) => [
		`WaPi-Setup-${version}-${arch}.dmg`,
		`WaPi-Setup-${version}-${arch}.dmg.blockmap`,
		`WaPi-Setup-${version}-${arch}.zip`,
		`WaPi-Setup-${version}-${arch}.zip.blockmap`,
	]);
	const targets = [
		"latest.yml",
		"latest-mac.yml",
		`WaPi-Setup-${version}.exe`,
		`WaPi-Setup-${version}.exe.blockmap`,
		...macArchNames,
	];
	for (const name of names) {
		if (targets.includes(name)) {
			out.push({ path: join(releaseDir, name), key: `${PREFIX}/${name}` });
		}
	}
	return out;
}

/**
 * 版本历史文件：不在 release 目录里，单独作为一项产物上传，
 * 供内核 GET /api/version-history 代拉（旧版安装包也能看到中间版本更新内容）。
 */
export function historyArtifact(historyFile: string): Artifact {
	return { path: historyFile, key: `${PREFIX}/version-history.json` };
}

/**
 * 一次发布要投递的全部产物：release 目录里的安装包/清单 + 版本历史文件。
 * main()（自动上传）与无凭证时的手动上传指引共用，避免两条路径的清单漂移。
 */
export function releaseArtifacts(
	releaseDir: string,
	version: string,
	historyFile: string,
): Artifact[] {
	return [...listArtifacts(releaseDir, version), historyArtifact(historyFile)];
}

/**
 * 上传顺序：安装包/blockmap（大文件，耗时）在前，latest*.yml 清单最后覆盖。
 * 背景：0.2.16/0.2.17 发版都踩过「清单先传 → exe 上传失败/中断 → 线上清单悬空指向
 * 不存在的安装包，用户更新失败」。清单是版本入口，必须最后更新保证原子性。
 */
export function orderArtifactsForUpload(artifacts: Artifact[]): Artifact[] {
	const isManifest = (a: Artifact) =>
		a.key.endsWith(".yml") || a.key.endsWith("version-history.json");
	const installers = artifacts.filter((a) => !isManifest(a));
	const manifests = artifacts.filter(isManifest);
	return [...installers, ...manifests];
}

// —— 桶级 CORS（官网下载直链依赖）——
// 官网（www.wapiagent.top）用浏览器 fetch 读取 releases/latest*.yml 解析最新安装包直链；
// 浏览器同源策略要求桶响应带 CORS 头。桶本身公开读，放开 GET/HEAD 不增加暴露面。

/** 判断现有 CORS 规则是否已满足官网跨域读清单：含 GET 且放行官网域名、本地调试来源或全部来源 */
export function hasWebsiteCorsRule(
	rules: Array<{ AllowedMethods?: string[]; AllowedOrigins?: string[] }>,
): boolean {
	return rules.some(
		(r) =>
			(r.AllowedMethods ?? []).includes("GET") &&
			(r.AllowedOrigins ?? []).some(
				(o) =>
					o === "*" ||
					o.includes("wapiagent.top") ||
					o.startsWith("http://localhost"),
			),
	);
}

/**
 * 确保桶上有允许官网跨域读更新清单的 CORS 规则（幂等）：
 * 已有满足条件的规则则不动（不覆盖控制台手工配置）；否则写入全来源 GET/HEAD。
 * 失败仅告警不阻断发版——CORS 只影响官网直链，不影响应用内自动更新。
 */
export async function ensureBucketCors(client: S3Client): Promise<void> {
	try {
		const current = await client.send(
			new GetBucketCorsCommand({ Bucket: BUCKET }),
		);
		if (hasWebsiteCorsRule(current.CORSRules ?? [])) {
			console.log("✓ 桶 CORS 已满足官网跨域读清单，跳过");
			return;
		}
	} catch {
		// 无 CORS 配置（NoSuchCORSConfiguration）或读取失败 → 尝试写入
	}
	try {
		await client.send(
			new PutBucketCorsCommand({
				Bucket: BUCKET,
				CORSConfiguration: {
					CORSRules: [
						{
							// 限定已知来源：官网正式域名 + 本地调试固定端口
							//（R2 不接受 http://localhost:* 端口通配，会报 XML schema 错误）
							AllowedOrigins: ["https://www.wapiagent.top", "http://localhost:8000"],
							AllowedMethods: ["GET", "HEAD"],
							AllowedHeaders: ["*"],
						},
					],
				},
			}),
		);
		console.log("✓ 已写入桶 CORS（公开 GET/HEAD，官网可跨域读更新清单）");
	} catch (err) {
		console.warn(
			`⚠ 写入桶 CORS 失败（不影响安装包发布，仅影响官网下载直链）：${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/** 从 version-history.json 第一条提取内容，格式化为 releaseNotes 文本 */
function formatReleaseNotes(entry: {
	version: string;
	sections: Record<string, string[]>;
}): string {
	const lines: string[] = [`WA PI Agent ${entry.version} 更新内容：`];
	for (const [category, items] of Object.entries(entry.sections)) {
		lines.push("", `【${category}】`);
		for (const item of items) lines.push(`- ${item}`);
	}
	return lines.join("\n");
}

/** 从 version-history.json 提取最新版本内容注入 latest.yml 的 releaseNotes 字段 */
export function injectReleaseNotes(
	ymlContent: string,
	historyFile: string,
): string {
	let yml = ymlContent;
	if (!existsSync(historyFile)) {
		console.warn(`⚠ 未找到 ${historyFile}，latest.yml 不注入 releaseNotes`);
		return yml;
	}
	let history: unknown;
	try {
		history = JSON.parse(readFileSync(historyFile, "utf8"));
	} catch {
		console.warn(`⚠ ${historyFile} 解析失败，latest.yml 不注入 releaseNotes`);
		return yml;
	}
	if (!Array.isArray(history) || history.length === 0) return yml;
	const notes = formatReleaseNotes(history[0]);
	if (!notes) return yml;
	// latest.yml 是 YAML；releaseNotes 含换行，用 YAML 字面量块（|）最稳。
	const block = `releaseNotes: |-\n${notes
		.split("\n")
		.map((l) => `  ${l}`)
		.join("\n")}\n`;
	if (/^releaseNotes:/m.test(yml)) {
		yml = yml.replace(
			/^releaseNotes:[\s\S]*?(?=\n\S|\n(?![\s\S]))/m,
			block.trimEnd(),
		);
	} else {
		yml = yml.trimEnd() + "\n" + block;
	}
	return yml;
}

if (import.meta.main) {
	// 加 --no-proxy 参数：R2 endpoint 在海外，默认保留代理；仅直连场景用 --no-proxy。
	// 注意：@aws-sdk 是静态 import（早于清代理执行），Bun 下脚本内 delete 对已缓存的代理配置
	// 不生效；如需直连，推荐命令行清代理：
	//   HTTPS_PROXY= HTTP_PROXY= https_proxy= http_proxy= bun run --env-file=.env scripts/publish-oss.ts <version>
	const { values: cliArgs, positionals } = parseArgs({
		options: { "no-proxy": { type: "boolean" } },
		allowPositionals: true,
	});
	if (cliArgs["no-proxy"]) {
		delete process.env.HTTPS_PROXY;
		delete process.env.HTTP_PROXY;
		delete process.env.https_proxy;
		delete process.env.http_proxy;
	}

	const version = positionals[0];
	if (!version) {
		console.error(
			"用法: R2_ACCESS_KEY_ID=<id> R2_SECRET_ACCESS_KEY=<secret> bun run scripts/publish-oss.ts <version> [--no-proxy]",
		);
		process.exit(1);
	}

	const ak = process.env.R2_ACCESS_KEY_ID;
	const sk = process.env.R2_SECRET_ACCESS_KEY;
	const releaseDir = join(repoRoot, "packages", "desktop", "release");
	const historyFile = join(
		repoRoot,
		"packages",
		"frontend",
		"src",
		"data",
		"version-history.json",
	);

	// 无 AK/SK：打印手动上传指引
	if (!ak || !sk) {
		const artifacts = releaseArtifacts(releaseDir, version, historyFile);
		console.log(
			"未提供 R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY，以下产物需要手动上传到 Cloudflare R2：",
		);
		console.log(`  Bucket: ${BUCKET}（endpoint ${ENDPOINT}，公开读）`);
		for (const a of artifacts) console.log(`  - ${a.path} → ${a.key}`);
		console.log(
			`\n或配置环境变量后重试：R2_ACCESS_KEY_ID=<id> R2_SECRET_ACCESS_KEY=<secret> bun run scripts/publish-oss.ts ${version}`,
		);
		process.exit(0);
	}

	async function main() {
		// 上传前独立复核 Windows 清单（打包侧漏检的历史实证见 guardWinManifest 注释）
		const guard = guardWinManifest(releaseDir, version);
		if (guard.status === "fixed") {
			console.log("[publish-oss] ✅ Windows 清单已对齐安装包后上传");
		} else if (guard.status === "skipped") {
			console.log(`[publish-oss] 跳过 Windows 清单复核：${guard.reason}`);
		}
		// 版本历史作为清单类产物，跟 latest*.yml 一起最后上传
		const artifacts = releaseArtifacts(releaseDir, version, historyFile);
		if (artifacts.length === 0) {
			console.error(`release 目录未找到版本 ${version} 的产物：${releaseDir}`);
			process.exit(1);
		}
		const hasLatestYml = artifacts.some(
			(a) => a.key.endsWith("latest.yml") || a.key.endsWith("latest-mac.yml"),
		);
		if (!hasLatestYml) {
			console.error(
				"release 目录缺少 latest.yml / latest-mac.yml（需先在 electron-builder.yml 配 publish 后重新打包）",
			);
			process.exit(1);
		}

		// ak/sk 已在外层无凭证分支校验（exit 0），此处非空断言收窄类型
		const client = createS3Client({
			accessKeyId: ak!,
			secretAccessKey: sk!,
		});

		// 先传安装包/blockmap，清单最后覆盖（防线上悬空）
		for (const a of orderArtifactsForUpload(artifacts)) {
			if (
				a.key.endsWith(".exe") ||
				a.key.endsWith(".dmg") ||
				a.key.endsWith(".zip")
			) {
				// 安装包较大：手动 multipart 分片（实现见 s3-upload.cjs 的 uploadLarge）。
				// partSize 100MB：R2 直连带宽慢（国内 ~0.1-0.4MB/s），小分片（5MB×30）
				// RTT 开销占比过高（每片 ~15s），大分片显著减少请求次数与总耗时。
				await uploadLarge(client, a.key, readFileSync(a.path), 100 * 1024 * 1024);
			} else if (a.key.endsWith(".yml")) {
				// latest.yml / latest-mac.yml：注入 releaseNotes 后上传
				const body = injectReleaseNotes(readFileSync(a.path, "utf8"), historyFile);
				await uploadSmall(client, a.key, body);
				console.log(`✓ 已上传 ${a.key}（已注入 releaseNotes）`);
			} else {
				// blockmap 等小文件：Buffer 上传（Bun 下 createReadStream 流上传会 IncompleteBody）
				await uploadSmall(client, a.key, readFileSync(a.path));
				console.log(`✓ 已上传 ${a.key}`);
			}
		}

		// 发布后确保桶 CORS，官网下载直链才能跨域读清单（幂等，已配置则跳过）
		await ensureBucketCors(client);

		console.log(`\n✅ 发布完成: https://oss.wapiagent.top/${PREFIX}/latest.yml`);
	}

	void main();
}
