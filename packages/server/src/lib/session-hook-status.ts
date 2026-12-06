/**
 * session-hook-status - Claude Code の hook から取るセッションの状態
 *
 * ## なぜ hook か
 *
 * 状態 (作業中 / 許可や質問の待ち / 終わった) の判定は、もともと tmux の画面
 * (`bridge-collector.ts` の `detectStatus` / `detectAwaiting`) を正規表現で読んでいた。
 * 画面の文言は CLI の版で変わるうえ、Claude が書いた本文に同じ文言が混ざると
 * 誤検知する。Claude Code は自分の状態を端末へ報告しない (OSC 7501 のような
 * 仕組みが無い) ので、代わりに hook で報告させる。
 *
 * **状態の正本はこの hook で、画面判定は予備に下げる。** 画面判定を使うのは、
 * hook がまだ 1 件も来ていない (サーバーの再起動直後、起動したばかり) か、
 * 下の「否定」で hook の主張が崩れたときだけ。
 *
 * ## 受け取り方
 *
 * `auq-hook-bridge.ts` が書く `--settings` の JSON に、`SESSION_HOOK_EVENTS` の
 * hook を足す。hook は stdin の JSON を curl で `SESSION_HOOK_PATH` へ POST する
 * (AUQ と同じ token 付き、`-m` のタイムアウトと `|| true` で claude を止めない。
 * 出力は捨てる。UserPromptSubmit / SessionStart の hook の標準出力は会話に足されるため、
 * 何か出すとセッションに文脈を注入することになる)。
 *
 * イベントを Ark のセッションに結びつけるのは、tmux の作成時に渡す環境変数
 * `ARK_SESSION_ID` (tmux セッション名の `ark-` を除いた部分)。hook のコマンドは
 * claude の環境を継ぐので、URL の `ark_session` にそのまま載る。hook の `cwd` は
 * claude が `cd` すると変わるので主には使わない。`ARK_SESSION_ID` が無いセッション
 * (この変更より前に作った tmux) だけ、`cwd` を worktree と突き合わせる。
 *
 * 起動済みの claude は `--settings` の書き換えを読み直さない (2.1.337 で実測)。
 * この変更より前に起動したセッションには状態の hook が来ず、画面判定のまま動く。
 *
 * ## イベント → 状態 (`applySessionHookEvent`)
 *
 * | イベント | 状態 |
 * |---|---|
 * | SessionStart (startup / resume / clear) | idle (まだ誰の番でもない。READY かは transcript で決める) |
 * | SessionStart (compact) | 変えない (自動 compact はターンの途中で起きる) |
 * | SessionEnd | 記録を捨てる (`/clear` なら直後に SessionStart が来る) |
 * | UserPromptSubmit | thinking |
 * | PreToolUse | tool (AskUserQuestion だけ awaiting) |
 * | PermissionRequest | awaiting |
 * | PostToolUse / PostToolUseFailure | thinking |
 * | Stop / StopFailure | idle。`stoppedAt` を記録する |
 *
 * サブエージェントのイベント (`agent_id` 付き) は、許可と質問 (awaiting) だけを採る。
 * 道具の実行まで採ると、本体が止まったあとに裏で動くサブエージェントが状態を
 * 上書きし、本体の awaiting も消してしまう。SubagentStop も使わない
 * (本体の Stop の後に内部のエージェントの SubagentStop が来る。実測)。
 *
 * Notification は登録しない。`permission_prompt` は許可の画面から約 6 秒遅れて
 * 来るだけで、PermissionRequest と重なる。PermissionRequest は許可の画面を出すときだけ
 * 来る。auto mode で自動で許可された道具には来ず、AskUserQuestion には来る (実測)。
 *
 * ## hook が来ないときの否定 (`resolveHookStatus`)
 *
 * hook には穴がある (いずれも 2.1.337 で実測)。
 *
 * - 許可の画面で Esc / 拒否: hook は 1 件も来ない
 * - 道具の実行中に Esc: PostToolUse も Stop も来ない (公式の文書も、Stop は
 *   ユーザーの中断で発火しないと書いている)
 * - 許可したあと: 道具が終わる PostToolUse まで hook が来ない
 * - claude のクラッシュ: SessionEnd が来ない
 *
 * そこで CLI の状態ファイル (`cli-session-status.ts`。`busy` / `waiting` / `idle`) を
 * 照合に使う。上の場面ではどれも状態ファイルが正しく動く (Esc で `idle`、許可の
 * 画面で `waiting`、許可したあと `busy`)。**状態ファイルの更新が最後の hook より
 * 新しく、hook の主張と食い違えば、状態ファイルを採る。** 時刻の比べ方にしたのは、
 * 固定の猶予時間を置くと、その間だけ誤った状態を出すため。
 *
 * - hook は作業中 / 待ち、状態ファイルは `idle` → hook を捨てて画面判定へ
 * - hook は awaiting、状態ファイルは `busy` → 作業中 (許可された)
 * - hook は awaiting 以外、状態ファイルは `waiting` → awaiting (hook を取りこぼした)
 * - hook は idle、状態ファイルは `busy` → 作業中 (`cliStateForMerge`。裏のサブ
 *   エージェントや、UserPromptSubmit を経ずに始まったターン)
 * - 状態ファイルが読めない (claude が死んだ、古い CLI) → hook を捨てる
 * - 状態ファイルの会話 id が hook のものと違う (hook の無い claude を手で起動した)
 *   → hook を捨てる
 *
 * `/proc` の無い環境 (macOS) では状態ファイルを使えないので、画面で否定する。
 * hook が作業中 / 待ちと言うのに画面が入力待ちのまま `SCREEN_STALE_MS` 過ぎたら
 * 画面判定へ戻す。awaiting なのに画面が作業中なら作業中にする。idle なのに画面が
 * 作業中か待ちなら画面判定へ戻す。否定が外れたときに
 * 出るのは、この変更の前と同じ画面判定の結果で、それより悪い状態には倒れない。
 *
 * 記録はメモリにだけ持つ。サーバーを再起動すると消え、次の hook が来るまでは
 * 画面判定に戻る。
 *
 * ## 「終わった」
 *
 * Stop / StopFailure の時刻を `stoppedAt` に持つ (`getStoppedAt`)。`backgroundTasks` は
 * Stop の時点で裏に残っていた作業の数で、0 でなければ「止まったが、まだ終わっていない」。
 * セッション一覧の「終わったがまだ見ていない」はこの 2 つで決める
 * (使い方の決まりは `session-unseen-done.ts`)。
 */

