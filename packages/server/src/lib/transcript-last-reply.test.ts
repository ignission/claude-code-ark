import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearTranscriptLastReplyMemo,
  findLastReply,
  MAX_TEXT_CHARS,
  readTranscriptLastReply,
  type TranscriptLastReplyIo,
} from "./transcript-last-reply.js";

const line = (record: Record<string, unknown>) => JSON.stringify(record);

/** 1 ブロックだけの assistant のレコード (実データは応答のブロックごとに 1 行) */
const assistantBlock = (
  id: string,
  block: Record<string, unknown>,
  timestamp = "2026-12-06T01:00:00.000Z",
  extra: Record<string, unknown> = {}
) =>
  line({
    type: "assistant",
    timestamp,
    isSidechain: false,
    message: { id, role: "assistant", content: [block] },
    ...extra,
  });
const thinking = (id: string) =>
  assistantBlock(id, { type: "thinking", thinking: "考え中" });
const text = (id: string, body: string, timestamp?: string) =>
  assistantBlock(id, { type: "text", text: body }, timestamp);
const toolUse = (
  id: string,
  toolId: string,
  name = "Bash",
  input: Record<string, unknown> = { command: "ls" }
) => assistantBlock(id, { type: "tool_use", id: toolId, name, input });
const toolResult = (toolId: string) =>
  line({
    type: "user",
    timestamp: "2026-12-06T01:00:05.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolId, content: "ok" }],
    },
  });
const userPrompt = (body: string) =>
  line({
    type: "user",
    timestamp: "2026-12-06T01:01:00.000Z",
    message: { role: "user", content: body },
  });
const meta = (type: string) =>
  line({ type, timestamp: "2026-12-06T01:02:00Z" });

const tailOf = (lines: string[], truncated = false) => ({
  text: `${lines.join("\n")}\n`,
  truncated,
});

const AUQ_INPUT = {
  questions: [
    {
      question: "どちらで進めますか?",
      header: "方針",
      multiSelect: false,
      options: [
        { label: "A案 (推奨)", description: "速い" },
        { label: "B案", description: "安全" },
      ],
    },
  ],
};

