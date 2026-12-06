/**
 * session-resume のテスト
 *
 * - どの会話を戻すか (chooseResumeTarget)
 * - claude が動き続けているかの判定 (isClaudeStillRunning)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearCwdCache, pickLatestJsonl } from "./claude-projects.js";
import {
  chooseResumeTarget,
  isClaudeSessionId,
  isClaudeStillRunning,
  type ResumeTargetIo,
} from "./session-resume.js";
import type { TranscriptConversationState } from "./transcript-conversation.js";

const UUID = "0b5c3f2e-8d1a-4c7b-9e6f-123456789abc";
const WORKTREE = "/home/u/dev/repo-feature";

function fakeIo(
  file: string | null,
  state: TranscriptConversationState = "has-conversation"
): ResumeTargetIo {
  return {
    pickCurrentTranscript: () => file,
    conversationState: () => state,
  };
}

describe("chooseResumeTarget", () => {
  it("行が残っていて会話のある JSONL があれば、そのファイル名の ID で戻す", () => {
    expect(
      chooseResumeTarget(
        WORKTREE,
        { resumeAttemptId: null },
        fakeIo(`/p/${UUID}.jsonl`)
      )
    ).toEqual({ kind: "resume", claudeSessionId: UUID });
  });

  it("行が無い worktree (人が止めた、一度も起動していない) は戻さない", () => {
    expect(
      chooseResumeTarget(WORKTREE, null, fakeIo(`/p/${UUID}.jsonl`))
    ).toEqual({ kind: "fresh", reason: "not-dormant" });
  });

  it("worktreePath が空なら戻さない", () => {
    expect(
      chooseResumeTarget(
        "",
        { resumeAttemptId: null },
        fakeIo(`/p/${UUID}.jsonl`)
      )
    ).toEqual({ kind: "fresh", reason: "no-worktree-path" });
  });

  it("JSONL が無ければ新しく起動する", () => {
    expect(
      chooseResumeTarget(WORKTREE, { resumeAttemptId: null }, fakeIo(null))
    ).toEqual({ kind: "fresh", reason: "no-transcript" });
  });

  it("ファイル名が UUID の形でなければ戻さない (シェルへ渡すうえ、名前検索の選択画面が開くため)", () => {
    expect(
      chooseResumeTarget(
        WORKTREE,
        { resumeAttemptId: null },
        fakeIo("/p/x'; rm -rf ~; '.jsonl")
      )
    ).toEqual({ kind: "fresh", reason: "invalid-session-id" });
  });

  it("/clear のあとの会話の無い JSONL は戻さず、試したことにもしない", () => {
    expect(
      chooseResumeTarget(
        WORKTREE,
        { resumeAttemptId: null },
        fakeIo(`/p/${UUID}.jsonl`, "no-conversation")
      )
    ).toEqual({ kind: "fresh", reason: "no-conversation" });
  });

  it("先頭だけでは判定できない (unknown) JSONL は戻す", () => {
    expect(
      chooseResumeTarget(
        WORKTREE,
        { resumeAttemptId: null },
        fakeIo(`/p/${UUID}.jsonl`, "unknown")
      )
    ).toEqual({ kind: "resume", claudeSessionId: UUID });
  });

  it("同じ ID を前に試して確かめられていなければ、2 回目は試さない", () => {
    expect(
      chooseResumeTarget(
        WORKTREE,
        { resumeAttemptId: UUID },
        fakeIo(`/p/${UUID}.jsonl`)
      )
    ).toEqual({ kind: "fresh", reason: "already-attempted" });
  });

  it("前に試した ID と現行の会話が違えば (/clear のあとに話した)、新しい会話は戻す", () => {
    const other = "11111111-2222-4333-8444-555555555555";
    expect(
      chooseResumeTarget(
        WORKTREE,
        { resumeAttemptId: other },
        fakeIo(`/p/${UUID}.jsonl`)
      )
    ).toEqual({ kind: "resume", claudeSessionId: UUID });
  });
});

describe("chooseResumeTarget - 会話の判定は選んだファイルで行う", () => {
  it("選んだ JSONL の ID を会話の判定に渡す (選び直したファイルで判定しない)", () => {
    const seen: string[] = [];
    const io: ResumeTargetIo = {
      pickCurrentTranscript: () => `/p/${UUID}.jsonl`,
      conversationState: (_worktree, claudeSessionId) => {
        seen.push(claudeSessionId);
        return "no-conversation";
      },
    };
    expect(chooseResumeTarget(WORKTREE, { resumeAttemptId: null }, io)).toEqual(
      { kind: "fresh", reason: "no-conversation" }
    );
    expect(seen).toEqual([UUID]);
  });
});

describe("chooseResumeTarget - チャットビューと同じ選び方 (実ファイル)", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-resume-test-"));
    clearCwdCache();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeTranscript(id: string, cwd: string, mtimeSec: number): void {
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: "user", cwd, message: { content: "hi" } })}\n`
    );
    fs.utimesSync(file, mtimeSec, mtimeSec);
  }

  const io: ResumeTargetIo = {
    pickCurrentTranscript: worktreePath => pickLatestJsonl(dir, worktreePath),
    conversationState: () => "has-conversation",
  };

  it("mtime の新しい方 (/clear で替わった現行のファイル) を選ぶ", () => {
    const older = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const newer = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    writeTranscript(older, WORKTREE, 1_000);
    writeTranscript(newer, WORKTREE, 2_000);
    expect(chooseResumeTarget(WORKTREE, { resumeAttemptId: null }, io)).toEqual(
      { kind: "resume", claudeSessionId: newer }
    );
  });

  it("cwd が別の worktree の JSONL (ディレクトリ名の衝突) は選ばない", () => {
    const mine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const others = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    writeTranscript(mine, WORKTREE, 1_000);
    writeTranscript(others, "/home/u/dev/repo.feature", 2_000);
    expect(chooseResumeTarget(WORKTREE, { resumeAttemptId: null }, io)).toEqual(
      { kind: "resume", claudeSessionId: mine }
    );
  });
});

describe("isClaudeSessionId", () => {
  it("UUID の形だけを通す", () => {
    expect(isClaudeSessionId(UUID)).toBe(true);
    expect(isClaudeSessionId("my-session-name")).toBe(false);
    expect(isClaudeSessionId(`${UUID} --dangerously`)).toBe(false);
    expect(isClaudeSessionId("")).toBe(false);
  });
});

describe("isClaudeStillRunning", () => {
  it("claude (や node) が前面なら動き続けている", () => {
    expect(isClaudeStillRunning("claude")).toBe(true);
    expect(isClaudeStillRunning("node")).toBe(true);
  });

  it("シェルが前面に戻っていたら claude は終了している", () => {
    expect(isClaudeStillRunning("zsh")).toBe(false);
    expect(isClaudeStillRunning("bash")).toBe(false);
    expect(isClaudeStillRunning("-zsh")).toBe(false);
    expect(isClaudeStillRunning("fish\n")).toBe(false);
  });

  it("空なら確かめられなかったとみなす", () => {
    expect(isClaudeStillRunning("")).toBe(false);
  });
});
