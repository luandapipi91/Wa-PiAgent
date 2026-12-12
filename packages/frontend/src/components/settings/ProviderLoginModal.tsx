import { useEffect, useRef, useState } from "react";
import { Modal } from "../ui/Modal";
import { ProgressBar } from "../ui/ProgressBar";
import { useTranslation } from "../../i18n/useTranslation";
import { openExternal } from "../../util/open-external";
import type { ProviderLoginState } from "../../store/providers";

interface Props {
  slug: string;
  /** 内核推来的登录会话视图状态 */
  state: ProviderLoginState;
  onAnswer: (promptId: string, value: string) => void;
  onCancel: () => void;
  onDone: () => void;
  /** 设备码走不通时改走浏览器授权（内核会重启会话并自动选 browser） */
  onSwitchToBrowser?: () => void;
  /** 浏览器授权走不通时改走配对码（内核会重启会话并自动选 device-code） */
  onSwitchToDeviceCode?: () => void;
  /** 成功态自动关闭延时（测试可缩短） */
  autoCloseMs?: number;
}

/**
 * 登录弹窗：把内核推来的四种交互形态（select/text/secret/manual_code）
 * 与三种通知（auth_url/device_code/progress）渲染成界面。
 * 这里不关心是哪家 provider——文案与选项全部来自内核。
 *
 * 内核的 prompt/notify 文案是 pi 上游的原文（英文），不做界面语言映射：
 * 这类文案随 provider 与其版本变化，前端逐条对译既跟不上也没意义。
 */