import type { BridgeSessionStatus } from "@ark/shared";
import type { CliSessionRecord } from "./cli-session-status.js";

export const SESSION_HOOK_PATH = "/api/internal/session-hook";

/** hook のコマンドが Ark のセッション id を載せるクエリ */
export const SESSION_HOOK_QUERY = "ark_session";

/** tmux の作成時にセッションへ渡す環境変数 */
export const ARK_SESSION_ENV = "ARK_SESSION_ID";

/** `--settings` に登録するイベント。変換表で使うものだけ */
export const SESSION_HOOK_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
] as const;

/** `/proc` の無い環境で、画面が hook を否定するまでの時間 */
export const SCREEN_STALE_MS = 10_000;

export type HookActivity = "thinking" | "tool" | "awaiting" | "idle";

export interface HookStatusEntry {
  activity: HookActivity;
  /** 最後に状態を変えた hook の受信時刻 (epoch ms) */
  at: number;
  /** claude の会話 id (hook の session_id)。CLI の状態ファイルとの照合に使う */
  claudeSessionId: string | null;
  /** Stop / StopFailure を受けた時刻。次のターンが始まれば null */
  stoppedAt: number | null;
  /** Stop の時点で裏に残っていた作業の数 */
  backgroundTasks: number;
}

/** hook の stdin のうち、状態の判定に使う欄だけ */
export interface SessionHookEvent {
  event: string;
  claudeSessionId: string | null;
  cwd: string | null;
  toolName: string | null;
  agentId: string | null;
  /** SessionStart の source */
  source: string | null;
  backgroundTasks: number;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** hook の JSON を読む。イベント名が無ければ null */
export function parseSessionHookPayload(
  body: unknown
): SessionHookEvent | null {
  if (typeof body !== "object" || body === null) return null;
  const json = body as Record<string, unknown>;
  const event = str(json.hook_event_name);
  if (!event) return null;
  return {
    event,
    claudeSessionId: str(json.session_id),
    cwd: str(json.cwd),
    toolName: str(json.tool_name),
    agentId: str(json.agent_id),
    source: str(json.source),
    backgroundTasks: Array.isArray(json.background_tasks)
      ? json.background_tasks.length
      : 0,
  };
}

export interface HookSessionLookup {
  hasSession(sessionId: string): boolean;
  sessionIdByWorktree(cwd: string): string | null;
}

/**
 * hook のイベントがどの Ark セッションのものかを決める。
 *
 * `ARK_SESSION_ID` (URL の `ark_session`) を優先する。無い・知らない id のときだけ
 * `cwd` を worktree と突き合わせる (この変更より前に作った tmux には環境変数が無い)。
 * どちらでも引けなければ null (Ark 管理外の claude)。
 */
export function resolveHookSessionId(
  query: unknown,
  cwd: string | null,
  lookup: HookSessionLookup
): string | null {
  if (
    typeof query === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/.test(query) &&
    lookup.hasSession(query)
  )
    return query;
  return cwd ? lookup.sessionIdByWorktree(cwd) : null;
}

const AWAITING_TOOLS = new Set(["AskUserQuestion"]);

/**
 * hook のイベントを 1 件当てて、次の記録を返す。
 * null は「記録を持たない」(画面判定に任せる)。採らないイベントは prev をそのまま返す。
 */
export function applySessionHookEvent(
  prev: HookStatusEntry | null,
  ev: SessionHookEvent,
  now: number
): HookStatusEntry | null {
  const next = (
    activity: HookActivity,
    extra: Partial<HookStatusEntry> = {}
  ): HookStatusEntry => ({
    activity,
    at: now,
    claudeSessionId: ev.claudeSessionId ?? prev?.claudeSessionId ?? null,
    stoppedAt: null,
    backgroundTasks: 0,
    ...extra,
  });

  // サブエージェントからは、ユーザーの操作が要る場面だけを採る
  if (ev.agentId) {
    if (ev.event === "PermissionRequest") return next("awaiting");
    if (ev.event === "PreToolUse" && AWAITING_TOOLS.has(ev.toolName ?? ""))
      return next("awaiting");
    return prev;
  }

  switch (ev.event) {
    case "SessionStart":
      return ev.source === "compact" ? prev : next("idle");
    case "SessionEnd":
      return null;
    case "UserPromptSubmit":
      return next("thinking");
    case "PreToolUse":
      return next(AWAITING_TOOLS.has(ev.toolName ?? "") ? "awaiting" : "tool");
    case "PermissionRequest":
      return next("awaiting");
    case "PostToolUse":
    case "PostToolUseFailure":
      return next("thinking");
    case "Stop":
    case "StopFailure":
      return next("idle", {
        stoppedAt: now,
        backgroundTasks: ev.backgroundTasks,
      });
    default:
      return prev;
  }
}

const ACTIVITY_STATUS: Record<HookActivity, BridgeSessionStatus> = {
  thinking: "THINK",
  tool: "TOOL",
  awaiting: "AWAITING",
  idle: "IDLE",
};

export interface HookStatusInput {
  entry: HookStatusEntry | null;
  /** CLI の状態ファイルを読める環境か (`/proc` があるか) */
  cliSupported: boolean;
  /** 生存を確かめた状態ファイルの記録。読めなければ null */
  cliRecord: Pick<CliSessionRecord, "state" | "sessionId" | "updatedAt"> | null;
  /** 画面から出した状態 (予備) */
  screen: BridgeSessionStatus;
  now: number;
}

/**
 * hook の記録から状態を出す。null は「hook は何も言えない」で、呼び出し側は
 * 画面と状態ファイルによる従来の判定を使う。否定の決まりは冒頭のコメント。
 *
 * idle は "IDLE" を返す。READY に倒すか (transcript に会話があるか) は呼び出し側が決める。
 */
export function resolveHookStatus(
  input: HookStatusInput
): BridgeSessionStatus | null {
  const { entry, cliRecord, screen, now } = input;
  if (!entry) return null;
  // 画面に claude 自体の異常 (panic 等) が出ていれば、そちらを出す
  if (screen === "ERR") return null;
  const claimed = ACTIVITY_STATUS[entry.activity];
  const working = entry.activity !== "idle";

  if (input.cliSupported) {
    if (!cliRecord) return null;
    if (
      entry.claudeSessionId &&
      cliRecord.sessionId &&
      entry.claudeSessionId !== cliRecord.sessionId
    )
      return null;
    if (cliRecord.updatedAt > entry.at) {
      if (working && cliRecord.state === "idle") return null;
      if (cliRecord.state === "busy" && entry.activity === "awaiting")
        return "TOOL";
      if (cliRecord.state === "waiting" && entry.activity !== "awaiting")
        return "AWAITING";
    }
    return claimed;
  }

  const screenWorking = screen === "TOOL" || screen === "THINK";
  if (working) {
    const screenIdle = screen === "IDLE" || screen === "READY";
    if (screenIdle && now - entry.at > SCREEN_STALE_MS) return null;
    if (entry.activity === "awaiting" && screenWorking) return screen;
  } else if (screenWorking || screen === "AWAITING") {
    // UserPromptSubmit を経ずに始まったターン等。画面が動いていれば画面に譲る
    return null;
  }
  return claimed;
}

/**
 * hook の記録を返したあと、CLI の busy による格上げ (`mergeCliSessionState`) に
 * 渡してよい状態を返す。
 *
 * 裏に作業を残さずに Stop したあとの古い busy (Stop より前に書かれたもの) では
 * 格上げしない。状態ファイルは Stop の直後に idle へ変わるが、その間の 1 tick だけ
 * 作業中に見えるのを避ける。裏に作業が残っている Stop では格上げする。裏で
 * サブエージェントが動くあいだ、状態ファイルは busy のまま更新時刻がターンの
 * 開始から進まない (2.1.337 で実測) ので、時刻では新旧を見分けられない。
 */
export function cliStateForMerge(
  hookStatus: BridgeSessionStatus | null,
  entry: HookStatusEntry | null,
  cliRecord: Pick<CliSessionRecord, "state" | "updatedAt"> | null
): CliSessionRecord["state"] | null {
  if (!cliRecord) return null;
  if (
    hookStatus === "IDLE" &&
    entry &&
    entry.backgroundTasks === 0 &&
    cliRecord.updatedAt <= entry.at
  )
    return null;
  return cliRecord.state;
}

/** Ark のセッション id ごとの hook の記録 */
export class SessionHookStatusStore {
  private readonly entries = new Map<string, HookStatusEntry>();

