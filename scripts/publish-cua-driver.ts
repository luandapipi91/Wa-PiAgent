// publish-cua-driver.ts —— 把指定版本的 Cua Driver 发布资产拷到我们自己的 OSS（Cloudflare R2）。
//
// 用法：CLOUDFLARE_API_TOKEN=<token> bun run scripts/publish-cua-driver.ts <version> [--no-proxy]
//   或   R2_ACCESS_KEY_ID=<id> R2_SECRET_ACCESS_KEY=<secret> bun run scripts/publish-cua-driver.ts <version>
//
// 做的事：从 GitHub Releases 下载该 tag 的 SHA256SUMS、Windows/macOS 两份资产与各自的 .sigstore.json，
// 逐个比对 SHA256，上传到 R2 的 cua-driver/cua-driver-v<version>/ 下，最后写 cua-driver/latest.json。
// 运行时（wapi 的自动化控制插件）只读 OSS：latest.json 钉死版本 + 官方安装脚本经镜像变量拉资产，
// 全程不碰 GitHub。密钥只从环境变量读，不打印、不落盘。

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// 复用现有 S3 上传核心（与 publish-oss.ts 同一份）
const { createS3Client, uploadLarge, uploadSmall, ENDPOINT, BUCKET } = require("./s3-upload.cjs") as {
	createS3Client: (credentials: {
		accessKeyId: string;
		secretAccessKey: string;
	}) => { send: (cmd: unknown) => Promise<unknown> };
	uploadLarge: (
		client: unknown,
		key: string,
		body: Buffer,
		partSize?: number,
	) => Promise<void>;
	uploadSmall: (client: unknown, key: string, body: Buffer) => Promise<void>;
	ENDPOINT: string;
	BUCKET: string;
};

export const R2_BUCKET: string = BUCKET;
export const R2_PUBLIC_BASE = "https://oss.wapiagent.top/";
export const R2_KEY_PREFIX = "cua-driver";
export const GITHUB_RELEASE_BASE = "https://github.com/trycua/cua/releases/download";

/** 校验过的版本号才允许拼 URL（防止路径注入） */
export function assertVersion(version: string): string {
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`版本号必须为 x.y.z：${version}`);
	return version;
}

export function assetNames(version: string): { win32: string; darwin: string } {
	assertVersion(version);
	return {
		win32: `cua-driver-rs-${version}-windows-x86_64.zip`,
		darwin: `cua-driver-rs-${version}-darwin-universal.tar.gz`,
	};
}

export interface DriverManifest {
	version: string;
	tag: string;
	assets: { win32: string; darwin: string };
}

