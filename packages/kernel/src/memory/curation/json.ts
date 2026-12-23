// 整理模型输出 JSON 解析：模型偶尔会把 JSON 包在 Markdown 代码块里，或在前后加
// 解释文字/思考内容；从文本中定位并解析第一个合法的 JSON 对象。
// 只接受对象（数组/标量拒绝）——提取与合并的 schema 都是对象。

/** 从 start 位置的 `{` 起做括号配对（尊重字符串与转义），返回对象子串；失败返 null */
function balancedObjectAt(text: string, start: number): string | null {
  if (text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 解析模型输出中的 JSON 对象。
 * 顺序：整体 trim 直接解析 → Markdown 代码块内容 → 从每个 `{` 起尝试配对出的
 * 第一个可解析对象（兼容前后有解释文字/思考文本）。全部失败抛错（文案与旧行为一致）。
 */
export function parseModelJsonObject(raw: string): Record<string, unknown> {
  const text = raw.trim();
  if (text.length === 0) throw new Error("模型输出为空");

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(text);
  if (direct) return direct;

  // Markdown 代码块（```json ... ``` / ``` ... ```）
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text)) !== null) {
    const parsed = tryParse(m[1].trim());
    if (parsed) return parsed;
  }

  // 从每个 `{` 起尝试括号配对：兼容模型在 JSON 前后加解释/思考文字
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    const candidate = balancedObjectAt(text, i);
    if (!candidate) continue;
    const parsed = tryParse(candidate);
    if (parsed) return parsed;
  }

  throw new Error("模型输出不是合法 JSON");
}
