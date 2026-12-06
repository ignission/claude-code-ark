/**
 * 子のセッションの「最後の返事」を、現行の JSONL transcript から読む。task_list が親へ返す。
 *
 * ## なぜ返すのか (親が読みに行く)
 *
 * 親のセッションは、task_start で起こした子が何を言ったかを知る手段を持たなかった。親は子の
 * JSONL を自分で読むか、子に「終わったら知らせて」と毎回頼むしかなく、頼み忘れると子は黙って
 * 止まった。そこで、親が task_list を呼んだときにだけ、子の最後の返事を返す (2026-12-06 に
 * ユーザーが決めた)。
 *
 * Ark から親へ届ける仕組み (send-keys で打ち込む、hook で注入するなど) は作らない。#401 で撤去した
 * コンテキスト機構は、不具合10件のうち9件が配達装置の中にあった。この読み取りは CLAUDE.md の
 * 「コンテキスト機構は持たない」の内側に収まる:
 *
 * - セッションへ何も注入しない。親が自分で task_list を呼んだときに返すだけ
 * - 中身は 100% JSONL から取る。画面テキストからは取らない (情報源分離の原則)
 *
 * ## 「最後の返事」の定義
 *
 * 現行の JSONL (readTranscriptConversationState と同じ選び方: CLI の sessionId が読めれば
 * `<sessionId>.jsonl`、読めなければ pickLatestJsonl) の、最後の assistant のテキストの本文。
 *
 * - thinking と tool_use は含めない。`isSidechain` のレコードと、空白だけのテキストも飛ばす
 * - 1 つの応答 (message.id) はブロックごとに別のレコードに書かれる (thinking、text、tool_use が
 *   別の行)。同じ message.id のテキストが複数あれば、順に改行でつなぐ
 * - followedBy: テキストのあとに JSONL に何が続いたか。state (hook と画面から取る) は返事とは
 *   別の瞬間の値なので、今のターンの途中の発言か、前のターンの結論かは位置で示す
 *   - nothing: 何も続いていない (ターンの最後の発言)
 *   - tool_use: そのあとツールを呼んだ (ターンの途中の発言。AskUserQuestion もここ)
 *   - user_message: そのあと新しい文を受け取った (返事は前のターンのもので、今は次の文に取り組んでいる)
 * - pendingQuestion: テキストのあとに、まだ tool_result の無い AskUserQuestion があれば、その質問と
 *   選択肢。質問だけでテキストが無い応答なら text は空文字になる
 *
 * ## 長さ
 *
 * Claude Code は MCP の結果が大きすぎると切る (MAX_MCP_OUTPUT_TOKENS、既定は 25,000 トークン)。
 * task_list は子の数だけ返事を並べるので、1件を MAX_TEXT_CHARS (コードポイント) に抑える。
 * 日本語は1文字がおよそ1トークンなので、子が10あっても上限の内側に収まる量にした。
 * 超えたら頭と末尾を残して中を省く (結論を先に書く返事も、最後に PR の番号を書く返事もあるため)。
 * 切ったことは truncated と、元の長さの length で分かる。質問文と選択肢にも上限を掛ける。
 *
 * ## 読み方
 *
 * 親は子を何度も読むので、全文は読まない。transcript-conversation-since.ts と同じく末尾から
 * 読み、決め手に着かなければ範囲を4倍に広げる (MAX_TAIL_LIMIT_BYTES まで)。大きさと mtime が
 * 同じなら読み直さない。
 *
 * 返事が取れないときは null と理由 (LastReplyMissingReason)。読めなくても例外は外へ出さない
 * (task_list 全体を失敗させない)。
 */

import fs from "node:fs";
import path from "node:path";
import { rememberFifoEntry } from "./bounded-fifo-map.js";
import {
  encodeProjectDir,
  pickLatestJsonl,
  projectsDirFor,
} from "./claude-projects.js";
import { isConversationRecord } from "./transcript-conversation.js";
import {
  readFileTail,
  type TranscriptTail,
} from "./transcript-conversation-since.js";

/** 返事の本文の上限 (コードポイント) */
export const MAX_TEXT_CHARS = 1500;
/** 上限を超えたときに残す頭と末尾 (合わせて MAX_TEXT_CHARS) */
const HEAD_CHARS = 1000;
const TAIL_CHARS = MAX_TEXT_CHARS - HEAD_CHARS;
/** AskUserQuestion の質問文と選択肢の上限 (コードポイント) */
const MAX_QUESTION_CHARS = 500;
const MAX_OPTION_CHARS = 100;

/** 末尾から読む最初の範囲と、広げる上限 */
const TAIL_LIMIT_BYTES = 256 * 1024;
const MAX_TAIL_LIMIT_BYTES = 16 * 1024 * 1024;

const MEMO_LIMIT = 128;

export interface PendingQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  /** 選択肢のラベル */
  options: string[];
}

