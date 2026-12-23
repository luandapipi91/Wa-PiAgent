// publish-cua-driver 单测：清单生成、SHA256SUMS 校验、REST 直传请求形态（不碰网络、不落盘密钥）
import { describe, it, expect, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
	assetNames,
	buildManifest,
	verifyAndList,
	putObjectRest,
	accountIdFromEndpoint,
	redact,
	planUploads,
} from "./publish-cua-driver";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("buildManifest / assetNames", () => {
	it("由版本生成固定格式的资产名与 latest.json 内容", () => {
		expect(assetNames("0.73.7")).toEqual({
			win32: "cua-driver-rs-0.73.7-windows-x86_64.zip",
			darwin: "cua-driver-rs-0.73.7-darwin-universal.tar.gz",
		});
		expect(buildManifest("0.73.7")).toEqual({
			version: "0.73.7",
			tag: "cua-driver-rs-v0.73.7",
			assets: {
				win32: "cua-driver-rs-0.73.7-windows-x86_64.zip",
				darwin: "cua-driver-rs-0.73.7-darwin-universal.tar.gz",
			},
		});
	});
	it("版本号必须 x.y.z", () => {
		expect(() => buildManifest("latest")).toThrow();
		expect(() => buildManifest("0.73")).toThrow();
	});
});

describe("verifyAndList", () => {
	const dir = mkdtempSync(join(tmpdir(), "cua-pub-"));
	const names = assetNames("0.73.7");
	const files: Record<string, string> = {
		[names.win32]: "win-bytes",
		[names.darwin]: "mac-bytes",
		[`${names.win32}.sigstore.json`]: "{}",
		[`${names.darwin}.sigstore.json`]: "{}",
	};
	beforeEach(() => {
		for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
	});
	it("SHA256SUMS 列出的两份资产都在且哈希一致 → 返回按上传顺序排列的文件清单", async () => {
		writeFileSync(
			join(dir, "SHA256SUMS"),
			`${sha("win-bytes")}  ${names.win32}\n${sha("mac-bytes")}  ${names.darwin}\n`,
		);
		const r = await verifyAndList(dir, "0.73.7");
		expect(r).toEqual([
			"SHA256SUMS",
			`${names.win32}.sigstore.json`,
			`${names.darwin}.sigstore.json`,
			names.win32,
			names.darwin,
		]);
	});
	it("哈希不符 → 抛错并指出哪个文件", async () => {
		writeFileSync(join(dir, "SHA256SUMS"), `${sha("other")}  ${names.win32}\n${sha("mac-bytes")}  ${names.darwin}\n`);
		await expect(verifyAndList(dir, "0.73.7")).rejects.toThrow(names.win32);
	});
	it("SHA256SUMS 缺某个资产 → 抛错", async () => {
		writeFileSync(join(dir, "SHA256SUMS"), `${sha("win-bytes")}  ${names.win32}\n`);
		await expect(verifyAndList(dir, "0.73.7")).rejects.toThrow(names.darwin);
	});
	it("缺 .sigstore.json → 抛错", async () => {
		writeFileSync(
			join(dir, "SHA256SUMS"),
			`${sha("win-bytes")}  ${names.win32}\n${sha("mac-bytes")}  ${names.darwin}\n`,
		);
		rmSync(join(dir, `${names.win32}.sigstore.json`), { force: true });
		await expect(verifyAndList(dir, "0.73.7")).rejects.toThrow("sigstore");
		writeFileSync(join(dir, `${names.win32}.sigstore.json`), "{}");
	});
});

describe("putObjectRest / accountIdFromEndpoint / redact", () => {
	it("PUT 到 accounts/<id>/r2/buckets/<bucket>/objects/<key>，Bearer 头来自参数，返回即成功", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = [];
		const fetchFn = (async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			return new Response(JSON.stringify({ success: true }), { status: 200 });
		}) as typeof fetch;
		await putObjectRest("cua-driver/latest.json", "{}", "tok-123", { accountId: "acc", bucket: "bkt", fetchFn });
		expect(calls[0]!.url).toBe(
			"https://api.cloudflare.com/client/v4/accounts/acc/r2/buckets/bkt/objects/cua-driver%2Flatest.json",
		);
		expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");
		expect(calls[0]!.init.method).toBe("PUT");
	});
	it("非 2xx 抛错（带 Cloudflare 的 errors 文案）", async () => {
		const fetchFn = (async () =>
			new Response(JSON.stringify({ success: false, errors: [{ message: "no token" }] }), { status: 403 })) as typeof fetch;
		await expect(
			putObjectRest("k", "v", "tok", { accountId: "a", bucket: "b", fetchFn }),
		).rejects.toThrow("no token");
	});
	it("账号 id 从 R2 endpoint 解析；日志脱敏", () => {
		expect(accountIdFromEndpoint("https://8aa0e20f654f0fe3f8ac5f2d6be9da2c.r2.cloudflarestorage.com")).toBe(
			"8aa0e20f654f0fe3f8ac5f2d6be9da2c",
		);
		expect(redact("Bearer cfat_secret123", "cfat_secret123")).toBe("Bearer ***");
	});
});

describe("planUploads", () => {
	it("上传前把文件读成内容（Buffer），不是把路径当内容传下去", () => {
		const dir = mkdtempSync(join(tmpdir(), "cua-pub-plan-"));
		try {
			writeFileSync(join(dir, "a.bin"), "hello-bytes");
			const plan = planUploads(dir, ["a.bin"], "cua-driver/t/");
			expect(plan).toHaveLength(1);
			expect(plan[0].key).toBe("cua-driver/t/a.bin");
			// 关键：body 必须是文件内容。传路径字符串会让 R2 存下一串路径（历史缺陷）
			expect(Buffer.isBuffer(plan[0].body)).toBe(true);
			expect(plan[0].body.toString("utf8")).toBe("hello-bytes");
			expect(plan[0].large).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
