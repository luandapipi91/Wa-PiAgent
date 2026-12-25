import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "../../i18n/useTranslation";
import { TagInput } from "../ui/TagInput";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { ProviderLoginModal } from "./ProviderLoginModal";
import { useProvidersStore } from "../../store/providers";
import { useToastStore } from "../../store/toast";
import { formatKernelError } from "../../util/kernel-error";
import { api } from "../../api-client";
import type {
  ModelProvider,
  ProviderApi,
  ProviderAuthKind,
  ProviderModel,
  ModelPreset,
} from "@wa-pi/shared";

interface Props {
  initial?: ModelProvider; // 编辑时传，新增时不传
  onSaved: () => void; // 保存成功后回调
  onCancel?: () => void; // 不传则不渲染「取消」按钮（向导场景）
}

const DEFAULT_CONTEXT = 128000;
const DEFAULT_MAX_TOKENS = 4096;

/**
 * 预设目录的 token 数字格式化。远程目录里混着 classifier/image 条目，它们没有
 * contextWindow / maxTokens；直接 `.toLocaleString()` 会读 undefined 把整页刷成错误页。
 */
function formatTokens(n: number | undefined): string {
  return typeof n === "number" ? n.toLocaleString() : "—";
}

/** 供应商表单主体（预设/字段/模型/测试/保存），供设置弹窗与初始化向导复用 */
export function ProviderForm({ initial, onSaved, onCancel }: Props) {
  const save = useProvidersStore((s) => s.save);
  const test = useProvidersStore((s) => s.test);
  const { t } = useTranslation();

  const [name, setName] = useState(initial?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState(initial?.apiKey ?? "");
  const [providerApi, setProviderApi] = useState<ProviderApi>(
    initial?.api ?? "openai-completions",
  );
  // 接入方式：缺省 api-key（兼容存量）；oauth 时凭证在 auth.json，不填 key
  const [authKind, setAuthKind] = useState<ProviderAuthKind>(
    initial?.auth ?? "api-key",
  );
  /**
   * 「账号登录」只对支持 OAuth 的供应商开放（放在 slug/presets 声明之后求值）：
   * 预设来自 pi 内置目录时看 supportsOAuth；已在用 OAuth 的存量条目允许继续编辑。
   * 自定义供应商（无 slug）不支持——pi 不知道它的 OAuth 端点。
   */

  const [modelIds, setModelIds] = useState<string[]>(
    initial?.models.map((m) => m.id) ?? [],
  );
  // 模型长度配置：key = modelId
  const [modelConfigs, setModelConfigs] = useState<
    Record<string, ProviderModel>
  >(Object.fromEntries((initial?.models ?? []).map((m) => [m.id, m])));
  const [testStatus, setTestStatus] = useState<{
    state: "idle" | "testing" | "ok" | "fail";
    error?: string;
  }>({ state: "idle" });

  // provider slug：对齐内置 provider id（如 opencode-go）。
  // 选预设时 = preset.key；自定义/清除预设时为空，由 kernel fallback 到 name 派生。
  const [slug, setSlug] = useState<string | undefined>(initial?.slug);

  // 供应商预设（可搜索）
  const [presets, setPresets] = useState<ModelPreset[]>([]);
  const [selectedPresetKey, setSelectedPresetKey] = useState<string>("");
  const [presetSearch, setPresetSearch] = useState("");
  const [showPresetDropdown, setShowPresetDropdown] = useState(false);
  const presetContainerRef = useRef<HTMLDivElement>(null);
  const filteredPresets = presetSearch
    ? presets.filter(
        (p) =>
          p.name.toLowerCase().includes(presetSearch.toLowerCase()) ||
          p.key.toLowerCase().includes(presetSearch.toLowerCase()),
      )
    : presets;
  const selectedPreset = presets.find((p) => p.key === selectedPresetKey);

  // 选了预设时只显示它支持的 API 格式（默认 api + baseUrls 里的协议族）；
  // 当前已选格式始终保留，避免存量配置的格式被藏掉；自定义供应商（无预设）全部可选。
  const presetSupportsApi = (api: ProviderApi): boolean => {
    if (!selectedPreset) return true;
    if (providerApi === api || selectedPreset.api === api) return true;
    return Boolean(selectedPreset.baseUrls && api in selectedPreset.baseUrls);
  };

  // 「账号登录」是否可选：slug 命中内置 OAuth 能力，或本身已是 oauth 存量条目
  const canUseOAuth = Boolean(
    slug && (selectedPreset?.supportsOAuth === true || initial?.auth === "oauth"),
  );

  // 模型快捷搜索
  const [modelSearch, setModelSearch] = useState("");
  const tagContainerRef = useRef<HTMLDivElement>(null);
  const [dropPos, setDropPos] = useState<{
    top: number;
    left: number;
    width: number;
  } | null>(null);
  const [tagKey, setTagKey] = useState(0);

  // 组件挂载时从 kernel 获取供应商预设列表，编辑时自动匹配预设
  useEffect(() => {
    void (async () => {
      const res = (await api.get("/api/models/presets")) as {
        presets?: ModelPreset[];
      };
      const list = res.presets ?? [];
      setPresets(list);
      // 编辑模式：优先按 slug 匹配预设，其次按 baseUrl（含各协议族地址）匹配
      if (initial) {
        const matched =
          (initial.slug && list.find((p) => p.key === initial.slug)) ||
          (initial.baseUrl &&
            list.find(
              (p) =>
                p.baseUrl === initial.baseUrl ||
                (p.baseUrls && p.baseUrls[initial.api] === initial.baseUrl),
            ));
        if (matched) setSelectedPresetKey(matched.key);
      }
    })();
  }, []);

  // 滚动时更新下拉位置
  useEffect(() => {
    if (!dropPos) return;
    const update = () => {
      if (tagContainerRef.current && modelSearch) {
        const r = tagContainerRef.current.getBoundingClientRect();
        setDropPos({ top: r.bottom + 2, left: r.left, width: r.width });
      }
    };
    window.addEventListener("scroll", update, true);
    return () => window.removeEventListener("scroll", update, true);
  }, [dropPos, modelSearch]);

  // tag 变化 → 同步 modelConfigs（新增的用默认值，删除的移除）
  const handleTagsChange = (tags: string[]) => {
    setModelIds(tags);
    setModelConfigs((prev) => {
      const next: Record<string, ProviderModel> = {};
      for (const id of tags) {
        next[id] = prev[id] ?? {
          id,
          contextWindow: DEFAULT_CONTEXT,
          maxTokens: DEFAULT_MAX_TOKENS,
        };
      }
      return next;
    });
  };

  // 选预设 → 填供应商信息（不自动填模型），模型通过快捷下拉单独添加
  const applyPreset = (key: string): void => {
    setSelectedPresetKey(key);
    setPresetSearch("");
    setShowPresetDropdown(false);
    if (!key) {
      setModelIds([]);
      setModelConfigs({});
      setShowPresetDropdown(true);
      // 清除预设 → slug 归空，后续由 kernel fallback 到 name 派生
      setSlug(undefined);
      return;
    }
    const preset = presets.find((p) => p.key === key);
    if (!preset) return;
    setName(preset.name);
    setBaseUrl(preset.baseUrl);
    setProviderApi(preset.api as ProviderApi);
    // preset.key 是内置 provider id（如 opencode-go），保存时写入 slug，
    // 让 extension 用此 slug 注册以增强内置 provider，避免 Model not found。
    setSlug(preset.key);
    // 清空已有模型，模型通过快捷下拉逐个添加
    setModelIds([]);
    setModelConfigs({});
    setModelSearch("");
    setDropPos(null);
    setTagKey((k) => k + 1);
    // apiKey 不动（新增时为空）
  };

  // 切换 API 格式：若预设里该协议族有自己的 Base URL，则跟着切过去；
  // 只在 Base URL 仍等于预设的任一协议地址（或为空）时才切，用户手改的自定义地址不动。
  const handleApiChange = (next: ProviderApi): void => {
    setProviderApi(next);
    const target = selectedPreset?.baseUrls?.[next];
    if (!selectedPreset || !target) return;
    const trimSlash = (u: string) => u.trim().replace(/\/+$/, "");
    const knownUrls = new Set(
      [selectedPreset.baseUrl, ...Object.values(selectedPreset.baseUrls ?? {})].map(trimSlash),
    );
    const cur = trimSlash(baseUrl);
    if (cur === "" || knownUrls.has(cur)) setBaseUrl(target);
  };

  // 从选中的供应商快捷添加一个模型（带预设参数）
  const addModelFromPreset = (modelId: string): void => {
    if (!modelId || !selectedPreset) return;
    const m = selectedPreset.models.find((x) => x.id === modelId);
    if (!m) return;
    if (modelIds.includes(m.id)) return;
    setModelIds((prev) => [...prev, m.id]);
    setModelConfigs((prev) => ({
      ...prev,
      [m.id]: {
        id: m.id,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        supportsVision: m.supportsVision,
      },
    }));
    setModelSearch("");
    setDropPos(null);
    setTagKey((k) => k + 1); // 强制 TagInput 重挂载清空输入
  };

  const valid =
    name.trim() && baseUrl.trim() && (authKind === "oauth" || apiKey.trim()) && modelIds.length > 0;

  const handleSave = async () => {
    if (!valid) return;
    const provider: ModelProvider = {
      id: initial?.id ?? crypto.randomUUID(),
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      apiKey: authKind === "oauth" ? "" : apiKey.trim(),
      api: providerApi,
      auth: authKind,
      models: modelIds.map((id) => modelConfigs[id]),
      // slug：预设来源 = 内置 provider id（对齐 extension 注册）；自定义时 undefined
      ...(slug ? { slug } : {}),
    };
    // 草稿登录成功但还没保存：把 draftId 一并提交，内核在保存后才写 auth.json
    await save(provider, draftId);
    onSaved();
  };

  const authStatuses = useProvidersStore((s) => s.authStatuses);
  const authStatus = slug ? authStatuses?.[slug] : undefined;

  // 新建表单里直接登录：走草稿模式（凭证暂存内核内存，保存时才写 auth.json）
  const loginStates = useProvidersStore((s) => s.loginStates);
  const login = useProvidersStore((s) => s.login);
  const switchMethod = useProvidersStore((s) => s.switchMethod);
  const discardDraft = useProvidersStore((s) => s.discardDraft);
  const answer = useProvidersStore((s) => s.answer);
  const cancel = useProvidersStore((s) => s.cancel);
  const [loginOpen, setLoginOpen] = useState(false);
  const loginState = slug ? loginStates?.[slug] : undefined;
  const draftId = loginState?.draftId;

  // 关闭/保存卸载表单时：结束进行中的登录、丢弃没提交的草稿（保存成功后是幂等空操作）
  const slugRef = useRef(slug);
  slugRef.current = slug;
  useEffect(
    () => () => {
      const st = useProvidersStore.getState();
      const cur = slugRef.current ? st.loginStates[slugRef.current] : undefined;
      if (cur?.pending && cur.loginId) void st.cancel(slugRef.current!, cur.loginId);
      if (cur?.draftId) void st.discardDraft(cur.draftId);
    },
    [],
  );

  // 切换接入方式会覆盖 auth.json 里的凭证（一个 provider 只有一份），先二次确认
  const [pendingAuthKind, setPendingAuthKind] = useState<ProviderAuthKind | null>(null);
  const requestAuthKind = (next: ProviderAuthKind) => {
    const current = authStatus?.kind;
    const willOverwrite = Boolean(authStatus?.configured) && current !== "none" && current !== next;
    if (willOverwrite) setPendingAuthKind(next);
    else setAuthKind(next);
  };

  const handleTest = async () => {
    setTestStatus({ state: "testing" });
    const result = await test({
      baseUrl,
      apiKey,
      api: providerApi,
      models: modelIds.map((id) => modelConfigs[id]),
      slug,
    });
    if (result.ok) {
      setTestStatus({ state: "ok" });
    } else {
      // 连接失败：用 toast 提示，不再 inline 显示失败文案（成功仍 inline「✓ 连接成功」）
      setTestStatus({ state: "idle" });
      // 结构化 failure（provider.httpStatus 等）按 kernelMsg 字典渲染；
      // 老路径纯 error 串原样展示（兼容）
      const { main } = formatKernelError(
        result.failure ?? { message: result.error },
      );
      useToastStore.getState().add(main, "error");
    }
  };

  return (
    <>
      <div
        className="p-4 flex flex-col gap-3 overflow-auto"
        style={{ maxHeight: "70vh" }}
      >
        <div className="flex flex-col gap-1" ref={presetContainerRef}>
          <span className="text-xs text-secondary">
            {t("settings.provider.presetLabel")}
          </span>
          <div className="relative">
            <div className="relative">
              <input
                data-testid="preset-search"
                type="text"
                value={
                  selectedPresetKey
                    ? (selectedPreset?.name ?? selectedPresetKey)
                    : presetSearch
                }
                placeholder={t("settings.provider.presetPlaceholder")}
                onChange={(e) => {
                  setPresetSearch(e.target.value);
                  setShowPresetDropdown(true);
                  if (selectedPresetKey) applyPreset("");
                }}
                onFocus={() => setShowPresetDropdown(true)}
                onBlur={() =>
                  setTimeout(() => setShowPresetDropdown(false), 150)
                }
                className="px-2 py-1.5 pr-7 rounded-sm border border-hairline bg-surface text-sm text-primary outline-none w-full"
              />
              {selectedPresetKey && (
                <button
                  data-testid="preset-clear"
                  onClick={() => applyPreset("")}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 text-tertiary hover:text-danger text-sm leading-none px-0.5"
                  tabIndex={-1}
                >
                  ×
                </button>
              )}
            </div>
            {showPresetDropdown && filteredPresets.length > 0 && (
              <div
                className="absolute left-0 right-0 mt-0.5 max-h-48 overflow-y-auto rounded-sm border border-hairline bg-surface shadow-lg z-20"
                data-testid="preset-dropdown"
              >
                {filteredPresets.map((p) => (
                  <div
                    key={p.key}
                    data-testid="preset-option"
                    data-key={p.key}
                    className={`px-2 py-1.5 text-sm cursor-pointer border-b border-hairline last:border-b-0 hover:bg-surface-hover ${p.key === selectedPresetKey ? "font-bold" : "text-primary"}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyPreset(p.key);
                    }}
                  >
                    {p.name}{" "}
                    <span className="text-tertiary text-xs">
                      {t("settings.provider.presetModelCount", {
                        count: p.models.length,
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
          {initial && (
            <span className="text-xs" style={{ color: "var(--danger)" }}>
              {t("settings.provider.presetOverwriteWarn")}
            </span>
          )}
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-secondary">
            {t("settings.provider.nameFieldLabel")}
          </span>
          <input
            data-testid="field-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="px-2 py-1.5 rounded-sm border border-hairline bg-surface text-sm text-primary outline-none"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-secondary">Base URL</span>
          <input
            data-testid="field-baseUrl"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://api.example.com/v1"
            className="px-2 py-1.5 rounded-sm border border-hairline bg-surface text-sm text-primary outline-none"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-secondary">{t("settings.provider.authKindLabel")}</span>
          <div className="flex gap-4">
            <label className="flex items-center gap-1.5 text-sm text-primary cursor-pointer">
              <input
                type="radio"
                data-testid="field-authKind-apikey"
                checked={authKind === "api-key"}
                onChange={() => requestAuthKind("api-key")}
              />
              {t("settings.provider.authApiKey")}
            </label>
            <label
              className={`flex items-center gap-1.5 text-sm ${canUseOAuth ? "text-primary cursor-pointer" : "text-tertiary cursor-not-allowed"}`}
              title={canUseOAuth ? undefined : t("settings.provider.authOauthUnsupported")}
            >
              <input
                type="radio"
                data-testid="field-authKind-oauth"
                disabled={!canUseOAuth}
                checked={authKind === "oauth"}
                onChange={() => requestAuthKind("oauth")}
              />
              {t("settings.provider.authOauth")}
            </label>
          </div>
        </label>
        {authKind === "api-key" ? (
          <label className="flex flex-col gap-1">
            <span className="text-xs text-secondary">API Key</span>
            <input
              data-testid="field-apiKey"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              className="px-2 py-1.5 rounded-sm border border-hairline bg-surface text-sm text-primary outline-none"
            />
          </label>
        ) : (
          <div
            data-testid="provider-auth-block"
            className="flex flex-col gap-2 rounded-sm border border-dashed border-hairline p-2"
          >
            <div className="flex flex-col gap-2 min-w-0">
              <span className="text-xs text-secondary">
                {draftId
                  ? t("settings.provider.authLoggedInPendingSave")
                  : authStatus?.configured
                    ? t("settings.provider.authLoggedIn")
                    : t("settings.provider.authNotLoggedIn")}
              </span>
              {/* hint 与按钮同一行：按钮与这句提示垂直居中对齐 */}
              <div className="flex items-center gap-3">
                <span className="text-xs text-tertiary min-w-0 flex-1">
                  {canUseOAuth
                    ? t("settings.provider.authOauthHint")
                    : t("settings.provider.authOauthUnsupported")}
                </span>
                {!draftId && canUseOAuth && slug && (
              <button
                data-testid="provider-form-login-btn"
                onClick={() => {
                  setLoginOpen(true);
                  void login(slug, undefined, { draft: true });
                }}
                className={
                  authStatus?.configured
                    ? "shrink-0 inline-flex h-5 items-center px-2 rounded-sm text-xs leading-none border border-hairline text-secondary hover:text-primary"
                    : "shrink-0 inline-flex h-5 items-center px-2 rounded-sm text-xs leading-none border-0 cursor-pointer"
                }
                style={
                  authStatus?.configured
                    ? undefined
                    : { background: "var(--brand)", color: "var(--on-brand)" }
                }
                  >
                    {authStatus?.configured
                      ? t("settings.provider.relogin")
                      : t("settings.provider.login")}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
        <div className="flex flex-col gap-1">
          <span className="text-xs text-secondary">
            {t("settings.provider.apiFormatLabel")}
          </span>
          <div className="flex gap-4">
            {presetSupportsApi("openai-completions") && (
              <label className="flex items-center gap-1.5 text-sm text-primary cursor-pointer">
                <input
                  data-testid="field-api-openai-completions"
                  type="radio"
                  checked={providerApi === "openai-completions"}
                  onChange={() => handleApiChange("openai-completions")}
                />
                {t("settings.provider.openaiCompatible")}
              </label>
            )}
            {presetSupportsApi("anthropic-messages") && (
              <label className="flex items-center gap-1.5 text-sm text-primary cursor-pointer">
                <input
                  data-testid="field-api-anthropic-messages"
                  type="radio"
                  checked={providerApi === "anthropic-messages"}
                  onChange={() => handleApiChange("anthropic-messages")}
                />
                Anthropic
              </label>
            )}
            {presetSupportsApi("pi-messages") && (
              <label className="flex items-center gap-1.5 text-sm text-primary cursor-pointer">
                <input
                  type="radio"
                  data-testid="field-api-pi-messages"
                  checked={providerApi === "pi-messages"}
                  onChange={() => handleApiChange("pi-messages")}
                />
                {t("settings.provider.piMessages")}
              </label>
            )}
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-xs text-secondary">
            {t("settings.provider.modelIdFieldLabel")}
          </span>
          <div ref={tagContainerRef}>
            <TagInput
              key={tagKey}
              value={modelIds}
              onChange={handleTagsChange}
              placeholder={t("settings.provider.modelTagPlaceholder")}
              onFocus={() => {
                if (selectedPreset && tagContainerRef.current) {
                  const r = tagContainerRef.current.getBoundingClientRect();
                  setDropPos({
                    top: r.bottom + 2,
                    left: r.left,
                    width: r.width,
                  });
                }
              }}
              onInputText={(text) => {
                setModelSearch(text);
                if (tagContainerRef.current) {
                  const r = tagContainerRef.current.getBoundingClientRect();
                  setDropPos({
                    top: r.bottom + 2,
                    left: r.left,
                    width: r.width,
                  });
                }
              }}
              onSubmit={() => setDropPos(null)}
              onBlur={() => setTimeout(() => setDropPos(null), 150)}
            />
          </div>
        </div>
        {modelIds.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="text-xs text-secondary">
              {t("settings.provider.modelListLabel")}
            </span>
            <div className="rounded-sm border border-hairline overflow-hidden">
              <table className="w-full text-sm">
                <thead className="bg-surface-hover text-tertiary">
                  <tr>
                    <th className="text-left px-2 py-1 font-normal">
                      {t("settings.provider.modelIdCol")}
                    </th>
                    <th className="text-left px-2 py-1 font-normal">
                      {t("settings.provider.contextWindowCol")}
                    </th>
                    <th className="text-left px-2 py-1 font-normal">
                      {t("settings.provider.maxTokensCol")}
                    </th>
                    <th className="text-left px-2 py-1 font-normal">
                      {t("settings.provider.visionCol")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {modelIds.map((id, i) => (
                    <tr key={id} className="border-t border-hairline">
                      <td className="px-2 py-1 text-primary">{id}</td>
                      <td className="px-2 py-1">
                        <input
                          data-testid={`model-contextWindow-${i}`}
                          type="number"
                          value={
                            modelConfigs[id]?.contextWindow ?? DEFAULT_CONTEXT
                          }
                          onChange={(e) =>
                            setModelConfigs((prev) => ({
                              ...prev,
                              [id]: {
                                ...prev[id],
                                contextWindow: Number(e.target.value) || 0,
                              },
                            }))
                          }
                          className="w-24 px-1 py-0.5 rounded-sm border border-hairline bg-surface text-primary outline-none"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <input
                          data-testid={`model-maxTokens-${i}`}
                          type="number"
                          value={
                            modelConfigs[id]?.maxTokens ?? DEFAULT_MAX_TOKENS
                          }
                          onChange={(e) =>
                            setModelConfigs((prev) => ({
                              ...prev,
                              [id]: {
                                ...prev[id],
                                maxTokens: Number(e.target.value) || 0,
                              },
                            }))
                          }
                          className="w-24 px-1 py-0.5 rounded-sm border border-hairline bg-surface text-primary outline-none"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <input
                          data-testid={`model-vision-${i}`}
                          type="checkbox"
                          checked={modelConfigs[id]?.supportsVision ?? false}
                          onChange={(e) =>
                            setModelConfigs((prev) => ({
                              ...prev,
                              [id]: {
                                ...prev[id],
                                supportsVision: e.target.checked,
                              },
                            }))
                          }
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {/* 测试连接结果（失败改用 toast，这里只保留测试中/成功的 inline 提示） */}
        {testStatus.state === "testing" && (
          <span className="text-xs text-secondary">
            {t("settings.provider.testing")}
          </span>
        )}
        {testStatus.state === "ok" && (
          <span className="text-xs" style={{ color: "var(--success)" }}>
            {t("settings.provider.ok")}
          </span>
        )}
      </div>
      {dropPos &&
        selectedPreset &&
        createPortal(
          (() => {
            const q = modelSearch.toLowerCase();
            const available = selectedPreset.models.filter(
              (m) => !modelIds.includes(m.id) && m.id.toLowerCase().includes(q),
            );
            if (available.length === 0) return null;
            return (
              <div
                className="fixed max-h-48 overflow-y-auto rounded-sm border border-hairline bg-surface shadow-lg z-50"
                style={{
                  top: dropPos.top,
                  left: dropPos.left,
                  width: dropPos.width,
                }}
                data-testid="model-quick-dropdown"
              >
                {available.map((m) => (
                  <div
                    key={m.id}
                    data-testid="model-quick-option"
                    className="px-2 py-1.5 text-sm text-primary hover:bg-surface-hover cursor-pointer border-b border-hairline last:border-b-0"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      addModelFromPreset(m.id);
                    }}
                  >
                    {m.id}{" "}
                    <span className="text-tertiary text-xs">
                      ({formatTokens(m.contextWindow)} ctx,{" "}
                      {formatTokens(m.maxTokens)} out
                      {m.supportsVision
                        ? `, ${t("settings.provider.visionTag")}`
                        : ""}
                      )
                    </span>
                  </div>
                ))}
              </div>
            );
          })(),
          document.body,
        )}
      <div className="flex justify-between items-center p-3 border-t border-hairline">
        <button
          onClick={handleTest}
          disabled={!baseUrl || (authKind === "api-key" && !apiKey)}
          className="px-3 py-1.5 rounded-sm text-sm border border-hairline text-secondary hover:text-primary disabled:opacity-50"
        >
          {t("settings.provider.testConnection")}
        </button>
        <div className="flex gap-2">
          {onCancel && (
            <button
              onClick={onCancel}
              className="px-3 py-1.5 rounded-sm text-sm bg-surface-hover text-secondary border border-hairline hover:text-primary"
            >
              {t("settings.provider.cancel")}
            </button>
          )}
          <button
            onClick={handleSave}
            disabled={!valid}
            data-testid="provider-save-btn"
            className="px-3 py-1.5 rounded-sm text-sm border-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ background: "var(--brand)", color: "var(--on-brand)" }}
          >
            {t("common.save")}
          </button>
        </div>
      </div>
      {loginOpen && slug && (
        <ProviderLoginModal
          slug={slug}
          state={loginStates[slug] ?? { pending: true }}
          onAnswer={(promptId, value) => {
            const loginId = loginStates[slug]?.loginId;
            if (loginId) void answer(slug, loginId, promptId, value);
          }}
          onCancel={() => {
            const loginId = loginStates[slug]?.loginId;
            if (loginId) void cancel(slug, loginId);
            setLoginOpen(false);
          }}
          onDone={() => setLoginOpen(false)}
          onSwitchToBrowser={() => void switchMethod(slug, "browser", { draft: true })}
          onSwitchToDeviceCode={() => void switchMethod(slug, "device-code", { draft: true })}
        />
      )}
      {pendingAuthKind && (
        <ConfirmDialog
          title={t("settings.provider.authSwitchConfirmTitle")}
          message={t("settings.provider.authSwitchConfirm", {
            target:
              pendingAuthKind === "oauth"
                ? t("settings.provider.authOauth")
                : t("settings.provider.authApiKey"),
          })}
          danger
          confirmText={t("common.confirm")}
          onConfirm={() => {
            setAuthKind(pendingAuthKind);
            setPendingAuthKind(null);
          }}
          onCancel={() => setPendingAuthKind(null)}
        />
      )}
    </>
  );
}
