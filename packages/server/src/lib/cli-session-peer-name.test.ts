/**
 * cli-session-status の peerNameFor: 状態ファイルからセッションの名前 (SendMessage の宛先) を引く。
 * 一時ディレクトリにダミーの sessions/*.json を置き、実際の fs で読む。/proc と時計だけ差し替える。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CliSessionIo,
  CliSessionStatusReader,
  nodeCliSessionIo,
} from "./cli-session-status.js";

/** /proc/<pid>/stat の 1 行。22 番目 (starttime) だけを差し替えて使う */
function procStat(pid: number, starttime: string): string {
  // ')' の後ろは 3 番目 (state) から始まる。4〜21 番目を埋め、22 番目に starttime を置く
  const fields = Array.from({ length: 18 }, (_, i) => String(i + 4));
  return `${pid} (claude) S ${fields.join(" ")} ${starttime}`;
}

let configDir: string;
let sessionsDir: string;
let now: number;
/** 生きている pid → starttime */
let alive: Map<number, string>;
let readFiles: string[];

function makeReader(platform: NodeJS.Platform = "linux") {
  const io: CliSessionIo = {
    ...nodeCliSessionIo,
    platform,
    readFile: file => {
      readFiles.push(file);
      return nodeCliSessionIo.readFile(file);
    },
    readProcStat: pid => {
      const start = alive.get(pid);
      return start === undefined ? null : procStat(pid, start);
    },
    now: () => now,
  };
  return new CliSessionStatusReader(io, { warn: () => {} });
}

/** 生きているセッションの状態ファイルを置く */
function writeSession(
  pid: number,
  fields: Record<string, unknown>,
  { live = true }: { live?: boolean } = {}
): void {
  const procStart = `9${pid}`;
  if (live) alive.set(pid, procStart);
  fs.writeFileSync(
    path.join(sessionsDir, `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId: "857f5d45-7cd0-41b4-bf63-3657d97c26e9",
      procStart,
      status: "idle",
      nameSource: "derived",
      ...fields,
    })
  );
}

const lookup = () => ({
  tmuxSessionName: "ark-g305EnVM",
  worktreePath: "/repo/app-fix",
  configDir,
});

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-peer-name-"));
  sessionsDir = path.join(configDir, "sessions");
  fs.mkdirSync(sessionsDir);
  now = 1_000_000;
  alive = new Map();
  readFiles = [];
});

afterEach(() => {
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe("peerNameFor", () => {
  it("tmux の先頭が Ark の tmux セッション名と一致する記録の name を返す", () => {
    writeSession(100, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@372.%372",
      name: "app-fix-e5",
      updatedAt: 10,
    });
    writeSession(101, {
      cwd: "/repo/other",
      tmux: "ark-other:@1.%1",
      name: "other-a1",
      updatedAt: 20,
    });
    expect(makeReader().peerNameFor(lookup())).toEqual({
      name: "app-fix-e5",
      missing: null,
    });
  });

  it("tmux で見つからなければ、tmux を持たない記録を cwd で探す", () => {
    writeSession(100, { cwd: "/repo/app-fix/", name: "app-fix-e5" });
    expect(makeReader().peerNameFor(lookup())).toEqual({
      name: "app-fix-e5",
      missing: null,
    });
  });

  it("cwd が同じでも、別の tmux の記録は採らない (別のセッションの宛先を返さない)", () => {
    writeSession(100, {
      cwd: "/repo/app-fix",
      tmux: "other-tmux:@1.%1",
      name: "someone-else",
    });
    expect(makeReader().peerNameFor(lookup())).toEqual({
      name: null,
      missing: "not_found",
    });
  });

  it("候補が複数あれば updatedAt が新しいものを採る", () => {
    writeSession(100, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@1.%1",
      name: "old-name",
      updatedAt: 10,
      // updatedAt で選ぶ (statusUpdatedAt ではない)
      statusUpdatedAt: 999,
    });
    writeSession(101, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@2.%2",
      name: "new-name",
      updatedAt: 20,
      statusUpdatedAt: 1,
    });
    expect(makeReader().peerNameFor(lookup()).name).toBe("new-name");
  });

  it("プロセスが死んだ記録は採らない", () => {
    writeSession(
      100,
      {
        cwd: "/repo/app-fix",
        tmux: "ark-g305EnVM:@1.%1",
        name: "dead-name",
        updatedAt: 99,
      },
      { live: false }
    );
    writeSession(101, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@2.%2",
      name: "live-name",
      updatedAt: 1,
    });
    expect(makeReader().peerNameFor(lookup()).name).toBe("live-name");
  });

  it("記録があっても name が無いか空なら no_name", () => {
    writeSession(100, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@1.%1",
      name: "  ",
    });
    expect(makeReader().peerNameFor(lookup())).toEqual({
      name: null,
      missing: "no_name",
    });
  });

  it("状態ファイルがまだ無ければ not_found (ディレクトリごと無くても同じ)", () => {
    expect(makeReader().peerNameFor(lookup())).toEqual({
      name: null,
      missing: "not_found",
    });
    fs.rmSync(sessionsDir, { recursive: true });
    expect(makeReader().peerNameFor(lookup())).toEqual({
      name: null,
      missing: "not_found",
    });
  });

  it("/proc の無い環境では生死を確かめられないので unsupported", () => {
    writeSession(100, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@1.%1",
      name: "app-fix-e5",
    });
    expect(makeReader("darwin").peerNameFor(lookup())).toEqual({
      name: null,
      missing: "unsupported",
    });
  });

  it(".json 以外 (<pid>.<hash>.key) は読まない", () => {
    writeSession(100, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@1.%1",
      name: "app-fix-e5",
    });
    fs.writeFileSync(path.join(sessionsDir, "100.abcdef.key"), "secret");
    makeReader().peerNameFor(lookup());
    expect(readFiles).toEqual([path.join(sessionsDir, "100.json")]);
  });

  it("渡された configDir の sessions を読む (既定の ~/.claude ではなく)", () => {
    writeSession(100, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@1.%1",
      name: "app-fix-e5",
    });
    const reader = makeReader();
    expect(reader.peerNameFor(lookup()).name).toBe("app-fix-e5");
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-peer-other-"));
    try {
      expect(
        reader.peerNameFor({ ...lookup(), configDir: otherDir }).missing
      ).toBe("not_found");
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("名前を変えたら、次に読み直したときに新しい名前を返す (保存しない)", () => {
    const reader = makeReader();
    writeSession(100, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@1.%1",
      name: "app-fix-e5",
    });
    expect(reader.peerNameFor(lookup()).name).toBe("app-fix-e5");
    writeSession(100, {
      cwd: "/repo/app-fix",
      tmux: "ark-g305EnVM:@1.%1",
      name: "renamed",
      nameSource: "user",
    });
    // 読み直しの間隔 (2 秒) が過ぎたら読み直す
    now += 2_000;
    expect(reader.peerNameFor(lookup()).name).toBe("renamed");
  });

  it("状態の判定は tmux も状態も無い記録で崩れない (名前のためだけの記録)", () => {
    writeSession(100, {
      cwd: "/repo/app-fix",
      name: "app-fix-e5",
      status: undefined,
    });
    const reader = makeReader();
    expect(reader.recordFor(lookup())).toBeNull();
    expect(reader.peerNameFor(lookup()).name).toBe("app-fix-e5");
  });
});
