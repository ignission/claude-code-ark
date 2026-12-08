/**
 * 新しいタスク: worktree を作り、セッションを起動し、起動を待って最初の文を送る。
 *
 * MCP の task_start (セッションの Claude が子タスクを起こす) と、Socket.IO の task:start
 * (人がサイドバー・モバイル・分岐TODOから起こす) の共通の実装。経路は人が手でやる
 * worktree:create → (自動起動) → session:send と同じものを順に呼ぶだけで、別の起動方法は持たない。
 *
 * ## 送ってよいかの判定 (waitForPromptReady)
 *
 * claude の起動コマンドを打った直後は、シェルのプロンプトとコマンドだけが画面にあり、
 * bridgeStatus は READY に倒れる。ここで送ると文がシェルに打ち込まれて実行される。
 * そのため次の 2 つが揃ったのを 2 回続けて見てから送る。2 回目は画面を取り直して、
 * 確認のメニューが出ていないことと入力欄の描画を待つためのもの (状態ファイルの読み取りは
 * 2 秒キャッシュされるので、続けた 2 回で同じ値になることがある)。
 *
 * - CLI の状態ファイルが書かれ、状態が idle (claude 本体が起動して入力待ち)
 * - bridgeStatus が READY か IDLE (画面に許諾や確認のメニューが出ていない)
 *
 * AWAITING (フォルダの信頼の確認など) が出ていたら送らない。答えるのは人なので、
 * 待ちの上限 (DEFAULT_WAIT) まで待ち、それでも出ていれば送らずに終える。状態ファイルを
 * 読めない環境 (/proc の無い macOS) では起動を確かめられないので、待たずに送らない。
 * どちらの場合も worktree とセッションは消さない (起動したところまでは成功している)。
 * 上限まで送れなかったときは、最後に見た bridgeStatus と CLI の状態を detail に残す
 * (送ってよいと判定しなかった理由を、あとから追えるように)。
 *
 * ## 最初の文はArkが届ける (deliverFirstPrompt)
 *
 * 送信は startTask の呼び出し元を待たせずに Ark の中で続け、結果はセッションの行
 * (SQLite) に持つ。親の Claude は task_list の firstPrompt で読む。
 *
 * - pending: 起動を待っている。Ark が送る
 * - sent: send-keys で送った
 * - not_sent: 送っていない。reason に理由。already_started は会話が既に始まっていた
 *   (人か親が先に送った)、interrupted は送る前に Ark が再起動した
 *
 * 行に持つのは、送る前に Ark が再起動すると待ちが消えるため。起動時に pending の行を
 * interrupted にして、黙って成功に見せない。再起動のあとに送り直すことはしない
 * (止まる前に送ったかを確かめられず、二重に送りうる)。
 *
 * **二重に送らない。** 送れるのは 1 回だけで、送る直前に行を pending から sent へ、
 * 比較と更新を 1 つの SQL で変えられたときだけ send-keys する (FirstPromptStore.transition)。
 * Ark のチャットから先に送られたら、同じ方法で pending を already_started にする
 * (index.ts の session:send)。端末から直接打たれた分は行に現れないので、送る直前に
 * transcript に会話があるかも見る。会話が無いと確かめられない (transcript を読めない) ときも
 * 送らない。送信は失敗しても再試行しない (途中まで打ち込んだかを確かめられない)。
 *
 * ## MCP の task_start は 60 秒で打ち切られる
 *
 * Claude Code (2.1.337 で実測) は HTTP の MCP サーバーへのツール呼び出しを 60 秒で打ち切り、
 * `The operation timed out.` を返す (MCP_TOOL_TIMEOUT を設定していないとき)。打ち切られると
 * 親には作れたかも分からない。そこで task_start は呼ばれてから TASK_START_REPLY_BUDGET_MS で
 * 返す (replyWithin)。それまでに送れていなければ pending と返し、送信は上のとおり Ark が続ける。
 * pending のときは、親が自分で送ったり task_start を呼び直したりしないよう、返す文で頼む。
 * 打ち切りの前に返せるのは、worktree の作成とセッションの起動が済んでいる場合だけで、
 * 作成そのものが 60 秒を超えたときは打ち切られる (作成の失敗を返すために、作成は待つ)。
 *
 * ## 名前を省いたとき
 *
 * 人が新しいタスクのダイアログで名前を空にしたら、プロンプトの先頭の行から名前を作る (deriveTaskName)。
 * ブランチ名は英数字と . _ - / だけなので、英数字の語を拾い、無ければ (日本語だけのプロンプトなど)
 * `task-<月日>-<時分>` にする。同名のブランチがあると既存のブランチに付けて作業を引き継いでしまうので、
 * 空いている名前になるまで末尾に `-2`、`-3` を付ける。同じリポジトリで名前を省いた起動が重なったときは、
 * 名前を選んで worktree を作るまでを1つずつ通す (空きを見てから作るまでの間に同じ名前を選ばないため)。ブランチ名だけでは中身が分からないので、
 * プロンプトの先頭の行を worktree の表示名にする (deriveTaskTitle)。名前を渡したときは表示名を付けない。
 * 名前は機械で作る。claude に要約させない (Arkは `claude -p` を使わない)。
 *
 * ## 親子
 *
 * 親の worktree はセッションの行に記録する。親が子の様子を知りたければ、自分で task_list を呼ぶ。
 * 返すのは Ark の一覧に出ている値 (状態の区分、ブランチ、PR) と、子の最後の返事 (子の JSONL から
 * 取る)。子に「終わったら知らせて」と頼まなくても、親は子が何を言ったかを読める。
 * Ark から親へ届ける仕組み (send-keys、hook での注入など) は持たない。親が呼んだときに返すだけで、
 * CLAUDE.md の「コンテキスト機構は持たない」の内側に収まる。定義と理由は transcript-last-reply.ts。
 *
 * 子の終わりを待ちたい親のために、task_start と task_list は子のセッションの名前 (peerName) を返す。
 * Claude Code のセッション間メッセージの宛先で、親が `SendMessage({to: peerName, notify_when_idle: true})`
 * を送っておくと、子のターンが終わったときに Claude Code が 1 回だけ親へ知らせる。知らせるのは
 * Claude Code で、Ark は名前を返すだけ (読み方は cli-session-status.ts の「セッションの名前」)。
 * 名前は子の状態ファイルに書かれるので、task_start は返すまでの上限の内側で少しだけ待つ (waitForPeerName)。
 *
 * ## 別のリポジトリへの切り出し
 *
 * task_start の repo を指定すると、呼び出し元と別のリポジトリに子を作る (解決は task-repo.ts)。
 * 1 つのセッションを入口にして、各リポジトリの仕事を切り出すためのもの。ベースは切り出し先の
 * リモートの既定ブランチの最新 (fetch してから origin/main などを使う。git.ts の getLatestDefaultBase)。画面は、別のリポジトリへ切り出した子のセッションを、
 * リポジトリが未登録でも一覧に出す (web の lib/child-task-repos.ts)。
 */