export interface LastReply {
  /** 最後の assistant のテキスト (長ければ中を省いたもの) */
  text: string;
  /** 中を省いたか */
  truncated: boolean;
  /** 省く前の長さ (コードポイント) */
  length: number;
  /** そのテキストのレコードの timestamp (ISO 8601)。無ければ null */
  at: string | null;
  followedBy: "nothing" | "tool_use" | "user_message";
  /** まだ答えていない AskUserQuestion の質問 (無ければ null) */
  pendingQuestion: PendingQuestion[] | null;
}

/**
 * 返事が取れなかった理由。
 * - no_transcript: JSONL がまだ無い (最初の文を受け取る前) か、見つからない
 * - no_reply: JSONL はあるが assistant のテキストがまだ無い (/clear の直後を含む)
 * - not_in_tail: 末尾から上限まで読んでも見つからなかった
 * - unreadable: 読めなかった
 */
export type LastReplyMissingReason =
  | "no_transcript"
  | "no_reply"
  | "not_in_tail"
  | "unreadable";

export type LastReplyResult =
  | { reply: LastReply }
  | { reply: null; reason: LastReplyMissingReason };

/** fs を差し替えてテストするための入出力 */
export interface TranscriptLastReplyIo {
  pickLatestJsonl(dir: string, expectedCwd: string): string | null;
  fileExists(file: string): boolean;
  statFile(file: string): { size: number; mtimeMs: number };
  readTail(file: string, maxBytes: number): TranscriptTail;
}

const defaultIo: TranscriptLastReplyIo = {
  pickLatestJsonl,
  fileExists: file => fs.existsSync(file),
  statFile: file => {
    const stat = fs.statSync(file);
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  },
  readTail: readFileTail,
};

interface MemoEntry {
  size: number;
  mtimeMs: number;
  result: LastReplyResult;
}

const memo = new Map<string, MemoEntry>();

/** テスト用: メモを破棄する */
export function clearTranscriptLastReplyMemo(): void {
  memo.clear();
}

/**
 * worktree + configDir の現行 JSONL から、最後の返事を読む (throw しない)。
 * cliSessionId は CLI の状態ファイルにある、いま動いている claude の sessionId (読めなければ null)
 */
export function readTranscriptLastReply(
  worktreePath: string,
  configDir: string | null | undefined,
  cliSessionId: string | null,
  io: TranscriptLastReplyIo = defaultIo
): LastReplyResult {
  // 空のまま進むと pickLatestJsonl が cwd 検証なしで projects 直下を見てしまう
  if (!worktreePath) return { reply: null, reason: "no_transcript" };
  try {
    const dir = path.join(
      projectsDirFor(configDir),
      encodeProjectDir(worktreePath)
    );
    const file = cliSessionId
      ? path.join(dir, `${cliSessionId}.jsonl`)
      : io.pickLatestJsonl(dir, worktreePath);
    if (!file) return { reply: null, reason: "no_transcript" };
    // 最初の文を受け取るまで JSONL は作られない。前のセッションの返事を返さないよう、ここで止める
    if (cliSessionId && !io.fileExists(file)) {
      return { reply: null, reason: "no_transcript" };
    }
    const { size, mtimeMs } = io.statFile(file);
    const cached = memo.get(file);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
      return cached.result;
    }
    const result = scanFile(io, file);
    rememberFifoEntry(memo, file, { size, mtimeMs, result }, MEMO_LIMIT);
    return result;
  } catch {
    return { reply: null, reason: "unreadable" };
  }
}

function scanFile(io: TranscriptLastReplyIo, file: string): LastReplyResult {
  for (let limit = TAIL_LIMIT_BYTES; ; limit *= 4) {
    const tail = io.readTail(file, limit);
    const found = findLastReply(tail);
    if (found) return { reply: found };
    if (!tail.truncated) return { reply: null, reason: "no_reply" };
    if (limit >= MAX_TAIL_LIMIT_BYTES) {
      return { reply: null, reason: "not_in_tail" };
    }
  }
}

type FollowedBy = LastReply["followedBy"];
const FOLLOWED_BY_RANK: Record<FollowedBy, number> = {
  nothing: 0,
  tool_use: 1,
  user_message: 2,
};

interface Block {
  type?: unknown;
  text?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
}

function blocksOf(record: Record<string, unknown>): Block[] {
  const message = record.message;
  if (typeof message !== "object" || message === null) return [];
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.filter(
    (block): block is Block => typeof block === "object" && block !== null
  );
}

