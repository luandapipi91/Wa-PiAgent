import { test, expect, afterAll } from "bun:test";
import { rmSync, readFileSync, existsSync } from "node:fs";
import { mkdir, writeFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import {
  slugifyProviders,
  generateProviderExtension,
  ensureProviderExtensionRegistered,
  extensionCoversProvider,
  resolveProviderBaseUrl,
  resolveEffectiveBaseUrl,
  isProviderExtensionStale,
  EXTENSION_GENERATOR_VERSION,
} from "../src/provider-extension";
import { GENERATED_DIR } from "@wa-pi/shared";
import type { ModelProvider } from "@wa-pi/shared";

function sampleProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: "p1",
    name: "My DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-xxx",
    api: "openai-completions",
    models: [
      { id: "deepseek-chat", contextWindow: 64000, maxTokens: 4096 },
      { id: "deepseek-reasoner", contextWindow: 64000, maxTokens: 4096 },
    ],
    ...overrides,
  };
}

test("slugifyProviders 分配唯一 slug", () => {
  const result = slugifyProviders([
    sampleProvider({ id: "p1", name: "My DeepSeek" }),
    sampleProvider({ id: "p2", name: "OpenAI" }),
  ]);
  expect(result[0].slug).toBe("my-deepseek");
  expect(result[1].slug).toBe("openai");
});

test("slugifyProviders 同名冲突加后缀", () => {
  const result = slugifyProviders([
    sampleProvider({ id: "p1", name: "My DeepSeek" }),
    sampleProvider({ id: "p2", name: "My DeepSeek" }), // 同名
  ]);
  expect(result[0].slug).toBe("my-deepseek");
  expect(result[1].slug).toBe("my-deepseek-2");
});

test("generateProviderExtension 包含 registerProvider 调用", () => {
  const providers = [sampleProvider()];
  const code = generateProviderExtension(providers, new Map());
  expect(code).toContain('pi.registerProvider("my-deepseek"');
  expect(code).toContain('name: "My DeepSeek"');
  expect(code).toContain('baseUrl: "https://api.deepseek.com/v1"');
  expect(code).toContain('apiKey: "sk-xxx"');
  expect(code).toContain('api: "openai-completions"');
});

test("generateProviderExtension：用户显式 reasoning 覆盖目录与默认（目录未收录的思考模型）", () => {
  // 目录查不到的思考模型（如手动添加的 deepseek-v4-flash）旧逻辑静默落 reasoning:false，
  // pi-ai 由此不给 DeepSeek 端点发 thinking:disabled → 服务端默认思考与正文共享
  // max_tokens，压缩摘要被思考吃满预算、正文为空（实测 100% 复现「摘要为空」）。
  const providers = [
    sampleProvider({
      models: [
        { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000, reasoning: true },
        { id: "deepseek-v4", contextWindow: 1000000, maxTokens: 384000 },
      ],
    }),
  ];
  const code = generateProviderExtension(providers, new Map());
  // 显式 true 透传；未配置的模型仍落默认 false，且 true 在前（逐模型独立取值）
  expect(code.indexOf("reasoning: true")).toBeGreaterThanOrEqual(0);
  expect(code.indexOf("reasoning: true")).toBeLessThan(code.indexOf("reasoning: false"));
});

