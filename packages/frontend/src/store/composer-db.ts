import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import { normalizeThinkingLevel } from "@wa-pi/shared";
import type { AttachmentDraft, ThinkingLevel } from "@wa-pi/shared";
import type { DelegationDraft } from "./composer-prefs";

const DB_NAME = "wa-pi-composer";
const DB_VERSION = 1;

interface ComposerSessionRecord {
  sessionId: string;
  model: string | null;
  thinking: ThinkingLevel;
  attachments: AttachmentDraft[];
  text?: string; // 未发送的输入框草稿；缺省/空串 = 无草稿
  // 会话级委派设置（两栏独立）；undefined/null 均表示「跟随」。旧记录无这两个字段。
  delegateModel?: string | null;
  delegateThinking?: ThinkingLevel | null;
  // @ 智能体直达委派的卡片草稿；旧记录无此字段（缺省视为 []，无需迁移）。
  // 上层 composer-prefs 的持久化是显式字段白名单：loadSession 读回与统一回写
  // 都必须显式携带本字段，否则读回即丢 / 被其他字段的写入覆写抹除
  delegations?: DelegationDraft[];
  updatedAt: number;
}

interface ComposerDB extends DBSchema {
  sessions: {
    key: string;
    value: ComposerSessionRecord;
  };
  defaults: {
    key: string;
    // keyless store；按 key 存不同形状（DEFAULTS_KEY / RECORDING_KEY / NEW_SESSION_IDS_KEY）
    value: DefaultsPrefs | RecordingPrefs | Record<string, string>;
  };
}

let dbPromise: Promise<IDBPDatabase<ComposerDB>> | null = null;

function getDb(): Promise<IDBPDatabase<ComposerDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ComposerDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        db.createObjectStore("sessions", { keyPath: "sessionId" });
        db.createObjectStore("defaults");
      },
    });
  }
  return dbPromise;
}

export async function getSessionPrefs(sessionId: string): Promise<ComposerSessionRecord | undefined> {
  try {
    return await (await getDb()).get("sessions", sessionId);
  } catch {
    return undefined;
  }
}

export async function setSessionPrefs(record: ComposerSessionRecord): Promise<void> {
  try {
    await (await getDb()).put("sessions", { ...record, updatedAt: Date.now() });
  } catch {}
}

export async function deleteSessionPrefs(sessionId: string): Promise<void> {
  try {
    await (await getDb()).delete("sessions", sessionId);
  } catch {}
}

// defaults / recording / newSessionIds 改用 localStorage 持久化：
// 这类小数据不依赖 IndexedDB 的异步初始化，在 Electron 打包态下更可靠
// （IndexedDB 在某些打包环境下 openDB 可能失败，导致 getDefaults 永远返回兜底默认值）。
// session 级 prefs（含 attachments 大数据）仍走 IndexedDB。
function lsGet<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}
function lsSet(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

const DEFAULTS_KEY = "wa-pi:composer-defaults";

/**
 * 全局默认偏好。
 * thinkingByModel：按模型（key = "providerSlug/modelId"）存思考档位。
 * 无该模型记录时语义为「默认」（交给 pi 按模型能力钳制）。
 * 注意：旧版本的 { model, thinking } 结构不再写入；读取时忽略旧 thinking（见 getDefaults）。
 */
export type DefaultsPrefs = {
  model: string | null;
  thinkingByModel: Record<string, ThinkingLevel>;
  // 委派两栏的全局默认（新会话/旧记录的初始值来源）；旧结构无这两个字段，
  // 读取时归一为 null（跟随），见 getDefaults
  delegateModel?: string | null;
  delegateThinking?: ThinkingLevel | null;
};

export async function getDefaults(): Promise<DefaultsPrefs> {
  const raw = lsGet<Partial<DefaultsPrefs> & { thinking?: ThinkingLevel }>(
    DEFAULTS_KEY,
  );
  if (!raw)
    return {
      model: null,
      thinkingByModel: {},
      delegateModel: null,
      delegateThinking: null,
    };
  // 兼容旧结构 { model, thinking }：旧 thinking 是「全局」语义，迁给任意一个模型都是脏数据，
  // 按产品决策不迁移 → 直接忽略，模型表回到空（即所有模型显示「默认」）。
  //
  // 逐项归一：历史版本存过 medium（已被 default 取代），不归一的话该模型在选择器里
  // 会因找不到匹配 option 显示空白。归一语义无损（default 在支持思考的模型上就是中等强度）。
  const thinkingByModel: Record<string, ThinkingLevel> = {};
  for (const [model, level] of Object.entries(raw.thinkingByModel ?? {})) {
    thinkingByModel[model] = normalizeThinkingLevel(level);
  }
  return {
    model: raw.model ?? null,
    thinkingByModel,
    // 委派两栏：旧结构无字段 → null（跟随）；读出时保持具体值（含显式 null）不变
    delegateModel: raw.delegateModel ?? null,
    delegateThinking: raw.delegateThinking ?? null,
  };
}

export async function setDefaults(prefs: DefaultsPrefs): Promise<void> {
  lsSet(DEFAULTS_KEY, prefs);
}

const RECORDING_KEY = "wa-pi:recording-prefs";

export interface RecordingPrefs { lastSource: "mic" | "system"; }

export async function getRecordingPrefs(): Promise<RecordingPrefs | undefined> {
  return lsGet<RecordingPrefs>(RECORDING_KEY);
}

export async function setRecordingPrefs(prefs: RecordingPrefs): Promise<void> {
  lsSet(RECORDING_KEY, prefs);
}

const NEW_SESSION_IDS_KEY = "wa-pi:new-session-ids";

export async function getNewSessionIds(): Promise<Record<string, string>> {
  return lsGet<Record<string, string>>(NEW_SESSION_IDS_KEY) ?? {};
}

export async function setNewSessionIds(ids: Record<string, string>): Promise<void> {
  lsSet(NEW_SESSION_IDS_KEY, ids);
}
