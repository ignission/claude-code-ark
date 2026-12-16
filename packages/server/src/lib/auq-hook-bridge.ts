/**
 * auq-hook-bridge - Claude の hook 用 settings の生成と、AskUserQuestion の回答待ち
 *
 * ## 回答待ちの正本はサーバーが持つ
 *
 * 対話版 claude は AskUserQuestion (AUQ) の tool_use を、回答か拒否が決まった瞬間に
 * tool_result とまとめて transcript (JSONL) へ書く。質問が画面に出ている間、JSONL には
 * 何も出ない。そこで質問の始まりと終わりを hook と CLI の状態ファイルから取り、
 * セッションごとに「いま画面に出ている質問」を 1 件だけ持つ (`nextPendingAuq`)。
 * クライアントはサーバーが送る `session:auq` をそのまま映し、JSONL から回答済みかを
 * 推し量らない。JSONL は購読のたびに末尾 100 行しか届かず、`/clear` では空になる。
 * そこから推すと、答えた質問が再接続のたびに回答待ちへ戻る。
 *
 * 2.1.330 で実測した hook の流れ:
 *
 * | 場面 | 来るもの |
 * |---|---|
 * | 質問が出る | PreToolUse (tool_use_id 付き) → PermissionRequest (tool_use_id 無し)。状態ファイルは waiting |
 * | 選んで答える | PostToolUse (同じ tool_use_id) → Stop |
 * | Esc で閉じる | hook は来ない。状態ファイルが idle になる |
 *
 * 終わりの決め方:
 *
 * - PostToolUse / PostToolUseFailure で同じ tool_use_id が来たら終わり
 * - 質問した本人 (本体か、同じ agent_id のサブエージェント) の別のイベントが来たら終わり。
 *   質問が出ている間、本人は先へ進めない。来たなら質問はもう画面に無い
 * - SessionStart (compact 以外) と SessionEnd で終わり
 * - 状態ファイルが質問の受信より後に更新され、waiting 以外なら終わり (`isAuqEndedByCli`)。
 *   Esc で閉じたときはこれしか手がかりが無い。`/proc` の無い環境では状態ファイルを
 *   使えないので、画面が入力待ちのまま `SCREEN_STALE_MS` 過ぎたら終わりにする
 *   (`isAuqEndedByScreen`)
 *
 * 記録はメモリにだけ持つ。サーバーを再起動すると、画面に出たままの質問も忘れる
 * (端末の画面には残るので答えられる。端末を自動で開けないだけ)。
 *
 * ## 受け口
 *
 * 質問はセッションの状態の hook (`session-hook-status.ts`、`SESSION_HOOK_PATH`) で受ける。
 * Ark のセッションは環境変数 `ARK_SESSION_ID` で引く。hook の `cwd` は claude が
 * サブディレクトリへ `cd` すると変わるので、cwd で引くと質問を取りこぼす。
 *
 * 専用の受け口 (`AUQ_EVENT_PATH`) は、この変更より前に起動した claude のために残す。
 * 起動済みの claude は `--settings` を読み直さないので、旧い hook のコマンドを持ち続ける。
 * 新しく書く settings には載せない。両方の hook を持つ claude からは同じ質問が 2 回届くが、
 * tool_use_id が同じなので 1 件として扱う。
 *
 * ## セキュリティ
 *
 * - 受け口は token を要求する。token は settings ファイル (0600) の hook コマンドにだけ埋め込む
 * - リモートクライアント (tunnel 経由) からの偽装 POST は token 不一致で拒否する
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  boardSessionStartHookCommand,
  writeBoardSessionStartHookFile,
  writeBoardTurnReminderHookFile,
} from "./board-session-start-hook.js";
import { db } from "./database.js";
import { getDataDir } from "./paths.js";
import {
  ARK_SESSION_ENV,
  SCREEN_STALE_MS,
  SESSION_HOOK_EVENTS,
  SESSION_HOOK_PATH,
  SESSION_HOOK_QUERY,
} from "./session-hook-status.js";

export const AUQ_EVENT_PATH = "/api/internal/auq-event";
export const AUQ_TOKEN_HEADER = "x-ark-auq-token";

/** 画面に出ている AskUserQuestion (セッションごとに 1 件) */
export interface PendingAuq {
  /** tool_use_id。旧い hook で欠けていれば受信時刻から作る */
  id: string;
  /** サーバーが受信した時刻 (epoch ms)。状態ファイルの更新時刻と比べる */
  at: number;
  /** 質問したサブエージェントの agent_id。本体なら null */
  agentId: string | null;
  /** tool_input.questions の生データ (形はクライアントが確かめる) */
  questions: unknown;
}