test("generateProviderExtension：用户显式 reasoning:false 优先于目录 reasoning:true", () => {
  // 「用户显式配置优先」哲学（对齐 maxTokens/supportsVision）：boolean 即显式意图。
  const providers = [
    sampleProvider({
      models: [{ id: "deepseek-chat", contextWindow: 64000, maxTokens: 4096, reasoning: false }],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "my-deepseek/deepseek-chat",
      {
        contextWindow: 64000,
        maxTokens: 4096,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "DeepSeek Chat",
        baseUrl: "https://api.deepseek.com/v1",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  expect(code).toContain("reasoning: false");
  expect(code).not.toContain("reasoning: true");
});

test("generateProviderExtension：内置目录有 baseUrl 时优先用内置（纠正缺 /v1 的脏数据）", () => {
  // 模拟 opencode-go：provider.baseUrl 不带 /v1，但内置目录里该模型带 /v1
  const providers = [
    sampleProvider({
      id: "p1",
      name: "OpenCode Zen Go",
      slug: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go",
      models: [
        { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "opencode-go/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "deepseek-v4-flash",
        baseUrl: "https://opencode.ai/zen/go/v1",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  // 应使用内置目录的 /v1 baseUrl，而非 provider.baseUrl 的不带 /v1
  expect(code).toContain('baseUrl: "https://opencode.ai/zen/go/v1"');
  expect(code).not.toContain('baseUrl: "https://opencode.ai/zen/go"');
});

test("generateProviderExtension：用户显式配置 maxTokens 优先于内置目录（回归：第三方端点 deepseek-v4-flash 目录 393216 超服务端上限 131072，所有请求 400）", () => {
  // 用户在设置页把 maxTokens 改成端点实际支持的 131072；
  // 目录标称 393216 是 OpenRouter 官方端点的值，第三方兼容端点不认。
  const providers = [
    sampleProvider({
      id: "p1",
      models: [
        { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 131072 },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "my-deepseek/deepseek-v4-flash",
      {
        contextWindow: 1048576,
        maxTokens: 393216,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "deepseek-v4-flash",
        baseUrl: "https://api.deepseek.com/v1",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  // 用户显式配置的 maxTokens 必须生效，不被目录值覆盖
  expect(code).toContain("maxTokens: 131072");
  expect(code).not.toContain("maxTokens: 393216");
  // contextWindow 维持目录优先（目录 1048576 盖过用户 1000000，防压缩回归的既有语义不变）
  expect(code).toContain("contextWindow: 1048576");
});

test("generateProviderExtension：用户未配置 maxTokens（0）时回落内置目录值（行为不变）", () => {
  const providers = [
    sampleProvider({
      id: "p1",
      models: [{ id: "deepseek-v4-flash", contextWindow: 0, maxTokens: 0 }],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "my-deepseek/deepseek-v4-flash",
      {
        contextWindow: 1048576,
        maxTokens: 384000,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "deepseek-v4-flash",
        baseUrl: "https://api.deepseek.com/v1",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  expect(code).toContain("maxTokens: 384000");
});

test("generateProviderExtension：透传内置目录 thinkingLevelMap（回归：glm-5.3-flash 始终思考模型丢失 off:null 声明导致智谱 400 1210）", () => {
  // glm-5.3-flash 是“始终思考”模型，目录声明 off:null/medium:null（仅支持 low/high/max）。
  // 生成 extension 时若丢失该字段，pi 侧钳制失效，“关闭思考”被原样发成
  // thinking:{type:"disabled"}，智谱拒绝：该模型始终思考，不支持关闭思考。
  const providers = [
    sampleProvider({
      id: "p1",
      name: "智谱",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      models: [{ id: "glm-5.3-flash", contextWindow: 1000000, maxTokens: 131072 }],
    }),
  ];
  const [{ slug }] = slugifyProviders(providers);
  const sdkModelMap = new Map([
    [
      `${slug}/glm-5.3-flash`,
      {
        contextWindow: 1000000,
        maxTokens: 131072,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "GLM-5.3-Flash",
        baseUrl: "https://open.bigmodel.cn/api/paas/v4",
        api: "openai-completions",
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: "low",
          medium: null,
          high: "high",
          xhigh: null,
          max: "max",
        },
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  // thinkingLevelMap 必须原样透传（off:null 是钳制依据，不可丢弃）
  expect(code).toContain("thinkingLevelMap");
  expect(code).toContain('"off":null');
  expect(code).toContain('"medium":null');
  // 目录中无 thinkingLevelMap 的模型不输出该字段（保持生成物干净）
  const codeNoMap = generateProviderExtension(providers, new Map());
  expect(codeNoMap).not.toContain("thinkingLevelMap");
});

test("generateProviderExtension：为每个模型注入 inputLimits（用户配置优先，缺省全局默认）", () => {
  // pi 0.87 per-model 图片输入限制：兜底 kernel 入口压缩未覆盖的链路（pi read 读图、
  // 工具结果截图等直接进历史）。缺省 profile 数值对齐 agent-manager 入口压缩：
  // 4K 宽 + 4.5MB base64（≈3.375MB 原始，Anthropic 5MB base64 限制留余量）。
  const providers = [
    sampleProvider({
      models: [
        { id: "m-default", contextWindow: 128000, maxTokens: 4096 },
        {
          id: "m-custom",
          contextWindow: 128000,
          maxTokens: 4096,
          inputLimits: { images: { resize: { maxWidth: 1024, maxBytes: 1_000_000 } } },
        },
      ],
    }),
  ];
  const code = generateProviderExtension(providers, new Map());
  // 缺省模型落全局默认 profile（JSON.stringify 数字无空格，子串断言稳定）
  expect(code).toContain('"maxWidth":4096');
  expect(code).toContain('"maxBytes":4500000');
  expect(code).toContain('"jpegQuality":85');
  // 用户显式配置优先，不被默认覆盖
  expect(code).toContain('"maxWidth":1024');
  expect(code).toContain('"maxBytes":1000000');
  // 生成器版本 bump 到 6（oauth provider 不注入 apiKey；stale 判定据此强制重生成）
  expect(code).toContain(`generator-version: ${EXTENSION_GENERATOR_VERSION}`);
});

test("generateProviderExtension：anthropic-messages provider 不采用其他 api 分节的目录 baseUrl", () => {
  // 回归：opencode-go 的 deepseek-v4-flash 在内置目录里只挂在 openai-completions 分节
  // （baseUrl 带 /v1），provider 配的是 anthropic-messages——Anthropic SDK 会自己拼
  // /v1/messages，若沿用目录的 /v1 baseUrl 会打成 /v1/v1/messages 404。
  const providers = [
    sampleProvider({
      id: "p1",
      name: "OpenCode Zen Go",
      slug: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go",
      api: "anthropic-messages",
      models: [
        { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "opencode-go/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "DeepSeek V4 Flash",
        baseUrl: "https://opencode.ai/zen/go/v1",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  // api 不匹配 → 回退 provider.baseUrl（不带 /v1）
  expect(code).toContain('baseUrl: "https://opencode.ai/zen/go"');
  expect(code).not.toContain('baseUrl: "https://opencode.ai/zen/go/v1"');
  // 元数据（contextWindow 等）不受 api 过滤影响，仍可用目录值
  expect(code).toContain("contextWindow: 1000000");
});

test("generateProviderExtension：同名模型跨 provider 不互相污染 baseUrl", () => {
  // deepseek 和 opencode-go 都有 deepseek-v4-flash，但 baseUrl 不同
  const deepseek = sampleProvider({
    id: "p1",
    name: "DeepSeek",
    slug: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    models: [
      { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
    ],
  });
  const opencode = sampleProvider({
    id: "p2",
    name: "OpenCode Zen Go",
    slug: "opencode-go",
    baseUrl: "https://opencode.ai/zen/go",
    models: [
      { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
    ],
  });
  const sdkModelMap = new Map([
    [
      "deepseek/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "DeepSeek V4 Flash",
        baseUrl: "https://api.deepseek.com",
        api: "openai-completions",
      },
    ],
    [
      "opencode-go/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "DeepSeek V4 Flash",
        baseUrl: "https://opencode.ai/zen/go/v1",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension([deepseek, opencode], sdkModelMap);
  // 各自用各自的 baseUrl
  expect(code).toContain('baseUrl: "https://api.deepseek.com"');
  expect(code).toContain('baseUrl: "https://opencode.ai/zen/go/v1"');
});

test("generateProviderExtension：内置目录无该模型时回退 provider.baseUrl", () => {
  const providers = [
    sampleProvider({
      id: "p1",
      name: "自定义",
      baseUrl: "https://my.custom.com/v1",
      models: [{ id: "custom-model", contextWindow: 64000, maxTokens: 4096 }],
    }),
  ];
  const code = generateProviderExtension(providers, new Map());
  expect(code).toContain('baseUrl: "https://my.custom.com/v1"');
});

test("generateProviderExtension 包含所有模型（SDK 查找不到时回退用户配置参数）", () => {
  const code = generateProviderExtension([sampleProvider()], new Map());
  expect(code).toContain('id: "deepseek-chat"');
  expect(code).toContain('id: "deepseek-reasoner"');
  // SDK 找不到模型时回退用户配置的 contextWindow / maxTokens（不再静默落 128000 默认值，
  // 否则 pi 会按错误窗口提前触发自动压缩）
  expect(code).toContain("contextWindow: 64000");
  expect(code).toContain("maxTokens: 4096");
});

test("generateProviderExtension：重名 slug 的第二个 provider 回退用户配置（回归：默认 128000 窗口误触发自动压缩）", () => {
  // providers.json 里两个 provider 都解析为 opencode-go，第二个去重为 opencode-go-2；
  // sdkModelMap 只含第一个 provider 的复合键时，第二个 provider 的模型查询落空，
  // 必须回退用户配置（1M）而非 DEFAULT_SDK_MODEL（128000）。
  const p1 = sampleProvider({
    id: "p1",
    name: "OpenCode Zen Go",
    slug: "opencode-go",
    models: [
      { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
    ],
  });
  const p2 = sampleProvider({
    id: "p2",
    name: "OpenCode Go 1",
    slug: "opencode-go",
    models: [
      { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
    ],
  });
  const sdkModelMap = new Map([
    [
      "opencode-go/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "DeepSeek V4 Flash",
        baseUrl: "https://opencode.ai/zen/go/v1",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension([p1, p2], sdkModelMap);
  const second = code.slice(code.indexOf('registerProvider("opencode-go-2"'));
  expect(second).toContain("contextWindow: 1000000");
  expect(second).toContain("maxTokens: 384000");
});

test("generateProviderExtension 空列表生成空工厂", () => {
  const code = generateProviderExtension([], new Map());
  // 空列表也要是合法的 extension（含 import + 工厂函数，只是不注册任何 provider）
  expect(code).toContain("export default function");
});

test("generateProviderExtension anthropic 格式正确映射", () => {
  const code = generateProviderExtension(
    [sampleProvider({ api: "anthropic-messages" })],
    new Map(),
  );
  expect(code).toContain('api: "anthropic-messages"');
});

test("generateProviderExtension SDK 查不到模型时 reasoning 默认 false", () => {
  const code = generateProviderExtension([sampleProvider()], new Map());
  // SDK 找不到模型时 reasoning 默认 false（由 DEFAULT_SDK_MODEL 决定）
  expect(code).toContain("reasoning: false");
});

test("ensureProviderExtensionRegistered 写 extension 文件到指定目录", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-ext-" + Math.random().toString(36).slice(2),
  );
  const generatedDir = join(dir, "generated");
  try {
    const { ProviderStore } = await import("../src/provider-store");
    const store = new ProviderStore(join(dir, "providers.json"));
    await store.save(sampleProvider());

    await ensureProviderExtensionRegistered(store, generatedDir);

    // extension 文件生成到注入的输出目录（不触碰真实 GENERATED_DIR）
    const extFile = join(generatedDir, "provider-extension.ts");
    expect(existsSync(extFile)).toBe(true);
    const code = readFileSync(extFile, "utf8");
    expect(code).toContain('registerProvider("my-deepseek"');
    // 头部带生成器版本标记（stale 判定据此在升级后强制重生成）
    expect(code).toContain(
      `// generator-version: ${EXTENSION_GENERATOR_VERSION}`,
    );

    // 不再写 settings.json.packages（迁移后改由 additionalExtensionPaths 注入）
    expect(existsSync(join(dir, "settings.json"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureProviderExtensionRegistered：重名 slug provider 从目录裸 id 回退命中（回归：opencode-go-2 落默认 128000 窗口）", async () => {
  // 真实目录回归：两个 provider 同 slug（opencode-go），第二个去重为 opencode-go-2。
  // 目录按 opencode-go-2 过滤必然落空，应回退裸 id 匹配命中 opencode-go 的目录条目
  // （deepseek-v4.1-flash：contextWindow 1000000 / maxTokens 384000 / reasoning true）。
  // 夹具模型：pi-ai 1.6.0 从 opencode-go 目录移除了 deepseek-v4-flash（改用 -0731 /
  // v4.1-flash），此处跟随目录换用仍在册的 v4.1-flash，断言的三个值不变——
  // 用例要锁的是「派生 slug 回退裸 id」这条逻辑，不是某个具体模型的存续。
  const dir = join(
    import.meta.dir,
    ".tmp-ext-" + Math.random().toString(36).slice(2),
  );
  const generatedDir = join(dir, "generated");
  try {
    const { ProviderStore } = await import("../src/provider-store");
    const store = new ProviderStore(join(dir, "providers.json"));
    await store.save(
      sampleProvider({
        id: "p1",
        name: "OpenCode Zen Go",
        slug: "opencode-go",
        models: [
          {
            id: "deepseek-v4.1-flash",
            contextWindow: 1000000,
            maxTokens: 384000,
          },
        ],
      }),
    );
    await store.save(
      sampleProvider({
        id: "p2",
        name: "OpenCode Go 1",
        slug: "opencode-go",
        models: [
          {
            id: "deepseek-v4.1-flash",
            contextWindow: 1000000,
            maxTokens: 384000,
          },
        ],
      }),
    );

    await ensureProviderExtensionRegistered(store, generatedDir);

    const code = readFileSync(
      join(generatedDir, "provider-extension.ts"),
      "utf8",
    );
    const second = code.slice(code.indexOf('registerProvider("opencode-go-2"'));
    expect(second).toContain("contextWindow: 1000000");
    expect(second).toContain("maxTokens: 384000");
    expect(second).toContain("reasoning: true");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- extensionCoversProvider：校验 extension 文件是否覆盖了子智能体所需的 provider slug ----

test("extensionCoversProvider: 文件不存在返回 false", () => {
  expect(
    extensionCoversProvider(
      join(
        GENERATED_DIR,
        "nonexistent-" + Math.random().toString(36).slice(2) + ".ts",
      ),
      "deepseek",
    ),
  ).toBe(false);
});

test("extensionCoversProvider: 空壳 extension（无 registerProvider）对任意 slug 返回 false", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-cover-" + Math.random().toString(36).slice(2),
  );
  try {
    const emptyExt = join(dir, "empty.ts");
    await mkdir(dir, { recursive: true });
    await writeFile(emptyExt, "export default function(pi){}\n", "utf8");
    expect(extensionCoversProvider(emptyExt, "deepseek")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extensionCoversProvider: 含目标 slug 的 registerProvider 返回 true", async () => {
  const code = generateProviderExtension([sampleProvider()], new Map()); // slug = my-deepseek
  const dir = join(
    import.meta.dir,
    ".tmp-cover2-" + Math.random().toString(36).slice(2),
  );
  try {
    const extFile = join(dir, "ext.ts");
    await mkdir(dir, { recursive: true });
    await writeFile(extFile, code, "utf8");
    expect(extensionCoversProvider(extFile, "my-deepseek")).toBe(true);
    // 其它 slug 仍返回 false
    expect(extensionCoversProvider(extFile, "openai")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureProviderExtensionRegistered 多次调用覆盖式重写并反映最新 providers", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-ext2-" + Math.random().toString(36).slice(2),
  );
  const generatedDir = join(dir, "generated");
  try {
    const { ProviderStore } = await import("../src/provider-store");
    const store = new ProviderStore(join(dir, "providers.json"));
    await store.save(sampleProvider({ name: "First Provider" }));

    await ensureProviderExtensionRegistered(store, generatedDir);
    await ensureProviderExtensionRegistered(store, generatedDir); // 二次调用（覆盖，不报错）

    // 更新 provider 后再调用，文件内容应反映最新 providers
    await store.delete("p1");
    await store.save(sampleProvider({ id: "p2", name: "Second Provider" }));
    await ensureProviderExtensionRegistered(store, generatedDir);

    const extFile = join(generatedDir, "provider-extension.ts");
    const code = readFileSync(extFile, "utf8");
    expect(code).toContain('registerProvider("second-provider"');
    expect(code).not.toContain('registerProvider("first-provider"');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 预设 provider：slug 字段对齐内置 provider id（修复 Model not found 根因）----

test("slugifyProviders: provider 带 slug 字段时用 slug 而非 name 派生", () => {
  // 预设场景：name="OpenCode Zen Go"（显示名），slug="opencode-go"（内置 provider id）
  const result = slugifyProviders([
    sampleProvider({ id: "p1", name: "OpenCode Zen Go", slug: "opencode-go" }),
  ]);
  expect(result[0].slug).toBe("opencode-go");
  // 不应是从 name 派生的错误 slug
  expect(result[0].slug).not.toBe("opencode-zen-go");
});

test("generateProviderExtension: 带 slug 的 provider 生成的 extension 用 slug 注册（修复 Model not found）", () => {
  const providers = [
    sampleProvider({
      id: "p1",
      name: "OpenCode Zen Go",
      slug: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      models: [
        { id: "deepseek-v4-pro", contextWindow: 1000000, maxTokens: 384000 },
      ],
    }),
  ];
  const code = generateProviderExtension(providers, new Map());
  // 关键：用内置 provider id 注册，而非从 name 派生的 opencode-zen-go
  expect(code).toContain('pi.registerProvider("opencode-go"');
  expect(code).not.toContain('pi.registerProvider("opencode-zen-go"');
  // 显示名仍写入 name 字段（供 pi UI 展示）
  expect(code).toContain('name: "OpenCode Zen Go"');
});

test("slugifyProviders: 两个预设指向同一内置 slug 时第二个加后缀", () => {
  const result = slugifyProviders([
    sampleProvider({ id: "p1", name: "DeepSeek A", slug: "deepseek" }),
    sampleProvider({ id: "p2", name: "DeepSeek B", slug: "deepseek" }),
  ]);
  expect(result[0].slug).toBe("deepseek");
  expect(result[1].slug).toBe("deepseek-2");
});

test("slugifyProviders: slug 为 undefined 时 fallback 到 name 派生（向后兼容）", () => {
  const result = slugifyProviders([
    sampleProvider({ id: "p1", name: "My Custom Provider" }), // 无 slug 字段
  ]);
  expect(result[0].slug).toBe("my-custom-provider");
});

// ---- resolveProviderBaseUrl：测试连接用内置目录 baseUrl 纠正缺 /v1 的旧值 ----

function catalogModel(overrides: Record<string, unknown> = {}): any {
  return {
    provider: "opencode-go",
    id: "deepseek-v4-flash",
    baseUrl: "https://opencode.ai/zen/go/v1",
    contextWindow: 1000000,
    maxTokens: 384000,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    name: "deepseek-v4-flash",
    ...overrides,
  };
}

test("resolveProviderBaseUrl：slug 匹配内置目录，返回带 /v1 的 baseUrl（纠正缺后缀旧值）", () => {
  const url = resolveProviderBaseUrl(
    "opencode-go",
    ["deepseek-v4-flash"],
    "https://opencode.ai/zen/go",
    [catalogModel()],
  );
  expect(url).toBe("https://opencode.ai/zen/go/v1");
});

test("resolveProviderBaseUrl：同名模型跨 provider 不污染（按 slug 过滤）", () => {
  const allModels = [
    catalogModel({ provider: "deepseek", baseUrl: "https://api.deepseek.com" }),
    catalogModel({
      provider: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
    }),
  ];
  const url = resolveProviderBaseUrl(
    "opencode-go",
    ["deepseek-v4-flash"],
    "https://opencode.ai/zen/go",
    allModels,
  );
  expect(url).toBe("https://opencode.ai/zen/go/v1");
});

test("resolveProviderBaseUrl：找不到则回退用户配置的 baseUrl（去尾斜杠）", () => {
  const url = resolveProviderBaseUrl(
    "unknown-provider",
    ["unknown-model"],
    "https://example.com/api/",
    [],
  );
  expect(url).toBe("https://example.com/api");
});

test("resolveProviderBaseUrl：传 api 时忽略其他 api 分节的目录条目", () => {
  // 内置目录按 api 分节：同 slug 下 anthropic-messages 不带 /v1、openai-completions 带 /v1
  const allModels = [
    catalogModel({
      api: "anthropic-messages",
      baseUrl: "https://opencode.ai/zen/go",
    }),
    catalogModel({
      api: "openai-completions",
      baseUrl: "https://opencode.ai/zen/go/v1",
    }),
  ];
  // openai-completions 只认带 /v1 的条目
  expect(
    resolveProviderBaseUrl(
      "opencode-go",
      ["deepseek-v4-flash"],
      "https://opencode.ai/zen/go",
      allModels,
      "openai-completions",
    ),
  ).toBe("https://opencode.ai/zen/go/v1");
  // anthropic-messages 分节条目与用户配置的 baseUrl 无关时，尊重用户配置
  expect(
    resolveProviderBaseUrl(
      "opencode-go",
      ["deepseek-v4-flash"],
      "https://fallback.example.com",
      allModels,
      "anthropic-messages",
    ),
  ).toBe("https://fallback.example.com");
  // 该 api 分节没有此模型时回退用户配置
  expect(
    resolveProviderBaseUrl(
      "opencode-go",
      ["deepseek-v4-flash"],
      "https://fallback.example.com",
      [catalogModel({ api: "openai-completions" })],
      "anthropic-messages",
    ),
  ).toBe("https://fallback.example.com");
});

// ---- 回归：用户把预设 provider 的 baseUrl 改成自建网关（tokenhub）时不得被目录覆盖 ----

test("resolveProviderBaseUrl：用户改成无关网关地址时保留用户配置（tokenhub 401 回归）", () => {
  // 用户选 DeepSeek 预设（slug=deepseek，模型 deepseek-v4-flash 在目录中存在），
  // 但把 baseUrl 改成 tokenhub 自建网关。目录值 https://api.deepseek.com 与用户地址
  // 无关，若覆盖会把 tokenhub 的 key 发到 DeepSeek → 401 Authentication Fails。
  const allModels = [
    catalogModel({
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      api: "openai-completions",
    }),
  ];
  const url = resolveProviderBaseUrl(
    "deepseek",
    ["deepseek-v4-flash"],
    "https://tokenhub.tencentmaas.com/v1",
    allModels,
    "openai-completions",
  );
  expect(url).toBe("https://tokenhub.tencentmaas.com/v1");
});

test("resolveProviderBaseUrl：用户配置仅缺 /v1 后缀时仍用目录值纠正", () => {
  const allModels = [
    catalogModel({
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      api: "openai-completions",
    }),
  ];
  const url = resolveProviderBaseUrl(
    "deepseek",
    ["deepseek-v4-flash"],
    "https://api.deepseek.com",
    allModels,
    "openai-completions",
  );
  expect(url).toBe("https://api.deepseek.com/v1");
});

test("存量 kimi-coding 配置（anthropic-messages，无 /v1）在新目录下 baseUrl 解析正确", () => {
  const allModels = [
    // pi 1.3.0 内置目录：kimi-coding 已切 openai-completions，baseUrl 带 /v1
    {
      id: "kimi-for-coding", provider: "kimi-coding", api: "openai-completions",
      baseUrl: "https://api.kimi.com/coding/v1", name: "", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 256000, maxTokens: 16384,
    },
  ] as any;
  // 用户存量配置 api 为 anthropic-messages：按 api 分节匹配落空 → 保留用户 baseUrl
  const legacy = resolveProviderBaseUrl(
    "kimi-coding", ["kimi-for-coding"], "https://api.kimi.com/coding", allModels, "anthropic-messages",
  );
  expect(legacy).toBe("https://api.kimi.com/coding");
  // 新配置 api 为 openai-completions：同源互为前缀 → 采用目录带 /v1 的值，且不出现 /v1/v1
  const fresh = resolveProviderBaseUrl(
    "kimi-coding", ["kimi-for-coding"], "https://api.kimi.com/coding", allModels, "openai-completions",
  );
  expect(fresh).toBe("https://api.kimi.com/coding/v1");
  expect(resolveEffectiveBaseUrl("https://api.kimi.com/coding", "https://api.kimi.com/coding/v1"))
    .toBe("https://api.kimi.com/coding/v1");
});

test("generateProviderExtension：用户改成无关网关地址时生成的 extension 保留用户 baseUrl", () => {
  const providers = [
    sampleProvider({
      id: "p1",
      name: "DeepSeek",
      slug: "deepseek",
      baseUrl: "https://tokenhub.tencentmaas.com/v1",
      models: [
        { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "deepseek/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "DeepSeek V4 Flash",
        baseUrl: "https://api.deepseek.com",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  // 真实聊天请求也必须打到 tokenhub，而不是目录里的 api.deepseek.com
  expect(code).toContain('baseUrl: "https://tokenhub.tencentmaas.com/v1"');
  expect(code).not.toContain('baseUrl: "https://api.deepseek.com"');
});

test("generateProviderExtension：自建网关端点的 reasoning 模型显式关闭 developer role（tokenhub 400 回归）", () => {
  // pi 的 detectCompat 只识别已知 provider/baseUrl；tokenhub 等自建网关被当作标准
  // OpenAI 端点 → reasoning 模型的 system prompt 以 developer role 发送 → 网关 400。
  const providers = [
    sampleProvider({
      id: "p1",
      name: "腾讯云",
      slug: "deepseek",
      baseUrl: "https://tokenhub.tencentmaas.com/v1",
      models: [
        { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "deepseek/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "DeepSeek V4 Flash",
        baseUrl: "https://api.deepseek.com",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  expect(code).toContain('compat: {"supportsDeveloperRole":false}');
});

test("generateProviderExtension：内置目录模型的 compat 透传（回归：OpenCode Go 网关要求 assistant 消息回传 reasoning_content，多轮 400）", () => {
  // pi 内置目录为 opencode-go 的 deepseek-v4-flash 显式声明了
  // compat.requiresReasoningContentOnAssistantMessages；生成 extension 时若
  // 丢弃该字段，pi 的 detectCompat（仅认 deepseek 官方端点）会漏配 → 多轮
  // 请求不回传 reasoning_content → 网关 400（invalid_request_error）。
  const providers = [
    sampleProvider({
      id: "p1",
      name: "OpenCode Go",
      slug: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      models: [
        { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "opencode-go/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "DeepSeek V4 Flash",
        baseUrl: "https://opencode.ai/zen/go/v1",
        api: "openai-completions",
        compat: {
          requiresReasoningContentOnAssistantMessages: true,
          thinkingFormat: "deepseek",
        },
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  // compat 原样透传到生成的模型对象
  expect(code).toContain(
    `compat: ${JSON.stringify({
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
    })}`,
  );
});

test("generateProviderExtension：目录无 compat 且官方端点时不输出 compat 字段（保持 pi 自动探测）", () => {
  const providers = [
    sampleProvider({
      id: "p1",
      name: "DeepSeek",
      slug: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      models: [
        { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "deepseek/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "DeepSeek V4 Flash",
        baseUrl: "https://api.deepseek.com",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  expect(code).not.toContain("supportsDeveloperRole");
});

// ---- 回归：页面 supportsVision 开关必须真正影响生成的 input 字段 ----
// 断点背景：pi 引擎用 model.input.includes("image") 裁决图片是否进请求，而
// provider-extension 生成模型时 input 只取 SDK 目录值（sdk?.input ?? ["text"]），
// 完全忽略用户显式配置的 supportsVision。导致模型 ID 不在目录里（如自定义 vision
// 变体）时即便用户勾了「图片」开关，图片仍被 pi 降级为 (image omitted)。

test("generateProviderExtension：supportsVision=true 且目录无此模型 → input 含 image", () => {
  // 复现用户场景：模型 ID 不在 pi 目录（sdk 查不到，input 会落默认 ["text"]），
  // 但用户在页面勾了「图片」（supportsVision: true）——应生成 input: ["text","image"]。
  const providers = [
    sampleProvider({
      id: "p1",
      name: "OpenCode Zen Go",
      slug: "opencode-go",
      models: [
        {
          id: "deepseek-v4-flash-vision-exp",
          contextWindow: 1000000,
          maxTokens: 384000,
          supportsVision: true,
        },
      ],
    }),
  ];
  const code = generateProviderExtension(providers, new Map());
  expect(code).toContain('input: ["text","image"]');
});

test("generateProviderExtension：supportsVision=true 且目录已含 image → 不重复添加", () => {
  const providers = [
    sampleProvider({
      id: "p1",
      name: "NVIDIA",
      slug: "nvidia",
      models: [
        {
          id: "google/gemma-3-12b-it",
          contextWindow: 131072,
          maxTokens: 16384,
          supportsVision: true,
        },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "nvidia/google/gemma-3-12b-it",
      {
        contextWindow: 131072,
        maxTokens: 16384,
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "Google Gemma 3 12B IT",
        baseUrl: "https://integrate.api.nvidia.com/v1",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  // 只出现一次 image，不出现 ["text","image","image"]
  expect(code).toContain('input: ["text","image"]');
  expect(code).not.toContain('"image","image"');
});

test("generateProviderExtension：supportsVision=false → input 剔除 image（纯文本）", () => {
  const providers = [
    sampleProvider({
      id: "p1",
      name: "NVIDIA",
      slug: "nvidia",
      models: [
        {
          id: "google/gemma-3-12b-it",
          contextWindow: 131072,
          maxTokens: 16384,
          supportsVision: false,
        },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "nvidia/google/gemma-3-12b-it",
      {
        contextWindow: 131072,
        maxTokens: 16384,
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "Google Gemma 3 12B IT",
        baseUrl: "https://integrate.api.nvidia.com/v1",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  expect(code).toContain('input: ["text"]');
  expect(code).not.toContain('"image"');
});

test("generateProviderExtension：supportsVision 未设置 → 跟随目录默认（行为不变）", () => {
  // 用户在页面没勾过「图片」（supportsVision undefined），目录里是纯文本 → 保持 ["text"]
  const providers = [
    sampleProvider({
      id: "p1",
      name: "DeepSeek",
      slug: "deepseek",
      models: [
        { id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
      ],
    }),
  ];
  const sdkModelMap = new Map([
    [
      "deepseek/deepseek-v4-flash",
      {
        contextWindow: 1000000,
        maxTokens: 384000,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: "deepseek-v4-flash",
        baseUrl: "https://api.deepseek.com",
        api: "openai-completions",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkModelMap);
  expect(code).toContain('input: ["text"]');
  expect(code).not.toContain('"image"');
});

// ---- isProviderExtensionStale：派发前兜底（版本标记 + mtime），过期则重生成 ----

async function writeFileWithMtime(
  file: string,
  content: string,
  mtimeMs: number,
): Promise<void> {
  await writeFile(file, content, "utf8");
  await utimes(file, new Date(mtimeMs), new Date(mtimeMs));
}

test("isProviderExtensionStale: providers.json 比 extension 更新 → true（手改场景）", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-stale-" + Math.random().toString(36).slice(2),
  );
  try {
    const providersFile = join(dir, "providers.json");
    const extFile = join(dir, "provider-extension.ts");
    await mkdir(dir, { recursive: true });
    await writeFileWithMtime(extFile, "old-extension", 1000);
    await writeFileWithMtime(providersFile, "new-providers", 2000);
    expect(await isProviderExtensionStale(providersFile, extFile)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isProviderExtensionStale: extension 比 providers.json 更新 → false（已同步）", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-stale2-" + Math.random().toString(36).slice(2),
  );
  try {
    const providersFile = join(dir, "providers.json");
    const extFile = join(dir, "provider-extension.ts");
    await mkdir(dir, { recursive: true });
    await writeFileWithMtime(providersFile, "providers", 2000);
    await writeFileWithMtime(
      extFile,
      `// generator-version: ${EXTENSION_GENERATOR_VERSION}\nextension`,
      3000,
    );
    expect(await isProviderExtensionStale(providersFile, extFile)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isProviderExtensionStale: extension 版本标记低于当前版本 → true（wa-pi 升级后模板修复强制落地）", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-stale6-" + Math.random().toString(36).slice(2),
  );
  try {
    const providersFile = join(dir, "providers.json");
    const extFile = join(dir, "provider-extension.ts");
    await mkdir(dir, { recursive: true });
    await writeFileWithMtime(
      extFile,
      "// generator-version: 1\nextension",
      3000,
    );
    await writeFileWithMtime(providersFile, "providers", 2000);
    expect(await isProviderExtensionStale(providersFile, extFile)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isProviderExtensionStale: extension 无版本标记（旧生成器产物）→ true", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-stale7-" + Math.random().toString(36).slice(2),
  );
  try {
    const providersFile = join(dir, "providers.json");
    const extFile = join(dir, "provider-extension.ts");
    await mkdir(dir, { recursive: true });
    await writeFileWithMtime(extFile, "extension", 3000);
    await writeFileWithMtime(providersFile, "providers", 2000);
    expect(await isProviderExtensionStale(providersFile, extFile)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isProviderExtensionStale: providers.json 不存在 → false（无配置）", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-stale3-" + Math.random().toString(36).slice(2),
  );
  try {
    const providersFile = join(dir, "providers.json"); // 不存在
    const extFile = join(dir, "provider-extension.ts");
    await mkdir(dir, { recursive: true });
    await writeFileWithMtime(extFile, "extension", 1000);
    expect(await isProviderExtensionStale(providersFile, extFile)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isProviderExtensionStale: extension 不存在而 providers 存在 → true（需生成）", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-stale4-" + Math.random().toString(36).slice(2),
  );
  try {
    const providersFile = join(dir, "providers.json");
    const extFile = join(dir, "provider-extension.ts"); // 不存在
    await mkdir(dir, { recursive: true });
    await writeFileWithMtime(providersFile, "providers", 1000);
    expect(await isProviderExtensionStale(providersFile, extFile)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isProviderExtensionStale: 两者 mtime 相同 → true（>= 边界，幂等重生成）", async () => {
  const dir = join(
    import.meta.dir,
    ".tmp-stale5-" + Math.random().toString(36).slice(2),
  );
  try {
    const providersFile = join(dir, "providers.json");
    const extFile = join(dir, "provider-extension.ts");
    await mkdir(dir, { recursive: true });
    await writeFileWithMtime(providersFile, "providers", 5000);
    await writeFileWithMtime(extFile, "extension", 5000);
    expect(await isProviderExtensionStale(providersFile, extFile)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== pi-messages 与 oauth 接入方式（模型配置接入账号登录）=====

test("generateProviderExtension：pi-messages provider 透传 api，baseUrl 取目录同源值", () => {
  const providers = [
    sampleProvider({
      id: "r1",
      name: "Radius",
      slug: "radius",
      baseUrl: "https://radius.pi.dev/v1",
      apiKey: "",
      api: "pi-messages",
      auth: "oauth",
      models: [{ id: "deepseek-v4.1-flash", contextWindow: 1000000, maxTokens: 131072 }],
    }),
  ];
  const sdkMap = new Map([
    [
      "radius/deepseek-v4.1-flash",
      {
        contextWindow: 1000000,
        maxTokens: 131072,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0.15, output: 0.6, cacheRead: 0.03, cacheWrite: 0 },
        name: "DeepSeek V4.1 Flash",
        baseUrl: "https://radius.pi.dev/v1",
        api: "pi-messages",
      },
    ],
  ]);
  const code = generateProviderExtension(providers, sdkMap);
  expect(code).toContain('api: "pi-messages"');
  expect(code).toContain('baseUrl: "https://radius.pi.dev/v1"');
});

test("generateProviderExtension：oauth provider 不注入 apiKey（凭证交给 auth.json）", () => {
  const code = generateProviderExtension([sampleProvider({ auth: "oauth", apiKey: "" })], new Map());
  expect(code).not.toContain("apiKey:");
});

test("generateProviderExtension：api-key provider 仍然注入 apiKey", () => {
  const code = generateProviderExtension([sampleProvider()], new Map());
  expect(code).toContain('apiKey: "sk-xxx"');
});