describe("findLastReply", () => {
  it("最後の assistant のテキストを返し、thinking とツール呼び出しは含めない", () => {
    const reply = findLastReply(
      tailOf([
        userPrompt("調べて"),
        thinking("m1"),
        toolUse("m1", "t1"),
        toolResult("t1"),
        thinking("m2"),
        text(
          "m2",
          "調べ終えました。PR #12 を作りました",
          "2026-12-06T01:03:00Z"
        ),
        meta("last-prompt"),
        meta("ai-title"),
      ])
    );
    expect(reply).toEqual({
      text: "調べ終えました。PR #12 を作りました",
      truncated: false,
      length: 21,
      at: "2026-12-06T01:03:00Z",
      followedBy: "nothing",
      pendingQuestion: null,
    });
  });

  it("同じ応答の複数のテキストは順につなぎ、空白だけのテキストと sidechain は飛ばす", () => {
    const reply = findLastReply(
      tailOf([
        text("m0", "前の応答"),
        text("m1", "前半"),
        meta("api-request"),
        assistantBlock("m1", { type: "text", text: "  \n" }),
        text("m1", "後半"),
        assistantBlock(
          "sub",
          { type: "text", text: "サブエージェントの発言" },
          undefined,
          { isSidechain: true }
        ),
      ])
    );
    expect(reply?.text).toBe("前半\n後半");
    expect(reply?.followedBy).toBe("nothing");
  });

  it("テキストのあとにツールを呼んでいれば、途中の発言 (tool_use) と分かる", () => {
    const reply = findLastReply(
      tailOf([
        text("m1", "テストを回します"),
        toolUse("m1", "t1"),
        toolResult("t1"),
        thinking("m2"),
      ])
    );
    expect(reply?.text).toBe("テストを回します");
    expect(reply?.followedBy).toBe("tool_use");
    expect(reply?.pendingQuestion).toBeNull();
  });

  it("テキストのあとに新しい文を受け取っていれば user_message", () => {
    const reply = findLastReply(
      tailOf([
        text("m1", "終わりました"),
        userPrompt("次はこれを"),
        thinking("m2"),
        toolUse("m2", "t2"),
      ])
    );
    expect(reply?.text).toBe("終わりました");
    expect(reply?.followedBy).toBe("user_message");
  });

  it("答えていない AskUserQuestion の質問と選択肢を返す", () => {
    const reply = findLastReply(
      tailOf([
        thinking("m1"),
        text("m1", "2案あります"),
        toolUse("m1", "q1", "AskUserQuestion", AUQ_INPUT),
        meta("permission-mode"),
      ])
    );
    expect(reply?.text).toBe("2案あります");
    expect(reply?.followedBy).toBe("tool_use");
    expect(reply?.pendingQuestion).toEqual([
      {
        question: "どちらで進めますか?",
        header: "方針",
        multiSelect: false,
        options: ["A案 (推奨)", "B案"],
      },
    ]);
  });

  it("答えた AskUserQuestion は pendingQuestion にしない", () => {
    const reply = findLastReply(
      tailOf([
        text("m1", "2案あります"),
        toolUse("m1", "q1", "AskUserQuestion", AUQ_INPUT),
        toolResult("q1"),
        thinking("m2"),
      ])
    );
    expect(reply?.pendingQuestion).toBeNull();
  });

  it("テキストの無い質問だけの応答は、text を空にして質問を返す", () => {
    const reply = findLastReply(
      tailOf([
        userPrompt("決めて"),
        toolUse("m1", "q1", "AskUserQuestion", AUQ_INPUT),
      ])
    );
    expect(reply?.text).toBe("");
    expect(reply?.pendingQuestion?.[0]?.question).toBe("どちらで進めますか?");
  });

  it("テキストが無ければ null (/clear 直後の JSONL)", () => {
    expect(
      findLastReply(
        tailOf([
          meta("mode"),
          meta("file-history-snapshot"),
          line({
            type: "user",
            isMeta: true,
            message: { role: "user", content: "<local-command-caveat>…" },
          }),
          userPrompt("<command-name>/clear</command-name>"),
        ])
      )
    ).toBeNull();
  });

  it("長い本文は頭と末尾を残して中を省き、元の長さを返す", () => {
    const body = `${"頭".repeat(1200)}${"中".repeat(2000)}${"尾".repeat(600)}`;
    const reply = findLastReply(tailOf([text("m1", body)]));
    expect(reply?.truncated).toBe(true);
    expect(reply?.length).toBe(3800);
    const shown = reply?.text ?? "";
    expect(shown.startsWith("頭".repeat(1000))).toBe(true);
    expect(shown.endsWith("尾".repeat(500))).toBe(true);
    expect(shown).toContain("[… 2300 characters omitted …]");
    expect(Array.from(shown.replace(/\n\[…[^\]]*\]\n/, "")).length).toBe(
      MAX_TEXT_CHARS
    );
  });

  it("サロゲートペアの途中で切らない", () => {
    const body = "😀".repeat(MAX_TEXT_CHARS + 10);
    const reply = findLastReply(tailOf([text("m1", body)]));
    expect(reply?.length).toBe(MAX_TEXT_CHARS + 10);
    expect(reply?.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("切り詰めた範囲の先頭の行 (途中で切れている) は読まない", () => {
    const reply = findLastReply({
      text: `"text","text":"切れた行"}]}}\n${text("m1", "完全な行")}\n`,
      truncated: true,
    });
    expect(reply?.text).toBe("完全な行");
  });
});

describe("readTranscriptLastReply", () => {
  beforeEach(() => clearTranscriptLastReplyMemo());

  function ioOf(
    lines: string[],
    overrides: Partial<TranscriptLastReplyIo> = {}
  ): TranscriptLastReplyIo & { readTail: ReturnType<typeof vi.fn> } {
    const content = `${lines.join("\n")}\n`;
    return {
      pickLatestJsonl: () => "/p/current.jsonl",
      fileExists: () => true,
      statFile: () => ({ size: content.length, mtimeMs: 1 }),
      readTail: vi.fn((_file: string, maxBytes: number) => ({
        text: content.slice(Math.max(0, content.length - maxBytes)),
        truncated: content.length > maxBytes,
      })),
      ...overrides,
    } as TranscriptLastReplyIo & { readTail: ReturnType<typeof vi.fn> };
  }

  it("現行の JSONL から返事を読む", () => {
    const io = ioOf([text("m1", "できました")]);
    const result = readTranscriptLastReply("/w", "/c", null, io);
    expect(result.reply?.text).toBe("できました");
  });

  it("CLI の sessionId があればその JSONL を直接見る。まだ無ければ no_transcript (前のセッションの返事を返さない)", () => {
    const pick = vi.fn(() => "/p/old.jsonl");
    const io = ioOf([text("m1", "前のセッション")], {
      pickLatestJsonl: pick,
      fileExists: () => false,
    });
    expect(readTranscriptLastReply("/w", "/c", "sid", io)).toEqual({
      reply: null,
      reason: "no_transcript",
    });
    expect(pick).not.toHaveBeenCalled();
  });

  it("JSONL が見つからなければ no_transcript", () => {
    const io = ioOf([], { pickLatestJsonl: () => null });
    expect(readTranscriptLastReply("/w", null, null, io)).toEqual({
      reply: null,
      reason: "no_transcript",
    });
  });

  it("worktree のパスが空なら no_transcript", () => {
    expect(readTranscriptLastReply("", null, null, ioOf([]))).toEqual({
      reply: null,
      reason: "no_transcript",
    });
  });

  it("テキストがまだ無ければ no_reply", () => {
    const io = ioOf([
      meta("mode"),
      userPrompt("<command-name>/clear</command-name>"),
    ]);
    expect(readTranscriptLastReply("/w", null, null, io)).toEqual({
      reply: null,
      reason: "no_reply",
    });
  });

  it("読めなければ unreadable にして throw しない", () => {
    const io = ioOf([], {
      statFile: () => {
        throw new Error("EACCES");
      },
    });
    expect(readTranscriptLastReply("/w", null, null, io)).toEqual({
      reply: null,
      reason: "unreadable",
    });
  });

  it("末尾の範囲に無ければ範囲を広げて読み直す", () => {
    const big = toolResult("t1").replace('"ok"', `"${"x".repeat(300 * 1024)}"`);
    const io = ioOf([
      text("m1", "大きな結果の前の発言"),
      toolUse("m1", "t1"),
      big,
    ]);
    const result = readTranscriptLastReply("/w", null, null, io);
    expect(result.reply?.text).toBe("大きな結果の前の発言");
    expect(result.reply?.followedBy).toBe("tool_use");
    expect(io.readTail).toHaveBeenCalledTimes(2);
  });

  it("上限まで広げても見つからなければ not_in_tail", () => {
    const io = ioOf([], {
      statFile: () => ({ size: 1, mtimeMs: 1 }),
      readTail: vi.fn(() => ({ text: `${meta("mode")}\n`, truncated: true })),
    });
    expect(readTranscriptLastReply("/w", null, null, io)).toEqual({
      reply: null,
      reason: "not_in_tail",
    });
  });

  it("大きさと mtime が同じなら読み直さない", () => {
    const io = ioOf([text("m1", "できました")]);
    readTranscriptLastReply("/w", null, null, io);
    readTranscriptLastReply("/w", null, null, io);
    expect(io.readTail).toHaveBeenCalledTimes(1);
  });
});