/** OSS 上的 latest.json 内容（与插件端 parseManifest 的契约一致） */
export function buildManifest(version: string): DriverManifest {
	return { version, tag: `cua-driver-rs-v${version}`, assets: assetNames(version) };
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export interface UploadPlanItem {
	/** R2 对象 key（含前缀） */
	key: string;
	/** 文件内容本身——不能传路径字符串，否则 R2 上存的是一串路径 */
	body: Buffer;
	/** 超过分片阈值（8 MB）走 uploadLarge，否则 uploadSmall */
	large: boolean;
}

/** 上传计划：读成内容并按大小选上传方式。 */
export function planUploads(
	dir: string,
	files: readonly string[],
	prefix: string,
): UploadPlanItem[] {
	return files.map((f) => {
		const body = readFileSync(join(dir, f));
		return { key: `${prefix}${f}`, body, large: body.length > 8 * 1024 * 1024 };
	});
}

/**
 * 校验目录里的发布文件：SHA256SUMS 必须列出两份资产且哈希一致，.sigstore.json 齐全。
 * 返回按上传顺序排列的文件名（小文件在前，大资产在后）。
 */
export async function verifyAndList(dir: string, version: string): Promise<string[]> {
	const names = assetNames(version);
	const sums = new Map<string, string>();
	for (const line of readFileSync(join(dir, "SHA256SUMS"), "utf8").split(/\r?\n/)) {
		const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
		if (m) sums.set(m[2]!.trim(), m[1]!);
	}
	for (const asset of [names.win32, names.darwin]) {
		const expected = sums.get(asset);
		if (!expected) throw new Error(`SHA256SUMS 缺少 ${asset}`);
		const actual = sha256(join(dir, asset));
		if (actual !== expected) throw new Error(`${asset} 哈希不符：SHA256SUMS=${expected} 实际=${actual}`);
	}
	for (const asset of [names.win32, names.darwin]) {
		if (!readFileSync(join(dir, `${asset}.sigstore.json`), "utf8").length) {
			throw new Error(`缺 ${asset}.sigstore.json`);
		}
	}
	return [
		"SHA256SUMS",
		`${names.win32}.sigstore.json`,
		`${names.darwin}.sigstore.json`,
		names.win32,
		names.darwin,
	];
}

export function accountIdFromEndpoint(endpoint: string): string {
	const m = /https:\/\/([0-9a-f]{32})\.r2\.cloudflarestorage\.com/.exec(endpoint);
	if (!m) throw new Error(`无法从 R2 endpoint 解析账号 id：${endpoint}`);
	return m[1]!;
}

/** 日志脱敏：把密钥替换成 *** */
export function redact(text: string, secret: string): string {
	return secret ? text.split(secret).join("***") : text;
}

export interface RestOpts {
	accountId: string;
	bucket: string;
	fetchFn?: typeof fetch;
	proxy?: string;
}

/** Cloudflare REST 对象接口：PUT /accounts/{id}/r2/buckets/{bucket}/objects/{key}（Bearer = API token） */
export async function putObjectRest(
	key: string,
	body: string | ArrayBuffer,
	token: string,
	opts: RestOpts,
): Promise<void> {
	const url = `https://api.cloudflare.com/client/v4/accounts/${opts.accountId}/r2/buckets/${opts.bucket}/objects/${encodeURIComponent(key)}`;
	const fetchFn = opts.fetchFn ?? fetch;
	const init: RequestInit = {
		method: "PUT",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
		body: body instanceof Uint8Array ? new Blob([body]) : body,
		...(opts.proxy ? { proxy: opts.proxy } : {}),
	};
	const res = await fetchFn(url, init);
	const text = await res.text();
	if (!res.ok) {
		let msg = text;
		try {
			const j = JSON.parse(text) as { errors?: Array<{ message?: string }> };
			msg = j.errors?.map((e) => e.message ?? "").join("; ") || text;
		} catch {
			/* 非 JSON 原样 */
		}
		throw new Error(`R2 REST PUT ${key} 失败 HTTP ${res.status}: ${msg}`);
	}
}

async function download(url: string, file: string, proxy?: string): Promise<void> {
	const res = await fetch(url, proxy ? { proxy } : {});
	if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}: ${url}`);
	writeFileSync(file, new Uint8Array(await res.arrayBuffer()));
}

/** 主流程：下载 → 校验 → 上传 → 写 latest.json。返回退出码。 */
export async function main(argv: string[]): Promise<number> {
	const args = argv.filter((a) => a !== "--no-proxy");
	const noProxy = argv.includes("--no-proxy");
	const version = args[0];
	if (!version) {
		console.log("用法: CLOUDFLARE_API_TOKEN=<token> bun run scripts/publish-cua-driver.ts <x.y.z> [--no-proxy]");
		return 2;
	}
	assertVersion(version);
	const token = process.env.CLOUDFLARE_API_TOKEN;
	const ak = process.env.R2_ACCESS_KEY_ID;
	const sk = process.env.R2_SECRET_ACCESS_KEY;
	if (!token && !(ak && sk)) {
		console.log("未提供 CLOUDFLARE_API_TOKEN（REST 直传）或 R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY（S3）");
		return 2;
	}
	const proxy = noProxy ? undefined : process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
	const tag = `cua-driver-rs-v${version}`;
	const dir = join(tmpdir(), `cua-driver-pub-${version}-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	const names = assetNames(version);
	const toFetch = ["SHA256SUMS", `${names.win32}.sigstore.json`, `${names.darwin}.sigstore.json`, names.win32, names.darwin];
	console.log(`下载 ${tag} 的 ${toFetch.length} 个文件…${proxy ? "（经代理）" : ""}`);
	for (const f of toFetch) {
		await download(`${GITHUB_RELEASE_BASE}/${tag}/${f}`, join(dir, f), proxy);
		console.log(`  ✓ ${f}`);
	}
	const ordered = await verifyAndList(dir, version);
	console.log("SHA256 校验通过。上传到 R2：");
	const prefix = `${R2_KEY_PREFIX}/${tag}/`;
	const secret = token ?? `${ak}:${sk}`;
	const log = (s: string) => console.log(redact(s, secret));
	if (token) {
		const opts: RestOpts = { accountId: accountIdFromEndpoint(ENDPOINT), bucket: R2_BUCKET, proxy: noProxy ? undefined : proxy };
		for (const f of ordered) {
			await putObjectRest(`${prefix}${f}`, Uint8Array.from(readFileSync(join(dir, f))).buffer, token, opts);
			log(`  ✓ ${prefix}${f}`);
		}
		await putObjectRest(
			`${R2_KEY_PREFIX}/latest.json`,
			JSON.stringify(buildManifest(version), null, 2),
			token,
			opts,
		);
		log(`  ✓ ${R2_KEY_PREFIX}/latest.json`);
	} else {
		const client = createS3Client({ accessKeyId: ak!, secretAccessKey: sk! });
		for (const item of planUploads(dir, ordered, prefix)) {
			if (item.large) await uploadLarge(client, item.key, item.body);
			else await uploadSmall(client, item.key, item.body);
			log(`  ✓ ${item.key}`);
		}
		const manifestFile = join(dir, "latest.json");
		writeFileSync(manifestFile, JSON.stringify(buildManifest(version), null, 2));
		await uploadSmall(
			client,
			`${R2_KEY_PREFIX}/latest.json`,
			readFileSync(manifestFile),
		);
		log(`  ✓ ${R2_KEY_PREFIX}/latest.json`);
	}
	console.log(`完成。公开读：${R2_PUBLIC_BASE}${R2_KEY_PREFIX}/latest.json`);
	return 0;
}

if (import.meta.main) {
	process.exit(await main(process.argv.slice(2)));
}
