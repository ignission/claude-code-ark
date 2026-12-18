import { describe, expect, it } from "vitest";
import {
  findTerminalFileLinks,
  isAllowedFilePath,
} from "./terminal-file-links";

describe("findTerminalFileLinks", () => {
  it("相対パスと行番号を拾い、位置を返す", () => {
    const text = "  edit src/lib/foo.ts:42 done";
    expect(findTerminalFileLinks(text)).toEqual([
      { start: 7, end: 24, path: "src/lib/foo.ts", line: 42 },
    ]);
  });

  it("URLの中のパスは拾わない", () => {
    expect(
      findTerminalFileLinks("see https://example.com/a/b.html now")
    ).toEqual([]);
  });

  it("開いてはいけない絶対パスとパストラバーサルは拾わない", () => {
    expect(findTerminalFileLinks("/etc/passwd.txt ../x/y.ts")).toEqual([]);
    expect(findTerminalFileLinks("/tmp/a/b.png")[0]?.path).toBe("/tmp/a/b.png");
  });
});

describe("isAllowedFilePath", () => {
  it("HTMLの絶対パスは許す", () => {
    expect(isAllowedFilePath("/home/u/r.html")).toBe(true);
    expect(isAllowedFilePath("/home/u/r.ts")).toBe(false);
  });
});