function messageIdOf(record: Record<string, unknown>): string | null {
  const message = record.message;
  if (typeof message !== "object" || message === null) return null;
  const id = (message as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

function nonBlankText(block: Block): string | null {
  return block.type === "text" &&
    typeof block.text === "string" &&
    block.text.trim() !== ""
    ? block.text
    : null;
}

/**
 * 末尾だけ読んだテキストを後ろから見て、最後の返事を組み立てる。
 * 読んだ範囲に assistant のテキストが無ければ null (質問だけの応答は text を空にして返す)
 */
export function findLastReply(tail: TranscriptTail): LastReply | null {
  const lines = tail.text.split("\n");
  // 切り詰めた場合、先頭は行の途中かもしれないので捨てる
  if (tail.truncated) lines.shift();

  let followedBy: FollowedBy = "nothing";
  const raise = (to: FollowedBy) => {
    if (FOLLOWED_BY_RANK[to] > FOLLOWED_BY_RANK[followedBy]) followedBy = to;
  };
  const answered = new Set<string>();
  let pendingQuestion: PendingQuestion[] | null = null;
  /** 見つけたテキストの message.id と、後ろから集めた本文 */
  let textMessageId: string | null = null;
  const parts: string[] = [];
  let at: string | null = null;
  /** テキストを持たない、質問だけの応答 (読んだ範囲にテキストが無かったときの返事) */
  let questionOnly: { at: string | null } | null = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // 書き込み途中の行など
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    if (record.isSidechain === true) continue;

    if (record.type === "assistant") {
      const id = messageIdOf(record);
      const blocks = blocksOf(record);
      if (textMessageId !== null) {
        // 同じ応答のテキストだけを前へ足す。別の応答に着いたら終わり
        if (id !== textMessageId) break;
        for (let b = blocks.length - 1; b >= 0; b--) {
          const text = nonBlankText(blocks[b]);
          if (text !== null) parts.unshift(text);
        }
        continue;
      }
      for (let b = blocks.length - 1; b >= 0; b--) {
        const block = blocks[b];
        const text = nonBlankText(block);
        if (text !== null) {
          if (textMessageId === null) {
            // id の無いレコードは、そのレコードだけを返事にする
            textMessageId = id ?? "";
            at = typeof record.timestamp === "string" ? record.timestamp : null;
          }
          parts.unshift(text);
          continue;
        }
        if (textMessageId !== null) continue;
        if (block.type === "tool_use") {
          raise("tool_use");
          if (
            pendingQuestion === null &&
            block.name === "AskUserQuestion" &&
            typeof block.id === "string" &&
            !answered.has(block.id)
          ) {
            pendingQuestion = parseQuestions(block.input);
            if (pendingQuestion) {
              questionOnly = {
                at:
                  typeof record.timestamp === "string"
                    ? record.timestamp
                    : null,
              };
            }
          }
        }
      }
      if (textMessageId === "") break;
      continue;
    }

    if (textMessageId !== null) {
      // 同じ応答のレコードの間には、会話でないレコード (api-request など) が挟まりうる
      if (record.type === "user" && isConversationRecord(record)) break;
      continue;
    }
    if (record.type !== "user" || !isConversationRecord(record)) continue;
    const blocks = blocksOf(record);
    const results = blocks.filter(block => block.type === "tool_result");
    if (results.length > 0) {
      for (const block of results) {
        if (typeof block.tool_use_id === "string")
          answered.add(block.tool_use_id);
      }
      raise("tool_use");
    } else {
      raise("user_message");
    }
  }

  if (textMessageId === null) {
    if (!pendingQuestion || !questionOnly) return null;
    return {
      text: "",
      truncated: false,
      length: 0,
      at: questionOnly.at,
      followedBy,
      pendingQuestion,
    };
  }
  const full = parts.join("\n");
  const { text, truncated, length } = clip(full);
  return { text, truncated, length, at, followedBy, pendingQuestion };
}

/** 頭と末尾を残して中を省く (コードポイント単位) */
function clip(full: string): {
  text: string;
  truncated: boolean;
  length: number;
} {
  const chars = Array.from(full);
  if (chars.length <= MAX_TEXT_CHARS) {
    return { text: full, truncated: false, length: chars.length };
  }
  const omitted = chars.length - HEAD_CHARS - TAIL_CHARS;
  return {
    text: `${chars.slice(0, HEAD_CHARS).join("")}\n[… ${omitted} characters omitted …]\n${chars.slice(-TAIL_CHARS).join("")}`,
    truncated: true,
    length: chars.length,
  };
}

function cut(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : value;
}

/** AskUserQuestion の input.questions を読む。形が想定外なら null */
function parseQuestions(input: unknown): PendingQuestion[] | null {
  if (typeof input !== "object" || input === null) return null;
  const questions = (input as { questions?: unknown }).questions;
  if (!Array.isArray(questions) || questions.length === 0) return null;
  const out: PendingQuestion[] = [];
  for (const q of questions) {
    if (typeof q !== "object" || q === null) continue;
    const rec = q as Record<string, unknown>;
    if (typeof rec.question !== "string") continue;
    const options = Array.isArray(rec.options)
      ? rec.options.flatMap(option =>
          typeof option === "object" &&
          option !== null &&
          typeof (option as { label?: unknown }).label === "string"
            ? [cut((option as { label: string }).label, MAX_OPTION_CHARS)]
            : []
        )
      : [];
    out.push({
      question: cut(rec.question, MAX_QUESTION_CHARS),
      ...(typeof rec.header === "string"
        ? { header: cut(rec.header, MAX_OPTION_CHARS) }
        : {}),
      multiSelect: rec.multiSelect === true,
      options,
    });
  }
  return out.length > 0 ? out : null;
}