  apply(
    sessionId: string,
    ev: SessionHookEvent,
    now = Date.now()
  ): HookStatusEntry | null {
    const next = applySessionHookEvent(
      this.entries.get(sessionId) ?? null,
      ev,
      now
    );
    if (next) this.entries.set(sessionId, next);
    else this.entries.delete(sessionId);
    return next;
  }

  get(sessionId: string): HookStatusEntry | null {
    return this.entries.get(sessionId) ?? null;
  }

  /** Stop / StopFailure を受けた時刻。次のターンが始まっていれば null */
  getStoppedAt(sessionId: string): number | null {
    return this.entries.get(sessionId)?.stoppedAt ?? null;
  }

  /**
   * hook を経ずに始まったターンを見たとき、前のターンの Stop の時刻を捨てる。
   * 裏の作業が残る Stop は、裏の作業で作業中に見えるので捨てない。
   * 決まりは `session-unseen-done.ts` の `hookStopForPreview`
   */
  dropStopOnNewTurn(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.stoppedAt === null || entry.backgroundTasks > 0) return;
    this.entries.set(sessionId, { ...entry, stoppedAt: null });
  }

  /** 生きているセッション以外の記録を捨てる (停止・再起動で id が消えたもの) */
  retainOnly(sessionIds: Iterable<string>): void {
    const alive = new Set(sessionIds);
    for (const id of Array.from(this.entries.keys())) {
      if (!alive.has(id)) this.entries.delete(id);
    }
  }
}

export const sessionHookStatusStore = new SessionHookStatusStore();
