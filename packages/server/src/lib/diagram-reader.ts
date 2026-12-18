/**
 * 図ファイルを読み、meta CSP を注入して返す。
 *
 * `resolveDiagramPath` は文字列上の封じ込め（`DIAGRAM_DIR` 配下かどうか）しか
 * 見ないため、`DIAGRAM_DIR/x.diagram.html` が worktree 外を指す
 * シンボリックリンクだった場合は素通りしてしまう。ここでは
 * `html-path-validator.ts` と同じ水準で open→fstat→realpath+stat による
 * TOCTOU 対策を行い、実体（realpath）が `DIAGRAM_DIR` 配下に収まっている
 * ことまで検証する。
 */

import fs from "node:fs";
import path from "node:path";
import { extractTitle, injectCsp } from "./diagram-file.js";
import { injectDiagramImageLayer } from "./diagram-image-layer.js";
import { injectDiagramLinkLayer } from "./diagram-link-layer.js";
import { injectDiagramNextLayer } from "./diagram-next-layer.js";
import { DIAGRAM_DIR, resolveDiagramPath } from "./diagram-path.js";
import { injectDiagramPinchLayer } from "./diagram-pinch-layer.js";
import { injectDiagramReplyLayer } from "./diagram-reply-layer.js";
import { injectDiagramScrollLayer } from "./diagram-scroll-layer.js";
import { injectDiagramSketchLayer } from "./diagram-sketch-layer.js";
import { injectDiagramTodoLayer } from "./diagram-todo-layer.js";
import { errnoCode, errnoMessage } from "./errors.js";
import { m } from "./i18n.js";

export type ReadDiagramResult =
  | {
      ok: true;
      absPath: string;
      /** 配信用に注入した HTML */
      html: string;
    }
  | { ok: false; status: number; error: string };

export type ReadDiagramTitleResult =
  | { ok: true; absPath: string; title: string | null }
  | { ok: false; status: number; error: string };

type ReadRawResult =
  | { ok: true; absPath: string; raw: string }
  | { ok: false; status: number; error: string };

/**
 * TOCTOU 対策込みでファイルを読み、生テキストを返す共通コア。
 * open→fstat→realpath+stat の inode/device 一致と、実体が DIAGRAM_DIR 配下に
 * 収まっていることを検証する（symlink による worktree 外脱出を弾く）。
 */
async function readRawVerified(
  worktreeReal: string,
  relPath: string
): Promise<ReadRawResult> {
  const resolved = resolveDiagramPath(worktreeReal, relPath);
  if (!resolved.ok) return { ok: false, status: 403, error: resolved.error };

  const diagramsDir = path.join(worktreeReal, DIAGRAM_DIR);

  let fd: import("node:fs/promises").FileHandle | null = null;
  try {
    // open はシンボリックリンクを辿る。これにより実体（リンク先）を開く。
    fd = await fs.promises.open(resolved.absPath, fs.constants.O_RDONLY);
    const fdStat = await fd.stat();
    const realPath = await fs.promises.realpath(resolved.absPath);
    const realStat = await fs.promises.stat(realPath);

    // fd と realpath 先の inode/device が一致するか（差し替え検出）
    if (fdStat.ino !== realStat.ino || fdStat.dev !== realStat.dev) {
      return {
        ok: false,
        status: 403,
        error: m().serverFiles.board.identityUnverifiable,
      };
    }

    // 実体（realpath）が worktree の DIAGRAM_DIR 配下に収まっているか
    // （シンボリックリンクで worktree 外を指すケースを弾く）
    if (
      realPath !== diagramsDir &&
      !realPath.startsWith(diagramsDir + path.sep)
    ) {
      return {
        ok: false,
        status: 403,
        error: m().serverFiles.board.realPathOutsideDir(DIAGRAM_DIR),
      };
    }

    const raw = await fd.readFile("utf-8");
    return { ok: true, absPath: resolved.absPath, raw };
  } catch (e) {
    // ENOENT (未作成) だけを「見つかりません」として区別する。EACCES /
    // EISDIR 等の一過性・環境要因のエラーまで 404 に畳むと、Claude には
    // 「ファイルが無い」との区別がつかず無意味な再生成を誘発する
    // (managed-worktree.ts の失敗要因分離と同じ方針)。
    const code = errnoCode(e);
    if (code === "ENOENT") {
      return { ok: false, status: 404, error: m().serverFiles.board.notFound };
    }
    if (code === "EACCES" || code === "EPERM") {
      return {
        ok: false,
        status: 403,
        error: m().serverFiles.board.accessDenied(code),
      };
    }
    return {
      ok: false,
      status: 500,
      error: m().serverFiles.board.readFailed(code, errnoMessage(e)),
    };
  } finally {
    await fd?.close();
  }
}

/**
 * 配信用に読む。書かれた HTML はそのまま見せ、Ark が足すのは meta CSP と、
 * リンクを親で開く層、ピンチを親へ渡す層、スクロール位置を保つ層、押された画像を親へ渡す層、手書きを親へ渡す層、TODOにボタンを付ける層、次の一手を並べる層だけ。
 */
export async function readDiagram(
  worktreeReal: string,
  relPath: string
): Promise<ReadDiagramResult> {
  const read = await readRawVerified(worktreeReal, relPath);
  if (!read.ok) return read;
  return {
    ok: true,
    absPath: read.absPath,
    html: [
      injectDiagramLinkLayer,
      injectDiagramPinchLayer,
      injectDiagramScrollLayer,
      injectDiagramImageLayer,
      injectDiagramSketchLayer,
      injectDiagramTodoLayer,
      injectDiagramNextLayer,
      injectDiagramReplyLayer,
    ].reduce((html, inject) => inject(html), injectCsp(read.raw)),
  };
}

/** 一覧向けに、検証込みで読んで `<title>` だけを返す (注入はしない) */
export async function readDiagramTitle(
  worktreeReal: string,
  relPath: string
): Promise<ReadDiagramTitleResult> {
  const read = await readRawVerified(worktreeReal, relPath);
  if (!read.ok) return read;
  return { ok: true, absPath: read.absPath, title: extractTitle(read.raw) };
}
