/**
 * auq-hook-bridge - Claude hooks 用 settings の生成と AUQ 連携
 *
 * 背景 (チャット UI v3):
 *   対話版 claude は AskUserQuestion の tool_use を「ユーザーが回答/拒否した
 *   瞬間」に tool_result とまとめて transcript (JSONL) へ書く。質問が画面に
 *   表示されている間、JSONL には何も出ない。そのため質問が出た瞬間を知って
 *   端末を開く (回答は端末で行う) には JSONL 以外の情報源が必要になる。
 *
 * 方式:
 *   セッション起動時の claude コマンドに `--settings <このモジュールが生成
 *   する JSON>` を注入し、PreToolUse (matcher: AskUserQuestion) hook で
 *   tool_input を Ark の HTTP エンドポイント (/api/internal/auq-event) へ
 *   POST させる。hook の stdin には { session_id, cwd, tool_name, tool_input }
 *   の構造化 JSON が来るため、tmux 画面のパースは一切不要。
 *   (2026-06-10 実機検証: 質問表示とほぼ同時に発火、--dangerously-skip-
 *   permissions と共存可)
 *
 * 同じ settings に、セッションの状態 (作業中 / 待ち / 終わった) を報告する
 * hook も載せる。決まりは session-hook-status.ts にある。
 *
 * セキュリティ:
 *   - エンドポイントは起動毎に生成するランダム token を要求する
 *   - token は settings ファイル (0600) の hook コマンドにのみ埋め込まれる
 *   - リモートクライアント (tunnel 経由) からの偽装 POST は token 不一致で拒否
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  boardSessionStartHookCommand,
  writeBoardSessionStartHookFile,
} from "./board-session-start-hook.js";
import { db } from "./database.js";
import { getDataDir } from "./paths.js";
import {
  ARK_SESSION_ENV,
  SESSION_HOOK_EVENTS,
  SESSION_HOOK_PATH,
  SESSION_HOOK_QUERY,
} from "./session-hook-status.js";

export const AUQ_EVENT_PATH = "/api/internal/auq-event";
export const AUQ_TOKEN_HEADER = "x-ark-auq-token";

/** hook 受信した回答待ち質問 (セッション毎に最新 1 件) */
export interface PendingAuq {
  /** サーバー受信時刻 epoch ms */
  at: number;
  /** tool_input.questions の生データ */
  questions: unknown;
}

const PENDING_TTL_MS = 10 * 60 * 1000;
const TOKEN_SETTING_KEY = "auq_hook_token";

/**
 * hook token は DB (settings テーブル) に永続化して再利用する。
 * 対話版 claude は起動時に読んだ settings (hook command 内の token) を
 * 生存中ずっと保持するため、サーバー再起動で token が変わると既存
 * セッションの hook がすべて 403 になる。
 */
function loadOrCreateToken(): string {
  try {
    const saved = db.getSetting(TOKEN_SETTING_KEY);
    if (typeof saved === "string" && /^[a-f0-9]{32,}$/.test(saved)) {
      return saved;
    }
    const fresh = randomBytes(24).toString("hex");
    db.setSetting(TOKEN_SETTING_KEY, fresh);
    return fresh;
  } catch {
    // DB が使えない場合は ephemeral にフォールバック (この起動中のみ有効)
    return randomBytes(24).toString("hex");
  }
}

export class AuqHookBridge {
  private token = loadOrCreateToken();
  private settingsPath: string | null = null;
  /** worktreePath や sessionId をキーにしない: 受け口で解決した sessionId で保持 */
  private pending = new Map<string, PendingAuq>();

  /** hook 認証 token の検証 (タイミング攻撃を避ける定数時間比較) */
  verifyToken(value: unknown): boolean {
    if (typeof value !== "string") return false;
    const a = Buffer.from(value);
    const b = Buffer.from(this.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * hook 定義入りの claude 用 settings JSON を data dir に書き出し、
   * そのパスを返す (claude 起動コマンドの --settings に渡す)。
   * port はサーバーの実 listen port。
   */
  writeSettingsFile(port: number): string {
    const dataDir = getDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const settingsPath = path.join(dataDir, "ark-claude-settings.json");
    const boardSessionStartHookPath = writeBoardSessionStartHookFile(dataDir);
    // curl: -m 3 で TUI をブロックしない / 失敗は無視 (hook が claude の
    // 進行を止めないことを最優先)。stdin の JSON をそのまま転送する。
    const command = `curl -s -m 3 -X POST 'http://127.0.0.1:${port}${AUQ_EVENT_PATH}' -H 'Content-Type: application/json' -H '${AUQ_TOKEN_HEADER}: ${this.token}' --data-binary @- >/dev/null 2>&1 || true`;
    const hooks: Record<string, unknown[]> = {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: boardSessionStartHookCommand(boardSessionStartHookPath),
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: "AskUserQuestion",
          hooks: [{ type: "command", command }],
        },
      ],
    };
    // セッションの状態 (作業中 / 待ち / 終わった) の報告 (session-hook-status.ts)。
    // URL のセッション id は claude の環境変数をシェルが展開する。出力は捨てる
    // (SessionStart / UserPromptSubmit の標準出力は会話に足されるため)
    const statusCommand = `curl -s -g -m 2 -X POST "http://127.0.0.1:${port}${SESSION_HOOK_PATH}?${SESSION_HOOK_QUERY}=\${${ARK_SESSION_ENV}:-}" -H 'Content-Type: application/json' -H '${AUQ_TOKEN_HEADER}: ${this.token}' --data-binary @- >/dev/null 2>&1 || true`;
    for (const event of SESSION_HOOK_EVENTS) {
      hooks[event] = [
        ...(hooks[event] ?? []),
        { hooks: [{ type: "command", command: statusCommand }] },
      ];
    }
    const settings = { hooks };
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, {
      mode: 0o600,
    });
    // writeFileSync の mode は新規作成時にしか適用されないため、
    // 既存ファイル (前回起動の生成物) の permission も明示的に矯正する
    // (token を含むファイルなので 0600 を assert する)
    fs.chmodSync(settingsPath, 0o600);
    this.settingsPath = settingsPath;
    return settingsPath;
  }

  getSettingsPath(): string | null {
    return this.settingsPath;
  }

  /** hook 受信を記録する (同一セッションの古い質問は上書き) */
  setPending(sessionId: string, questions: unknown): PendingAuq {
    const entry: PendingAuq = { at: Date.now(), questions };
    this.pending.set(sessionId, entry);
    return entry;
  }

  /**
   * セッションの回答待ち質問を返す (TTL 超過は破棄して null)。
   * クライアントの jsonl-subscribe 時の再送に使う。表示すべきかの最終判定
   * (すでに回答済みか) は、クライアントが JSONL の AUQ 解決イベント
   * timestamp と `at` を比較して行う。
   */
  getPending(sessionId: string): PendingAuq | null {
    const entry = this.pending.get(sessionId);
    if (!entry) return null;
    if (Date.now() - entry.at > PENDING_TTL_MS) {
      this.pending.delete(sessionId);
      return null;
    }
    return entry;
  }

  clearPending(sessionId: string): void {
    this.pending.delete(sessionId);
  }
}

export const auqHookBridge = new AuqHookBridge();