/** hook の stdin のうち、回答待ちの判定に使う欄だけ */
export interface AuqHookEvent {
  event: string;
  toolName: string | null;
  toolUseId: string | null;
  agentId: string | null;
  /** SessionStart の source */
  source: string | null;
  /** PreToolUse の tool_input.questions */
  questions: unknown;
}

const AUQ_TOOL = "AskUserQuestion";

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * hook の JSON を読む。イベント名が無ければ fallbackEvent を使い、それも無ければ null。
 * 旧い専用の受け口には PreToolUse しか来ないので、そこでは fallbackEvent を渡す
 */
export function parseAuqHookEvent(
  body: unknown,
  fallbackEvent?: string
): AuqHookEvent | null {
  if (typeof body !== "object" || body === null) return null;
  const json = body as Record<string, unknown>;
  const event = str(json.hook_event_name) ?? fallbackEvent ?? null;
  if (!event) return null;
  const input = json.tool_input;
  return {
    event,
    toolName: str(json.tool_name),
    toolUseId: str(json.tool_use_id),
    agentId: str(json.agent_id),
    source: str(json.source),
    questions:
      typeof input === "object" && input !== null
        ? (input as Record<string, unknown>).questions
        : undefined,
  };
}

/** hook のイベントを 1 件当てて、次の回答待ちを返す。決まりは冒頭のコメント */
export function nextPendingAuq(
  prev: PendingAuq | null,
  ev: AuqHookEvent,
  now: number
): PendingAuq | null {
  const isAuq = ev.toolName === AUQ_TOOL;
  if (ev.event === "PreToolUse" && isAuq) {
    // 2 つの受け口から同じ質問が届いても、最初の受信のまま
    if (prev && ev.toolUseId && prev.id === ev.toolUseId) return prev;
    if (!Array.isArray(ev.questions)) return prev;
    return {
      id: ev.toolUseId ?? `at:${now}`,
      at: now,
      agentId: ev.agentId,
      questions: ev.questions,
    };
  }
  if (!prev) return null;
  switch (ev.event) {
    case "SessionStart":
      return ev.source === "compact" ? prev : null;
    case "SessionEnd":
      return null;
    // 質問を出すときに PreToolUse の後から来る。tool_use_id を持たない
    case "PermissionRequest":
      if (isAuq) return prev;
      break;
    case "PostToolUse":
    case "PostToolUseFailure":
      if (isAuq && (ev.toolUseId === null || ev.toolUseId === prev.id))
        return null;
      break;
  }
  // 質問した本人が先へ進んだ = 質問はもう画面に無い
  return ev.agentId === prev.agentId ? null : prev;
}

/**
 * `/proc` の無い環境 (状態ファイルを読めない) で、画面から質問が終わったと言えるか。
 * 最終の状態が入力待ち (IDLE / READY) のまま、受信から `SCREEN_STALE_MS` 過ぎたら終わり
 * (Esc で閉じたとき。冒頭のコメント)。質問が出ている間、hook の記録は awaiting なので、
 * 画面が入力待ちになるのは閉じたあとだけ
 */
export function isAuqEndedByScreen(
  pending: PendingAuq,
  status: string,
  now: number
): boolean {
  return (
    (status === "IDLE" || status === "READY") &&
    now - pending.at > SCREEN_STALE_MS
  );
}

/**
 * 状態ファイルから、質問が終わったと言えるか。受信より後に更新され、waiting 以外なら
 * 終わり (Esc で閉じたとき。冒頭のコメント)。状態ファイルが無ければ何も言えない
 */
