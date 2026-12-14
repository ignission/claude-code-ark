/**
 * ask-user-question-state - AskUserQuestion の回答待ちの型と、質問の形の検証。
 *
 * 回答待ちの始まりと終わりはサーバーが決めて `session:auq` で送る (auq-hook-bridge.ts)。
 * クライアントはそれを映すだけで、JSONL から回答済みかを推し量らない。
 * 回答は端末で行う (Ark は質問が来たら端末を開くだけで、キーは送らない)。
 */

export interface AuqOption {
  label: string;
  description?: string;
}

export interface AuqQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: AuqOption[];
}

/** 回答待ちの AskUserQuestion */
export interface ActiveAuq {
  /** サーバーが付けた質問の id (tool_use_id) */
  toolUseId: string;
  questions: AuqQuestion[];
}

/** input.questions を型ガードしつつ正規化する。形が想定外なら null */
export function parseAuqInput(
  input: Record<string, unknown>
): AuqQuestion[] | null {
  const qs = input.questions;
  if (!Array.isArray(qs) || qs.length === 0) return null;
  const out: AuqQuestion[] = [];
  for (const q of qs) {
    if (!q || typeof q !== "object") return null;
    const rec = q as Record<string, unknown>;
    if (typeof rec.question !== "string") return null;
    const optsRaw = rec.options;
    if (!Array.isArray(optsRaw)) return null;
    const options: AuqOption[] = [];
    for (const o of optsRaw) {
      if (!o || typeof o !== "object") return null;
      const oRec = o as Record<string, unknown>;
      if (typeof oRec.label !== "string") return null;
      options.push({
        label: oRec.label,
        description:
          typeof oRec.description === "string" ? oRec.description : undefined,
      });
    }
    out.push({
      question: rec.question,
      header: typeof rec.header === "string" ? rec.header : undefined,
      multiSelect: rec.multiSelect === true,
      options,
    });
  }
  return out;
}