import type {
  BridgeSessionStatus,
  ManagedSession,
  Worktree,
} from "@ark/shared";
import type { CliSessionState, PeerNameResult } from "./cli-session-status.js";
import { getErrorMessage } from "./errors.js";
import { m } from "./i18n.js";
import type { TranscriptConversationState } from "./transcript-conversation.js";

export interface LaunchState {
  bridgeStatus: BridgeSessionStatus;
  cliState: CliSessionState | null;
  /** CLI の状態ファイルを読める環境か (Linux だけ) */
  cliRecordSupported: boolean;
}

export interface TaskStartDeps {
  /** worktree を作り、作ったことを全クライアントへ知らせる */
  createWorktree(
    repoPath: string,
    branchName: string,
    baseBranch: string | undefined
  ): Promise<Worktree>;
  startSession(
    worktree: Worktree,
    repoPath: string,
    parentWorktreePath: string | undefined
  ): Promise<ManagedSession>;
  /** セッションが無いか画面を取れなければ null */
  readLaunchState(sessionId: string): LaunchState | null;
  sendMessage(sessionId: string, message: string): void;
  /** 最初の文の送信の記録 (セッションの行) */
  firstPrompt: FirstPromptStore;
  /**
   * セッションの transcript に会話が既にあるか (端末から直接打たれた文を見つける)。
   * 判定できなければ "unknown"
   */
  conversationState(sessionId: string): TranscriptConversationState;
  /** 分岐TODOから起こしたとき、始めた先を記録する (失敗しても続ける) */
  recordTodoStarted?(todoId: string, worktreePath: string): void;
  /**
   * その名前で作るとまっさらなブランチになるか (同名のブランチも作成先も無い)。
   * 名前を省いたときに、空いている名前を選ぶのに使う
   */
  isNameAvailable(repoPath: string, name: string): Promise<boolean>;
  /** worktree の表示名を付ける (名前を省いたときだけ。失敗しても続ける) */
  setDisplayName?(worktreePath: string, displayName: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface TaskStartInput {
  repoPath: string;
  /** 空ならプロンプトから作る */
  name?: string;
  prompt: string;
  /** 解決済みのベースブランチ。undefined なら git の HEAD */
  baseBranch?: string;
  parentWorktreePath?: string;
  todoId?: string;
}

/** 最初の文を送らなかった理由 */
export type FirstPromptNotSentReason =
  | "awaiting"
  | "timeout"
  | "unsupported"
  | "gone"
  | "error"
  | "already_started"
  | "interrupted";

const NOT_SENT_REASONS: ReadonlySet<string> = new Set<FirstPromptNotSentReason>(
  [
    "awaiting",
    "timeout",
    "unsupported",
    "gone",
    "error",
    "already_started",
    "interrupted",
  ]
);

/** 行に保存した値を記録に戻す。記録が無いか、知らない値なら null */
export function parseFirstPrompt(
  state: string | null,
  reason: string | null,
  detail: string | null
): FirstPromptRecord | null {
  if (state === "pending" || state === "sent") return { state };
  if (state !== "not_sent" || reason === null || !NOT_SENT_REASONS.has(reason))
    return null;
  return {
    state,
    reason: reason as FirstPromptNotSentReason,
    ...(detail === null ? {} : { detail }),
  };
}

/** セッションの行に持つ、最初の文の送信の記録 (冒頭の「最初の文はArkが届ける」) */
export type FirstPromptRecord =
  | { state: "pending" }
  | { state: "sent" }
  | { state: "not_sent"; reason: FirstPromptNotSentReason; detail?: string };

export type FirstPromptState = FirstPromptRecord["state"];

export interface FirstPromptStore {
  /** 起動したセッションの最初の文を pending にする。行が無ければ throw する */
  begin(sessionId: string): void;
  /**
   * 今の状態が from のときだけ to に変える (比較と更新を 1 つの SQL で行う)。
   * 変えたら true
   */
  transition(
    sessionId: string,
    from: "pending" | "sent",
    to: FirstPromptRecord
  ): boolean;
}

/** startTask の delivery の結果。interrupted は再起動のあとの記録にだけ現れる */
export type PromptDelivery =
  | { sent: true }
  | {
      sent: false;
      reason: Exclude<FirstPromptNotSentReason, "interrupted">;
      detail?: string;
    };

type NotSent = Extract<PromptDelivery, { sent: false }>;

export interface TaskStarted {
  sessionId: string;
  worktreePath: string;
  branch: string;
  /** 起動を待って文を送り終えたら解決する (reject しない) */
  delivery: Promise<PromptDelivery>;
}

export interface WaitOptions {
  timeoutMs: number;
  intervalMs: number;
}

/**
 * 起動を待つ上限。呼び出し元を待たせないので、確認のメニューに人が答える時間と、
 * 重い起動の分を見込んで長めに取る
 */
export const DEFAULT_WAIT: WaitOptions = {
  timeoutMs: 180_000,
  intervalMs: 500,
};

/**
 * task_start が結果を返すまでの上限 (呼ばれてから)。Claude Code がツールの呼び出しを
 * 打ち切る 60 秒 (冒頭の「MCP の task_start は 60 秒で打ち切られる」) より前に返す
 */
export const TASK_START_REPLY_BUDGET_MS = 40_000;

/**
 * task_start が子の名前を待つ上限。最初の文を送れたなら状態ファイルは書かれているので、
 * 待つのは名前がまだ入っていない短い間だけ
 */
export const PEER_NAME_WAIT_MS = 5_000;

/**
 * 子の名前が取れるまで、deadline (時刻) を超えない範囲で読み直す。
 * 取れたか、待っても変わらない理由 (unsupported) なら、その場で返す
 */
export async function waitForPeerName(
  deps: Pick<TaskStartDeps, "sleep" | "now">,
  read: () => PeerNameResult,
  deadline: number,
  intervalMs = 500
): Promise<PeerNameResult> {
  for (;;) {
    const result = read();
    if (result.name !== null || result.missing === "unsupported") return result;
    const remaining = deadline - deps.now();
    if (remaining <= 0) return result;
    await deps.sleep(Math.min(intervalMs, remaining));
  }
}

/** 1 回の観測で、送ってよい状態に見えるか */
export function looksReadyForPrompt(state: LaunchState): boolean {
  return (
    state.cliState === "idle" &&
    (state.bridgeStatus === "READY" || state.bridgeStatus === "IDLE")
  );
}

export interface WaitResult {
  outcome: "ready" | "awaiting" | "timeout" | "unsupported" | "gone";
  /** 最後に見た状態 (一度も見えなければ null) */
  last: LaunchState | null;
}

/**
 * 起動したばかりのセッションに文を送ってよくなるまで待つ。
 * 送ってよい状態を 2 回続けて見たら "ready"。
 */
export async function waitForPromptReady(
  deps: Pick<TaskStartDeps, "readLaunchState" | "sleep" | "now">,
  sessionId: string,
  options: WaitOptions = DEFAULT_WAIT
): Promise<WaitResult> {
  const deadline = deps.now() + options.timeoutMs;
  let readyStreak = 0;
  let last: LaunchState | null = null;
  while (deps.now() < deadline) {
    const state = deps.readLaunchState(sessionId);
    if (state) {
      last = state;
      if (!state.cliRecordSupported) return { outcome: "unsupported", last };
      readyStreak = looksReadyForPrompt(state) ? readyStreak + 1 : 0;
      if (readyStreak >= 2) return { outcome: "ready", last };
    } else if (last) {
      // 一度は見えていたセッションが消えた (止められた)
      return { outcome: "gone", last };
    }
    await deps.sleep(options.intervalMs);
  }
  return {
    outcome: last?.bridgeStatus === "AWAITING" ? "awaiting" : "timeout",
    last,
  };
}

/** 送れなかったときに残す、最後に見た状態 */
function describeLastState(last: LaunchState | null): string {
  if (!last) return "the session was never observed";
  return `last observed: bridgeStatus=${last.bridgeStatus}, cliState=${last.cliState ?? "none"}`;
}

/**
 * 起動を待って最初の文を 1 回だけ送り、結果をセッションの行に残す (reject しない)。
 * 決まりは冒頭の「最初の文はArkが届ける」
 */
export async function deliverFirstPrompt(
  deps: Pick<
    TaskStartDeps,
    | "readLaunchState"
    | "sleep"
    | "now"
    | "sendMessage"
    | "firstPrompt"
    | "conversationState"
  >,
  sessionId: string,
  prompt: string,
  options: WaitOptions = DEFAULT_WAIT
): Promise<PromptDelivery> {
  /** pending のままなら送らなかった理由を残す。先に人が送っていれば already_started を返す */
  const finish = (notSent: NotSent): PromptDelivery => {
    try {
      const recorded = deps.firstPrompt.transition(sessionId, "pending", {
        state: "not_sent",
        reason: notSent.reason,
        ...(notSent.detail === undefined ? {} : { detail: notSent.detail }),
      });
      return recorded ? notSent : { sent: false, reason: "already_started" };
    } catch (error) {
      console.error(
        `[Task] Failed to record the first prompt (${sessionId}): ${getErrorMessage(error)}`
      );
      return notSent;
    }
  };

  try {
    deps.firstPrompt.begin(sessionId);
  } catch (error) {
    // 記録できなければ、送る権利 (pending → sent) を取れない。送らずに理由を返す
    return { sent: false, reason: "error", detail: getErrorMessage(error) };
  }
  try {
    const { outcome, last } = await waitForPromptReady(
      deps,
      sessionId,
      options
    );
    if (outcome !== "ready") {
      return finish({
        sent: false,
        reason: outcome,
        ...(outcome === "timeout" || outcome === "awaiting"
          ? { detail: describeLastState(last) }
          : {}),
      });
    }
    const conversation = deps.conversationState(sessionId);
    if (conversation === "has-conversation") {
      return finish({ sent: false, reason: "already_started" });
    }
    // 会話が無いと確かめられなければ送らない (二重に送るより、送らなかったと見せる)
    if (conversation === "unknown") {
      return finish({
        sent: false,
        reason: "error",
        detail: "could not confirm that no conversation had started",
      });
    }
    // 送る権利を取る。取れなければ、待っている間に人が送った
    if (!deps.firstPrompt.transition(sessionId, "pending", { state: "sent" })) {
      return { sent: false, reason: "already_started" };
    }
  } catch (error) {
    return finish({
      sent: false,
      reason: "error",
      detail: getErrorMessage(error),
    });
  }

  try {
    deps.sendMessage(sessionId, prompt);
    return { sent: true };
  } catch (error) {
    const detail = getErrorMessage(error);
    try {
      deps.firstPrompt.transition(sessionId, "sent", {
        state: "not_sent",
        reason: "error",
        detail,
      });
    } catch (recordError) {
      console.error(
        `[Task] Failed to record the first prompt (${sessionId}): ${getErrorMessage(recordError)}`
      );
    }
    return { sent: false, reason: "error", detail };
  }
}

/**
 * タスク名とプロンプトを確かめる。タスク名はブランチ名になるので、空白はハイフンに寄せ
 * (作成ダイアログの入力と同じ)、git のブランチ名に使える文字だけを許す。名前は空でもよい
 * (startTask がプロンプトから作る)
 */
export function validateTaskInput(input: { name?: unknown; prompt: unknown }): {
  name: string;
  prompt: string;
} {
  const name =
    typeof input.name === "string"
      ? input.name.trim().replace(/\s+/g, "-")
      : "";
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw new Error(m().serverGit.task.promptEmpty);
  if (name && (!/^[a-zA-Z0-9._\-/]+$/.test(name) || name.startsWith("-"))) {
    throw new Error(m().serverGit.task.nameInvalid);
  }
  return { name, prompt };
}

/** 名前に使う語の数と長さの上限 */
const MAX_NAME_WORDS = 5;
const MAX_NAME_LENGTH = 40;
/** 表示名にするプロンプトの先頭の長さ */
const MAX_TITLE_LENGTH = 40;

function firstLine(prompt: string): string {
  return (
    prompt
      .split("\n")
      .map(line => line.trim())
      .find(line => line !== "") ?? ""
  );
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * プロンプトの先頭の行からタスク名 (ブランチ名) を作る。英数字の語を小文字にしてハイフンでつなぎ、
 * 語が無ければ `task-<月日>-<時分>` (サーバーの時計) にする
 */
export function deriveTaskName(prompt: string, now: Date): string {
  const words = firstLine(prompt)
    // 全角の英数字を半角に寄せる
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(word => word !== "");
  let name = "";
  for (const word of words.slice(0, MAX_NAME_WORDS)) {
    const next = name ? `${name}-${word}` : word;
    if (next.length > MAX_NAME_LENGTH) break;
    name = next;
  }
  if (name) return name;
  return `task-${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
}

/** プロンプトの先頭の行を、worktree の表示名の長さに切る */
export function deriveTaskTitle(prompt: string): string {
  const line = firstLine(prompt).replace(/\s+/g, " ");
  const chars = Array.from(line);
  return chars.length > MAX_TITLE_LENGTH
    ? `${chars.slice(0, MAX_TITLE_LENGTH).join("")}…`
    : line;
}

/** リポジトリのパス → そのリポジトリで名前を選んで作っている最中の処理 (終わったら消す) */
const repoLocks = new Map<string, Promise<unknown>>();

/** 同じリポジトリの fn を、前のものが終わってから (失敗しても) 順に実行する */
async function withRepoLock<T>(
  repoPath: string,
  fn: () => Promise<T>
): Promise<T> {
  const previous = repoLocks.get(repoPath) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  repoLocks.set(repoPath, tail);
  try {
    return await run;
  } finally {
    if (repoLocks.get(repoPath) === tail) repoLocks.delete(repoPath);
  }
}

/** 空いている名前の候補を試す回数 (`-2` から `-<この値>` まで) */
const MAX_NAME_SUFFIX = 50;

/** base が使われていれば `-2`、`-3` と末尾を変え、空いている名前を返す */
export async function pickAvailableName(
  deps: Pick<TaskStartDeps, "isNameAvailable">,
  repoPath: string,
  base: string
): Promise<string> {
  if (await deps.isNameAvailable(repoPath, base)) return base;
  for (let n = 2; n <= MAX_NAME_SUFFIX; n++) {
    const candidate = `${base}-${n}`;
    if (await deps.isNameAvailable(repoPath, candidate)) return candidate;
  }
  throw new Error(m().serverGit.task.noAvailableName(base));
}

/**
 * worktree を作ってセッションを起動したところで返す。文の送信は delivery で待てる。
 * worktree の作成かセッションの起動に失敗したら throw する。
 */
export async function startTask(
  deps: TaskStartDeps,
  input: TaskStartInput,
  options: WaitOptions = DEFAULT_WAIT
): Promise<TaskStarted> {
  const validated = validateTaskInput(input);
  const { prompt } = validated;
  const autoNamed = validated.name === "";
  const worktree = autoNamed
    ? // 空きを確かめてから作るまでの間に、同じリポジトリの別の起動が同じ名前を選ばないよう順に通す
      await withRepoLock(input.repoPath, async () =>
        deps.createWorktree(
          input.repoPath,
          await pickAvailableName(
            deps,
            input.repoPath,
            deriveTaskName(prompt, new Date(deps.now()))
          ),
          input.baseBranch
        )
      )
    : await deps.createWorktree(
        input.repoPath,
        validated.name,
        input.baseBranch
      );
  if (autoNamed) {
    try {
      deps.setDisplayName?.(worktree.path, deriveTaskTitle(prompt));
    } catch {
      // 表示名はおまけ。起動は続ける
    }
  }
  if (input.todoId) {
    try {
      deps.recordTodoStarted?.(input.todoId, worktree.path);
    } catch {
      // 始めた先の記録はおまけ。起動は続ける
    }
  }
  const session = await deps.startSession(
    worktree,
    input.repoPath,
    input.parentWorktreePath
  );

  const delivery = deliverFirstPrompt(deps, session.id, prompt, options).then(
    result => {
      if (!result.sent) {
        console.warn(
          `[Task] The first prompt was not sent (session=${session.id}, reason=${result.reason}${result.detail ? `, ${result.detail}` : ""})`
        );
      }
      return result;
    }
  );

  return {
    sessionId: session.id,
    worktreePath: worktree.path,
    branch: worktree.branch,
    delivery,
  };
}

/** delivery の結果を、人と Claude に返す 1 文にする */
export function describeDelivery(delivery: PromptDelivery): string {
  return describeFirstPrompt(
    delivery.sent
      ? { state: "sent" }
      : {
          state: "not_sent",
          reason: delivery.reason,
          ...(delivery.detail === undefined ? {} : { detail: delivery.detail }),
        }
  );
}

/** 最初の文の記録を、人と Claude に返す 1 文にする */
export function describeFirstPrompt(record: FirstPromptRecord): string {
  const t = m().serverGit.task;
  if (record.state === "sent") return t.promptSent;
  if (record.state === "pending") return t.promptPending;
  switch (record.reason) {
    case "awaiting":
      return t.notSentAwaiting;
    case "timeout":
      return t.notSentTimeout;
    case "unsupported":
      return t.notSentUnsupported;
    case "gone":
      return t.notSentGone;
    case "already_started":
      return t.notSentAlreadyStarted;
    case "interrupted":
      return t.notSentInterrupted;
    case "error":
      return t.sendFailed(record.detail ?? "unknown error");
  }
}

/** task_start が親へ返す、最初の文の様子 */
export interface FirstPromptReply {
  firstPrompt: FirstPromptState;
  /** firstPrompt が sent のときだけ true */
  promptSent: boolean;
  message: string;
}

/**
 * delivery を budgetMs だけ待ち、親へ返す形にする。間に合わなければ pending で返し、
 * 送信は Ark の中で続く (冒頭の「MCP の task_start は 60 秒で打ち切られる」)
 */
export async function replyWithin(
  deps: Pick<TaskStartDeps, "sleep">,
  delivery: Promise<PromptDelivery>,
  budgetMs: number
): Promise<FirstPromptReply> {
  const settled = await Promise.race([
    delivery,
    deps.sleep(Math.max(0, budgetMs)).then(() => null),
  ]);
  if (!settled) {
    return {
      firstPrompt: "pending",
      promptSent: false,
      message: describeFirstPrompt({ state: "pending" }),
    };
  }
  return {
    firstPrompt: settled.sent ? "sent" : "not_sent",
    promptSent: settled.sent,
    message: describeDelivery(settled),
  };
}