export function isAuqEndedByCli(
  pending: PendingAuq,
  cli: { state: string; updatedAt: number } | null
): boolean {
  if (!cli) return false;
  return cli.updatedAt > pending.at && cli.state !== "waiting";
}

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

export type AuqChangeListener = (
  sessionId: string,
  pending: PendingAuq | null
) => void;

export class AuqHookBridge {
  private token = loadOrCreateToken();
  private settingsPath: string | null = null;
  private pending = new Map<string, PendingAuq>();
  private listener: AuqChangeListener | null = null;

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
    };
    // セッションの状態 (作業中 / 待ち / 終わった) と AskUserQuestion の報告
    // (session-hook-status.ts、冒頭のコメント)。curl は -m で claude を止めず、失敗は捨てる。
    // URL のセッション id は claude の環境変数をシェルが展開する。出力は捨てる
    // (SessionStart / UserPromptSubmit の標準出力は会話に足されるため)
    const statusCommand = `curl -s -g -m 2 -X POST "http://127.0.0.1:${port}${SESSION_HOOK_PATH}?${SESSION_HOOK_QUERY}=\${${ARK_SESSION_ENV}:-}" -H 'Content-Type: application/json' -H '${AUQ_TOKEN_HEADER}: ${this.token}' --data-binary @- >/dev/null 2>&1 || true`;
    for (const event of SESSION_HOOK_EVENTS) {
      hooks[event] = [
        ...(hooks[event] ?? []),
        { hooks: [{ type: "command", command: statusCommand }] },
      ];
    }
    // 毎ターンの会話の地図の念押し (board-session-start-hook.ts の冒頭)。状態の hook と違い、
    // 標準出力を会話に足すためのもの
    const turnReminderHookPath = writeBoardTurnReminderHookFile(dataDir);
    hooks.UserPromptSubmit = [
      ...(hooks.UserPromptSubmit ?? []),
      {
        hooks: [
          {
            type: "command",
            command: boardSessionStartHookCommand(turnReminderHookPath),
          },
        ],
      },
    ];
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

  /** 回答待ちが変わったときに呼ぶ (index.ts が session:auq を送る) */
  onChange(listener: AuqChangeListener): void {
    this.listener = listener;
  }

  /** hook のイベントを当てる。回答待ちが変われば listener を呼ぶ */
  applyHookEvent(
    sessionId: string,
    ev: AuqHookEvent,
    now = Date.now()
  ): PendingAuq | null {
    const prev = this.pending.get(sessionId) ?? null;
    const next = nextPendingAuq(prev, ev, now);
    this.set(sessionId, prev, next);
    return next;
  }

  /**
   * 状態ファイル (読めない環境では画面から出した状態) を照らし合わせ、Esc で閉じた
   * 質問を終える
   */
  reconcile(
    sessionId: string,
    input: {
      cliSupported: boolean;
      cli: { state: string; updatedAt: number } | null;
      status: string;
      now?: number;
    }
  ): void {
    const prev = this.pending.get(sessionId);
    if (!prev) return;
    const ended = input.cliSupported
      ? isAuqEndedByCli(prev, input.cli)
      : isAuqEndedByScreen(prev, input.status, input.now ?? Date.now());
    if (ended) this.set(sessionId, prev, null);
  }

  getPending(sessionId: string): PendingAuq | null {
    return this.pending.get(sessionId) ?? null;
  }

  /** 生きているセッション以外の記録を捨てる (停止・再起動で id が消えたもの) */
  retainOnly(sessionIds: Iterable<string>): void {
    const alive = new Set(sessionIds);
    for (const id of Array.from(this.pending.keys())) {
      if (!alive.has(id)) this.pending.delete(id);
    }
  }

  private set(
    sessionId: string,
    prev: PendingAuq | null,
    next: PendingAuq | null
  ): void {
    if (prev === next) return;
    if (next) this.pending.set(sessionId, next);
    else this.pending.delete(sessionId);
    this.listener?.(sessionId, next);
  }
}

export const auqHookBridge = new AuqHookBridge();