export function ProviderLoginModal({
  slug,
  state,
  onAnswer,
  onCancel,
  onDone,
  onSwitchToBrowser,
  onSwitchToDeviceCode,
  autoCloseMs = 5000,
}: Props) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState("");

  const done = !state.pending && !state.error && !state.prompt && !state.device;

  // 授权链接/设备码验证页：到达即用系统浏览器打开（同一 URL 只自动开一次，
  // 避免 SSE 重放或重渲染反复弹浏览器）。用户可用「重新打开」手动再开。
  const authUrl = state.url ?? state.device?.verificationUri;
  const autoOpened = useRef<string | null>(null);
  useEffect(() => {
    if (!authUrl || autoOpened.current === authUrl) return;
    autoOpened.current = authUrl;
    openExternal(authUrl);
  }, [authUrl]);

  // 成功态：停一会儿让用户看到 ✓，然后自动关闭
  // （否则成功界面会同时留着「配对码 + 等待授权」）
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(onDone, autoCloseMs);
    return () => clearTimeout(timer);
  }, [done, autoCloseMs, onDone]);

  return (
    <Modal onClose={onDone} width={520} closeOnOverlayClick={false}>
      <div className="flex flex-col gap-3 p-4" data-testid="provider-login-modal">
        <div className="flex items-center justify-between">
          <span className="text-sm font-bold text-primary">
            {t("settings.provider.loginTitle")} {slug}
          </span>
          <button
            onClick={onDone}
            className="text-xs text-tertiary hover:text-primary"
            data-testid="provider-login-close"
          >
            ✕
          </button>
        </div>

        {state.pending && <ProgressBar indeterminate testId="provider-login-progress" />}

        {/* 内核的 progress / info 文案 */}
        {state.message && (
          <div className="text-xs text-secondary" data-testid="provider-login-message">
            {state.message}
          </div>
        )}

        {/* 配对码 */}
        {state.device && (
          <div className="flex flex-col gap-2">
            <span className="text-xs text-secondary">{t("settings.provider.loginWaiting")}</span>
            {/* 配对码框 + 内嵌复制按钮：按钮绝对定位在框内右侧，不占框外空间 */}
            <div className="relative">
              <div
                className="text-center font-bold tracking-widest border border-hairline rounded-sm py-2 pr-24"
                style={{ fontFamily: "monospace", fontSize: 22 }}
                data-testid="provider-login-device-code"
              >
                {state.device.userCode}
              </div>
              <button
                onClick={() => void navigator.clipboard?.writeText(state.device!.userCode)}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 px-2 py-1 rounded-sm text-xs text-secondary transition-colors hover:text-primary"
                data-testid="provider-login-copy-code"
              >
                {t("settings.provider.loginCopyCode")}
              </button>
            </div>
            <div className="flex items-center gap-2">
              <a
                href={state.device.verificationUri}
                target="_blank"
                rel="noreferrer"
                className="text-xs underline break-all text-secondary"
              >
                {state.device.verificationUri}
              </a>
              <button
                onClick={() => openExternal(state.device!.verificationUri)}
                data-testid="provider-login-reopen-link"
                className="shrink-0 px-2 py-0.5 rounded-sm text-xs border border-hairline text-secondary hover:text-primary"
              >
                {t("settings.provider.loginOpenLink")}
              </button>
            </div>
          </div>
        )}

        {/* 授权链接 */}
        {state.url && (
          <div className="flex flex-col gap-2">
            <a
              href={state.url}
              target="_blank"
              rel="noreferrer"
              className="text-xs underline break-all text-secondary"
              data-testid="provider-login-auth-url"
            >
              {state.url}
            </a>
            <button
              onClick={() => openExternal(state.url!)}
              data-testid="provider-login-reopen-link"
              className="self-start px-2 py-1 rounded-sm text-xs border border-hairline text-secondary hover:text-primary"
            >
              {t("settings.provider.loginOpenLink")}
            </button>
          </div>
        )}

        {/* 内核追问 */}
        {state.prompt?.kind === "select" && state.prompt.options && (
          <div className="flex flex-col gap-2">
            <span className="text-xs text-secondary">{state.prompt.message}</span>
            {state.prompt.options.map((o) => (
              <button
                key={o.id}
                onClick={() => onAnswer(state.prompt!.promptId, o.id)}
                data-testid={`provider-login-option-${o.id}`}
                className="text-left px-2 py-1.5 rounded-sm text-sm border border-hairline text-primary hover:bg-surface-hover"
              >
                {o.label}
              </button>
            ))}
          </div>
        )}

        {state.prompt &&
          (state.prompt.kind === "text" ||
            state.prompt.kind === "secret" ||
            state.prompt.kind === "manual_code") && (
            <div className="flex flex-col gap-2">
              <span className="text-xs text-secondary">
                {state.prompt.message || t("settings.provider.loginPasteHint")}
              </span>
              <input
                data-testid="provider-login-manual-code"
                type={state.prompt.kind === "secret" ? "password" : "text"}
                value={draft}
                placeholder={state.prompt.placeholder}
                onChange={(e) => setDraft(e.target.value)}
                className="px-2 py-1.5 rounded-sm border border-hairline bg-surface text-sm text-primary outline-none"
              />
              <button
                data-testid="provider-login-manual-submit"
                onClick={() => onAnswer(state.prompt!.promptId, draft)}
                className="self-start px-2 py-1 rounded-sm text-xs border border-hairline text-secondary"
              >
                {t("settings.provider.loginContinue")}
              </button>
            </div>
          )}

        {state.error && (
          <div
            className="text-xs"
            style={{ color: "var(--danger)" }}
            data-testid="provider-login-error"
          >
            {state.error}
          </div>
        )}

        {done && !state.error && (
          <div className="text-xs" style={{ color: "var(--success)" }}>
            ✓ {t("settings.provider.authLoggedIn")}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          {state.device && onSwitchToBrowser && (
            <button
              onClick={onSwitchToBrowser}
              data-testid="provider-login-switch-browser"
              className="px-2 py-1 rounded-sm text-xs border border-hairline text-secondary"
            >
              {t("settings.provider.loginSwitchBrowser")}
            </button>
          )}
          {/* 已经进了浏览器授权（有链接、没有配对码）→ 提供反向切换，两个方向都要闭环 */}
          {!state.device && state.url && onSwitchToDeviceCode && (
            <button
              onClick={onSwitchToDeviceCode}
              data-testid="provider-login-switch-device-code"
              className="px-2 py-1 rounded-sm text-xs border border-hairline text-secondary"
            >
              {t("settings.provider.loginSwitchDeviceCode")}
            </button>
          )}
          <button
            onClick={onCancel}
            className="px-2 py-1 rounded-sm text-xs border border-hairline text-secondary"
            data-testid="provider-login-cancel"
          >
            {t("settings.provider.loginCancel")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
