/**
 * Session Orchestrator
 *
 * tmuxセッションとttydインスタンスを統合管理。
 * セッションライフサイクルの統一APIを提供する。
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BridgeSessionStatus,
  ManagedSession,
  SessionStatus,
  SpecialKey,
} from "@ark/shared";
import { stripAnsi } from "./ansi.js";
import { auqHookBridge } from "./auq-hook-bridge.js";
import type {
  BoardMcpServer,
  BoardSessionRegistry,
} from "./board-mcp-server.js";
import { analyzeBridgeStatus } from "./bridge-collector.js";
import {
  type CliSessionState,
  cliSessionStatusReader,
  type PeerNameResult,
} from "./cli-session-status.js";
import { db } from "./database.js";
import { getErrorMessage } from "./errors.js";
import { cleanupLegacyContextSettings } from "./legacy-context-settings-cleanup.js";
import { buildScreenTail, dropTrailingPromptBox } from "./screen-tail.js";
import { sessionHookStatusStore } from "./session-hook-status.js";
import {
  chooseResumeTarget,
  isClaudeStillRunning,
  RESUME_CONFIRM_DELAY_MS,
} from "./session-resume.js";
import {
  type HookStopRecord,
  hookStopRecordOf,
} from "./session-unseen-done.js";
import { type TmuxSession, tmuxManager } from "./tmux-manager.js";
import {
  describeTmuxReadFailure,
  TmuxReadFailureReporter,
  type TmuxReadResult,
} from "./tmux-read-result.js";
import {
  readTranscriptConversationState,
  type TranscriptConversationState,
} from "./transcript-conversation.js";
import {
  type LastReplyResult,
  readTranscriptLastReply,
} from "./transcript-last-reply.js";
import { readTranscriptLastUpdatedAt } from "./transcript-last-updated.js";
import { ttydManager } from "./ttyd-manager.js";

/**
 * tmux 読み取りが「値なし」として正常に扱える失敗かどうか。
 * not-set (変数が無い) と unsupported-platform (macOS で /proc が無い) は
 * 想定内の「値なし」であり、ログに残すべき異常ではない。
 */
function isExpectedAbsence(result: TmuxReadResult<unknown>): boolean {
  return (
    !result.ok &&
    (result.failure.kind === "not-set" ||
      result.failure.kind === "unsupported-platform")
  );
}

/**
 * チャットビューへそのまま出す画面末尾の上限。
 * 作業中はスピナー行 (経過秒・トークン数) と直前のツール出力が入り、入力欄と下部の帯 (約 5 行) も含む
 */
const LIVE_TAIL_LINES = 12;
const LIVE_TAIL_MAX_CHARS = 2000;

export type { ManagedSession };

export class SessionOrchestrator extends EventEmitter {
  /**
   * worktreePath → repoPath のキャッシュ
   *
   * deriveRepoPath() は execFileSync(git) で同期子プロセスを起動するため、
   * getAllSessions/toManagedSession のhot pathでN回呼ばれると接続時応答が遅れる。
   * worktreeは削除イベント時のみ変更されるので、生存期間中はキャッシュして良い。
   * stopSession / 孤立セッションクリーンアップ時に invalidate する。
   */
  private repoPathCache = new Map<string, string | undefined>();

  /**
   * sessionId → 既定 (~/.claude) 以外の CLAUDE_CONFIG_DIR で動いているセッションの設定ディレクトリ
   *
   * Ark が起動するセッションは常に CLAUDE_CONFIG_DIR を unset して既定で動く。
   * 値が入るのは、別の設定ディレクトリで起動されたまま tmux に残っているセッションを
   * 復元したときだけ (restoreSessions が env から読む)。transcript (JSONL) と
   * CLI の状態ファイルはその設定ディレクトリの下に書かれるので、読む側がここを引く。
   * キーが無ければ既定。
   */
  private sessionConfigDirs = new Map<string, string>();

  /**
   * getAllPreviews (1 秒間隔 polling) での capture-pane 失敗を、同じ内容なら
   * 1 度だけログに残すための reporter。tmux が死んだ・セッションが消えた
   * 原因を事後に追えるようにしつつ、毎 tick のログ洪水を避ける。
   */
  private readonly previewCaptureFailures = new TmuxReadFailureReporter(
    "[Preview]"
  );

  /**
   * board_open MCP (BoardMcpServer / BoardSessionRegistry) への依存。
   * index.ts が boardMcp.start() 後に setBoardMcp() で一度だけ注入する。
   * 未注入 (null) の間は新規セッションに --mcp-config を付与しない。
   */
  private boardMcp: BoardMcpServer | null = null;
  private boardRegistry: BoardSessionRegistry | null = null;

  /**
   * sessionId → board MCP 用に発行した per-session bearer token と
   * mcp-config ファイルのパス
   *
   * stopSession / restartSession (旧セッション) 時に registry から
   * unregister し、対応する per-session mcp-config ファイルも削除する
   * (token をファイル/registry に残さない)。
   *
   * cfgPath は token と**無関係のランダム id** で命名する: cfgPath は
   * `--mcp-config <path>` として claude 起動コマンドに渡り `ps aux` 等で
   * 露出するため、ファイル名/path に token を含めない (token 秘匿)。
   * token を後で unregister するために cfgPath とセットで保持する。
   */
  private sessionBoardTokens = new Map<
    string,
    { token: string; cfgPath: string }
  >();

  constructor() {
    super();
    this.setupEventForwarding();
    this.restoreExistingSessions();
  }

  /**
   * board_write MCP の依存を注入する (index.ts から一度だけ呼ばれる想定)。
   * 既存セッションの復元 (restoreExistingSessions) はコンストラクタで
   * 走り終えているため、ここで復元済みセッションの board token を
   * registry へ復帰させる (restoreBoardTokens)。
   */
  setBoardMcp(
    boardMcp: BoardMcpServer,
    boardRegistry: BoardSessionRegistry
  ): void {
    this.boardMcp = boardMcp;
    this.boardRegistry = boardRegistry;
    this.restoreBoardTokens();
  }

  /**
   * サーバー再起動後、復元済みセッションの board token を registry へ復帰させる。
   *
   * 稼働中の claude は起動時に `--mcp-config` で渡された token を保持し続ける
   * (プロセスを作り直さない限り変えられない)。registry は in-memory なので
   * 再起動で空になり、復帰させないと既存セッションの board_write が
   * すべて 401 になる (セッションを作り直すまで復旧しない)。
   *
   * token は 0600 の mcp-config ファイルにのみ置き、DB にはそのパスだけを
   * 永続化しているため、ここでファイルから読み戻す。
   */
  private restoreBoardTokens(): void {
    if (!this.boardRegistry) return;
    for (const session of tmuxManager.getAllSessions()) {
      if (!session.worktreePath) continue;
      // 同一プロセス内で既に登録済みのものは触らない
      if (this.sessionBoardTokens.has(session.id)) continue;
      const cfgPath = db.getSessionByWorktreePath(
        session.worktreePath
      )?.boardMcpConfigPath;
      if (!cfgPath) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as {
          mcpServers?: {
            "ark-board"?: { headers?: { Authorization?: string } };
          };
        };
        const auth = parsed.mcpServers?.["ark-board"]?.headers?.Authorization;
        const token = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
        if (!token) continue;
        this.boardRegistry.register(token, session.worktreePath);
        this.sessionBoardTokens.set(session.id, { token, cfgPath });
      } catch {
        // ファイルが消えている/壊れている場合は諦める (次回起動時に再作成される)
      }
    }
  }

  /** per-session mcp-config ファイルを格納するディレクトリ (token は含めない) */
  private boardMcpConfigDir(): string {
    return join(tmpdir(), "ark-board-mcp");
  }

  /**
   * 新規 tmux セッション向けに board MCP 用の per-session token/config を用意し、
   * tmuxManager (共有インスタンス) の --mcp-config 設定を更新する。
   *
   * board MCP 未起動 (port なし) または未注入 (setBoardMcp 未呼び出し) の場合は
   * tmuxManager.setClaudeMcpConfigPath(null) を呼んで前回セッションの設定を
   * 持ち越さないようにし、null を返す。
   *
   * セキュリティ:
   * - ファイル名は token と無関係のランダム id にする。cfgPath は
   *   `--mcp-config <path>` として起動コマンドに渡り `ps aux` で露出するため、
   *   token を path に含めない (token は内容の headers.Authorization のみに置く)。
   * - 格納 dir は 0700 (他ユーザーから列挙不可)、ファイルは 0600 で書く。
   *
   * 呼び出し直後 (await を挟まず) に tmuxManager.createSession() を呼ぶこと。
   * claudeMcpConfigPath は tmuxManager の共有状態のため、間に他の非同期処理を
   * 挟むと並行する別セッションの起動と競合し得る。
   */
  private prepareBoardMcpConfig(): { token: string; cfgPath: string } | null {
    const port = this.boardMcp?.getPort() ?? null;
    if (port === null || !this.boardRegistry) {
      tmuxManager.setClaudeMcpConfigPath(null);
      return null;
    }
    const token = randomBytes(24).toString("hex");
    // ファイル名は token と無関係のランダム id (path から token を漏らさない)
    const fileId = randomBytes(16).toString("hex");
    const dir = this.boardMcpConfigDir();
    const cfgPath = join(dir, `${fileId}.json`);
    // dir は 0700 で作成。既存 dir は mkdirSync では mode が変わらないため、
    // chmod で 0700 を保証する (他ユーザーからの列挙を防ぐ)。
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ベストエフォート (所有権が異なる等で失敗しても続行)
    }
    // bearer token を含むため 0600 で書く
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          "ark-board": {
            type: "http",
            url: `http://127.0.0.1:${port}/mcp`,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      }),
      { mode: 0o600 }
    );
    tmuxManager.setClaudeMcpConfigPath(cfgPath);
    return { token, cfgPath };
  }

  /**
   * prepareBoardMcpConfig() の後にセッション作成が失敗した場合の後始末。
   * registry には未登録 (成功後にのみ register するため) だが、書き込んだ
   * 設定ファイルと tmuxManager の設定は残ってしまうため破棄する。
   */
  private discardBoardMcpConfig(cfgPath: string): void {
    tmuxManager.setClaudeMcpConfigPath(null);
    try {
      fs.unlinkSync(cfgPath);
    } catch {
      // ベストエフォート (既に無い場合等は無視)
    }
  }

  /** セッション作成成功後、board token を registry + sessionBoardTokens に登録する */
  private registerBoardToken(
    sessionId: string,
    worktreePath: string,
    token: string,
    cfgPath: string
  ): void {
    this.boardRegistry?.register(token, worktreePath);
    this.sessionBoardTokens.set(sessionId, { token, cfgPath });
  }

  /** セッション停止時、board token を registry + ファイルから解除する */
  private unregisterBoardToken(sessionId: string): void {
    const entry = this.sessionBoardTokens.get(sessionId);
    if (!entry) return;
    this.boardRegistry?.unregister(entry.token);
    this.sessionBoardTokens.delete(sessionId);
    try {
      fs.unlinkSync(entry.cfgPath);
    } catch {
      // ベストエフォート (既に無い場合等は無視)
    }
  }

  /**
   * 下位マネージャーからのイベントを転送
   */
  private setupEventForwarding(): void {
    tmuxManager.on("session:created", (_tmuxSession: TmuxSession) => {
      // セッション作成時はstartSession内で処理するのでここでは何もしない
    });

    tmuxManager.on("session:stopped", (sessionId: string) => {
      // tmuxが停止した場合はttydも停止するが、session:stoppedは発行しない
      // 明示的にstopSession()が呼ばれた場合のみセッション削除する
      ttydManager.stopInstance(sessionId);
    });

    ttydManager.on("instance:stopped", (_sessionId: string) => {
      // ttydが停止してもtmuxセッションは維持
      // セッション削除もしない（明示的なstopSession呼び出し時のみ削除）
    });
  }

  /**
   * 前回の実行から残っているセッションを復元（ttydも起動）
   */
  private restoreExistingSessions(): void {
    const tmuxSessions = tmuxManager.getAllSessions();

    for (const tmuxSession of tmuxSessions) {
      // worktreeディレクトリが存在しないセッションはクリーンアップ
      if (
        tmuxSession.worktreePath &&
        !fs.existsSync(tmuxSession.worktreePath)
      ) {
        console.log(
          `[Orchestrator] Cleaning up orphaned session (worktree deleted): ${tmuxSession.tmuxSessionName} -> ${tmuxSession.worktreePath}`
        );
        tmuxManager.killSession(tmuxSession.id);
        const dbSession = db.getSessionByWorktreePath(tmuxSession.worktreePath);
        if (dbSession) {
          db.deleteSession(dbSession.id);
        }
        this.repoPathCache.delete(tmuxSession.worktreePath);
        continue;
      }

      // 撤去済み ark/context が注入したままの hook / deny を取り除く (#367 の移行)。
      // 復元はセッション起動を通らないため、ここでも掃除しないと
      // サーバー再起動で戻ってきた worktree だけ旧設定が残り続ける。
      //
      // worktreePath は pane_current_path を取れないと空文字で復元される。
      // 空のまま渡すとサーバーの cwd (= Ark 自身の repo) を掃除してしまうため弾く。
      if (tmuxSession.worktreePath) {
        cleanupLegacyContextSettings(tmuxSession.worktreePath);
      }

      // DBにセッション情報があればstatusを尊重（idle等の永続化された状態を維持）
      // repoPathの不整合はttyd起動完了時のtoManagedSession()が修正するので
      // ここで二度execFileSyncを走らせない
      const dbSession = db.getSessionByWorktreePath(tmuxSession.worktreePath);
      if (dbSession) {
        console.log(
          `[Orchestrator] Restored session: ${tmuxSession.tmuxSessionName} -> ${dbSession.id} (status: ${dbSession.status})`
        );
        // 会話を戻して確かめる前にサーバーが止まった (デプロイなど) なら、ここで確かめ直す。
        // tmux が生きていて claude が前面なら、その試行は成功していた (session-resume.ts)
        // 試行で起動した tmux に限る。前の試行のあとに新しく起動した claude を成功と取り違えない
        const pendingResume = db.getResumeAttempt(tmuxSession.worktreePath);
        if (pendingResume?.tmuxSessionId === tmuxSession.id) {
          this.scheduleResumeConfirmation(
            tmuxSession.id,
            tmuxSession.worktreePath,
            pendingResume.claudeSessionId
          );
        }
      }
      // 既定以外の設定ディレクトリで動いているなら、JsonlTailManager などが
      // その下の JSONL を見つけられるように覚えておく
      const envConfigDir = this.detectEnvConfigDir(tmuxSession);
      if (envConfigDir) {
        this.sessionConfigDirs.set(tmuxSession.id, envConfigDir);
      }

      // ttydも自動起動（起動完了後にクライアントへ通知）
      ttydManager
        .startInstance(tmuxSession.id, tmuxSession.tmuxSessionName)
        .then(() => {
          console.log(
            `[Orchestrator] Started ttyd for restored session: ${tmuxSession.id}`
          );
          // ttyd起動完了をクライアントに通知（ttydPort/ttydUrlを含む最新情報を送信）
          const dbSession = db.getSessionByWorktreePath(
            tmuxSession.worktreePath
          );
          const managed = this.toManagedSession(
            tmuxSession,
            dbSession?.worktreeId || ""
          );
          this.emit("session:updated", managed);
        })
        .catch(err => {
          console.error(
            `[Orchestrator] Failed to start ttyd for ${tmuxSession.id}:`,
            err.message
          );
        });
    }
  }

  /**
   * TmuxSessionをManagedSessionに変換
   * tmuxがrunning状態の場合はDBのstatusを優先し、idle状態をリロード後も維持する
   */
  private toManagedSession(
    tmuxSession: TmuxSession,
    worktreeId: string
  ): ManagedSession {
    const ttydInstance = ttydManager.getInstance(tmuxSession.id);
    // tmuxがrunning状態の場合、DBのstatusを優先（idle等の永続化された状態を反映）
    const dbSession = db.getSessionByWorktreePath(tmuxSession.worktreePath);
    const status =
      tmuxSession.status === "running"
        ? (dbSession?.status as SessionStatus) || "active"
        : this.mapTmuxStatus(tmuxSession.status);

    // worktreePathから導出したrepoPathを正として扱い、
    // DBとの不整合があれば修正する
    const derivedRepoPath = tmuxSession.worktreePath
      ? this.deriveRepoPath(tmuxSession.worktreePath)
      : undefined;
    const repoPath = derivedRepoPath ?? dbSession?.repoPath;
    if (
      derivedRepoPath &&
      dbSession &&
      dbSession.repoPath !== derivedRepoPath
    ) {
      db.updateSessionRepoPath(dbSession.id, derivedRepoPath);
    }

    return {
      id: tmuxSession.id,
      worktreeId,
      worktreePath: tmuxSession.worktreePath,
      repoPath,
      status,
      createdAt: tmuxSession.createdAt,
      tmuxSessionName: tmuxSession.tmuxSessionName,
      ttydPort: ttydInstance?.port || null,
      ttydUrl: ttydInstance ? `/ttyd/${tmuxSession.id}/` : null,
      // リロード後にクライアントが右ペインの図タブを復元するために必要
      // (board_open の度に db.updateSessionLastDiagram で更新される)
      lastDiagramPath: dbSession?.lastDiagramPath ?? null,
      // サイドバーで子を親の下に並べるために必要 (task_start で起こした子だけ値がある)
      parentWorktreePath: dbSession?.parentWorktreePath ?? null,
      parentRepoPath: dbSession?.parentRepoPath ?? null,
      // 手動の休止。一覧のセクション分けに使う (session-rest.ts)
      restedAt: dbSession?.restedAt ?? null,
    };
  }

  /**
   * 復元したセッションの「事実上の CLAUDE_CONFIG_DIR」を env から検出する。
   *
   * 旧コードで別の設定ディレクトリを指定して起動された、または tmux サーバーの
   * env から CLAUDE_CONFIG_DIR を継承したセッションは、claude が既定以外の
   * 設定ディレクトリの下に transcript を書いている。そのまま既定の
   * ~/.claude/projects を見ると、チャットビューに会話が一切表示されない。
   * tmux session env (`show-environment`) → pane プロセス environ (/proc) の
   * 順で実際の値を探す。見つからなければ null (既定)。
   */
  private detectEnvConfigDir(tmuxSession: {
    id: string;
    tmuxSessionName: string;
  }): string | null {
    // tmux の失敗 (サーバー停止・セッション不在) と「変数が無い」を区別する。
    // 失敗なら理由を残したうえで次の情報源へフォールバックする (#393)
    const fromSessionEnv = tmuxManager.getEnv(
      tmuxSession.id,
      "CLAUDE_CONFIG_DIR"
    );
    if (!fromSessionEnv.ok && !isExpectedAbsence(fromSessionEnv)) {
      console.warn(
        `[Orchestrator] ${tmuxSession.tmuxSessionName}: cannot read CLAUDE_CONFIG_DIR from the tmux session env (${describeTmuxReadFailure(fromSessionEnv.failure)}). Falling back to the pane environ`
      );
    }
    const fromPaneEnv = fromSessionEnv.ok
      ? fromSessionEnv
      : tmuxManager.getPaneEnv(tmuxSession.id, "CLAUDE_CONFIG_DIR");
    if (!fromPaneEnv.ok && !isExpectedAbsence(fromPaneEnv)) {
      console.warn(
        `[Orchestrator] ${tmuxSession.tmuxSessionName}: cannot read CLAUDE_CONFIG_DIR from the pane environ (${describeTmuxReadFailure(fromPaneEnv.failure)}). Restoring with the default config dir`
      );
    }
    if (!fromPaneEnv.ok || !fromPaneEnv.value) return null;
    const envConfigDir = fromPaneEnv.value;
    console.log(
      `[Orchestrator] Restored config dir from env: ${tmuxSession.tmuxSessionName} -> ${envConfigDir}`
    );
    return envConfigDir;
  }

  /**
   * worktreePathからメインリポジトリのパスを導出
   *
   * `repoPathCache` でメモ化する。ヒット時はgitプロセスを起動しない。
   * 失敗結果 (undefined) も再試行を避けるためキャッシュする。
   */
  private deriveRepoPath(worktreePath: string): string | undefined {
    if (this.repoPathCache.has(worktreePath)) {
      return this.repoPathCache.get(worktreePath);
    }
    try {
      const gitCommonDir = execFileSync(
        "git",
        [
          "-C",
          worktreePath,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ],
        { encoding: "utf-8" }
      ).trim();
      const repo = gitCommonDir.replace(/\/\.git\/?$/, "") || undefined;
      this.repoPathCache.set(worktreePath, repo);
      return repo;
    } catch {
      this.repoPathCache.set(worktreePath, undefined);
      return undefined;
    }
  }

  /**
   * tmuxのステータスをSessionStatusにマップ
   */
  private mapTmuxStatus(status: TmuxSession["status"]): SessionStatus {
    switch (status) {
      case "running":
        return "active";
      case "starting":
        return "idle";
      case "stopped":
        return "stopped";
      case "error":
        return "error";
      default:
        return "idle";
    }
  }

  /**
   * 新規セッションを開始
   */
  async startSession(
    worktreeId: string,
    worktreePath: string,
    repoPath?: string,
    options: {
      /** 親の worktree (task_start で起こすときだけ)。新しく作るセッションの行に記録する */
      parentWorktreePath?: string;
      /**
       * tmux が消えたセッションの行が残っていれば、同じ会話 (`--resume`) で起こす。
       * 立てるのは人が行を押したとき (session:start) だけ (session-resume.ts)
       */
      resumeIfDormant?: boolean;
    } = {}
  ): Promise<ManagedSession> {
    // worktreePathから導出したrepoPathを優先する。
    // 呼び出し側の `currentRepoPath` はソケット状態に依存するため、
    // 別リポジトリのworktreeに対して誤った値が渡るケースがある。
    const resolvedRepoPath = this.deriveRepoPath(worktreePath) ?? repoPath;
    // 親のリポジトリは起こした時点で記録する (親のセッションを止めたあとは導けないことがある)
    const parentRepoPath = options.parentWorktreePath
      ? (this.deriveRepoPath(options.parentWorktreePath) ?? null)
      : null;

    // 撤去済み ark/context が注入したままの hook / deny を取り除く (#367 の移行)。
    // 既存セッションを再利用する経路でも掃除するため、existingTmux の判定より前に置く。
    cleanupLegacyContextSettings(worktreePath);

    // 既存セッションがあれば再利用
    const existingTmux = tmuxManager.getSessionByWorktree(worktreePath);
    if (existingTmux) {
      // repoPathが解決できた場合はDBを更新（既存セッションにrepoPath情報を補完）
      if (resolvedRepoPath) {
        const dbSession = db.getSessionByWorktreePath(worktreePath);
        if (dbSession && dbSession.repoPath !== resolvedRepoPath) {
          db.updateSessionRepoPath(dbSession.id, resolvedRepoPath);
        }
      }

      // ttydが起動していなければ起動
      let ttydInstance = ttydManager.getInstance(existingTmux.id);
      if (!ttydInstance) {
        ttydInstance = await ttydManager.startInstance(
          existingTmux.id,
          existingTmux.tmuxSessionName
        );
      }

      const managed = this.toManagedSession(existingTmux, worktreeId);
      this.emit("session:restored", managed);
      return managed;
    }

    // tmux が消えたセッションの行が残っていれば、同じ会話で起こす (session-resume.ts)。
    // prepareBoardMcpConfig と createSession の間に await を挟まないよう、先に決める
    const dormantRow = options.resumeIfDormant
      ? db.getSessionByWorktreePath(worktreePath)
      : null;
    const resumeSessionId = options.resumeIfDormant
      ? this.decideResume(worktreePath, dormantRow !== null)
      : undefined;

    // Ark 側の失敗 (claude を起動する前、または起動した tmux を畳んだ) では、試したことにしない。
    // 残すと、同じ会話は二度と戻せなくなる
    const forgetResumeAttempt = () => {
      if (resumeSessionId) {
        db.clearResumeAttemptIfMatches(worktreePath, resumeSessionId);
      }
    };

    // board MCP (ark-board / board_write) 用の per-session token/config を用意する。
    // 未起動/未注入なら tmuxManager の --mcp-config 設定を null にリセットする
    // (tmuxManager は共有インスタンスのため、前回セッションの設定を持ち越さない)。
    let boardPrep: ReturnType<typeof this.prepareBoardMcpConfig>;
    try {
      boardPrep = this.prepareBoardMcpConfig();
    } catch (e) {
      forgetResumeAttempt();
      throw e;
    }

    // 新規tmuxセッションを作成
    let tmuxSession: TmuxSession;
    try {
      tmuxSession = resumeSessionId
        ? await tmuxManager.createSession(worktreePath, { resumeSessionId })
        : await tmuxManager.createSession(worktreePath);
    } catch (e) {
      if (boardPrep) this.discardBoardMcpConfig(boardPrep.cfgPath);
      forgetResumeAttempt();
      throw e;
    }
    if (boardPrep) {
      this.registerBoardToken(
        tmuxSession.id,
        worktreePath,
        boardPrep.token,
        boardPrep.cfgPath
      );
    }

    // ttydインスタンスを起動。失敗したら startSession 全体が失敗する（throw）ため、
    // 直前に作った tmux セッションと board token を両方ロールバックする。
    // tmux を残すと ttyd の無いゾンビセッションになり、board token を残すと
    // DB セッションの無い孤児 token が認可され続ける（どちらも getAllSessions の
    // 孤児掃除では回収されない = worktree は実在するため）。
    let ttydInstance: Awaited<ReturnType<typeof ttydManager.startInstance>>;
    try {
      ttydInstance = await ttydManager.startInstance(
        tmuxSession.id,
        tmuxSession.tmuxSessionName
      );
    } catch (e) {
      this.unregisterBoardToken(tmuxSession.id);
      tmuxManager.killSession(tmuxSession.id);
      forgetResumeAttempt();
      throw e;
    }

    // DBに保存（既存レコードがあればupsertで更新）
    try {
      db.upsertSession({
        id: tmuxSession.id,
        worktreeId,
        worktreePath,
        repoPath: resolvedRepoPath,
        status: "active",
        // サーバー再起動後に token を registry へ復帰させるため、
        // mcp-config のパスを永続化する (token 自体は 0600 のファイル内のみ)
        boardMcpConfigPath: boardPrep?.cfgPath ?? null,
        parentWorktreePath: options.parentWorktreePath ?? null,
        parentRepoPath,
      });
    } catch (error) {
      ttydManager.stopInstance(tmuxSession.id);
      tmuxManager.killSession(tmuxSession.id);
      this.unregisterBoardToken(tmuxSession.id);
      forgetResumeAttempt();
      throw error;
    }

    const managed: ManagedSession = {
      id: tmuxSession.id,
      worktreeId,
      worktreePath,
      repoPath: resolvedRepoPath,
      status: "active",
      createdAt: tmuxSession.createdAt,
      tmuxSessionName: tmuxSession.tmuxSessionName,
      ttydPort: ttydInstance.port,
      ttydUrl: `/ttyd/${tmuxSession.id}/`,
      parentWorktreePath: options.parentWorktreePath ?? null,
      parentRepoPath,
      // 戻した会話では、前に開いていた図のタブも戻す (行の値は upsert で残っている)
      ...(resumeSessionId
        ? { lastDiagramPath: dormantRow?.lastDiagramPath ?? null }
        : {}),
    };

    if (resumeSessionId) {
      db.setResumeAttemptTmuxId(worktreePath, resumeSessionId, tmuxSession.id);
      this.scheduleResumeConfirmation(
        tmuxSession.id,
        worktreePath,
        resumeSessionId
      );
    }

    this.emit("session:created", managed);
    return managed;
  }

  /**
   * tmux の無い worktree を同じ会話で起こすかを決め、起こすなら試したことを先に記録する。
   * @returns `--resume` に渡す claude のセッション ID。新しく起動するなら undefined
   */
  private decideResume(
    worktreePath: string,
    hasDormantRow: boolean
  ): string | undefined {
    const decision = chooseResumeTarget(
      worktreePath,
      hasDormantRow
        ? { resumeAttemptId: db.getResumeAttemptId(worktreePath) }
        : null
    );
    if (decision.kind === "fresh") {
      if (decision.reason !== "not-dormant") {
        console.log(
          `[Orchestrator] Starting a fresh claude for ${worktreePath} (not resuming: ${decision.reason})`
        );
      }
      return undefined;
    }
    // 起動より前に書く。claude がすぐ終了しても、確かめる前にサーバーが止まっても、
    // 同じ会話を二度は試さない
    db.setResumeAttemptId(worktreePath, decision.claudeSessionId);
    console.log(
      `[Orchestrator] Resuming claude session ${decision.claudeSessionId} for ${worktreePath}`
    );
    return decision.claudeSessionId;
  }

  /**
   * 会話を戻してしばらく後に、claude が動き続けているかを見る。
   * 動いていれば試した記録を消し、次に tmux が消えたときにもまた戻せるようにする。
   * シェルに戻っていた (claude が終了した) ら記録を残し、次は新しく起動する
   */
  private scheduleResumeConfirmation(
    sessionId: string,
    worktreePath: string,
    claudeSessionId: string
  ): void {
    const timer = setTimeout(() => {
      try {
        const command = tmuxManager.getPaneCurrentCommand(sessionId);
        if (command.ok && isClaudeStillRunning(command.value)) {
          db.clearResumeAttemptIfMatches(worktreePath, claudeSessionId);
          return;
        }
        const seen = command.ok
          ? `foreground command: ${command.value || "(empty)"}`
          : describeTmuxReadFailure(command.failure);
        console.warn(
          `[Orchestrator] Could not confirm that claude session ${claudeSessionId} resumed in ${worktreePath} (${seen}). It will not be resumed again`
        );
      } catch (error) {
        console.error(
          `[Orchestrator] Failed to confirm resume of ${claudeSessionId}: ${getErrorMessage(error)}`
        );
      }
    }, RESUME_CONFIRM_DELAY_MS);
    timer.unref?.();
  }

  /**
   * 稼働中セッションを kill して、新しい claude で起動し直す。
   * 再起動したセッションは既定の設定ディレクトリで動く。
   *
   * 失敗時の安全性: 旧 tmux/ttyd は新セッションが usable と確認できるまで
   * 停止しない。context を有効にしていた場合だけ、repo 所有権を渡すため旧 context は
   * 新 init より先に teardown する。新側で失敗しても旧 terminal process は残る。
   *
   * 内部処理:
   * 1. 旧 context teardown、新 context init
   * 2. 新tmuxセッションを **別ID** で作成 (旧と並走)
   * 3. 新ttydを起動。失敗時は新tmuxと新 context を teardown して throw
   * 4. DB を transaction で新セッションへ置換
   * 5. 旧 ttyd 停止 / 旧 tmux kill / sessionConfigDirs/repoPathCache クリア
   * 6. session:created → session:restarted → session:stopped を emit
   *
   * @throws sessionId に対応する tmux セッションが見つからない場合
   * @throws 新セッション起動失敗 (旧セッションは無傷)
   */
  /**
   * 同一セッションへの並行 restartSession を直列化する in-flight guard。
   * ガード無しだと複数タブからの同時再起動が両方とも旧セッションを基に
   * 新セッションを作成し、重複 tmux/ttyd と DB 不整合が発生する。
   * 進行中の再起動があればその Promise に相乗りする (冪等)
   */
  private restartsInFlight = new Map<string, Promise<ManagedSession>>();

  async restartSession(sessionId: string): Promise<ManagedSession> {
    const inFlight = this.restartsInFlight.get(sessionId);
    if (inFlight) return inFlight;
    const promise = this.doRestartSession(sessionId).finally(() => {
      this.restartsInFlight.delete(sessionId);
    });
    this.restartsInFlight.set(sessionId, promise);
    return promise;
  }

  private async doRestartSession(sessionId: string): Promise<ManagedSession> {
    const oldTmux = tmuxManager.getSession(sessionId);
    if (!oldTmux) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const worktreePath = oldTmux.worktreePath;
    const dbSession = db.getSessionByWorktreePath(worktreePath);
    const worktreeId = dbSession?.worktreeId || "";
    const repoPath =
      dbSession?.repoPath ||
      (worktreePath ? this.deriveRepoPath(worktreePath) : undefined);

    // context owner を旧セッションから解放してから新セッションを init する。
    // tmux env はサーバー再起動後も残るため、永続化を追加せず session ID を復元できる。
    // 撤去済み ark/context が注入したままの hook / deny を取り除く (#367 の移行)。
    // 永続 tmux セッションを持つ環境では teardown が走らないまま撤去されるため、
    // セッション起動のたびに冪等に掃除する。
    cleanupLegacyContextSettings(worktreePath);

    // 2. board MCP 用の per-session token/config を用意してから、
    //    新tmuxセッションを別IDで作成する (失敗時は旧セッション無傷)。
    //    旧セッションの token はまだ解除しない (新側が usable と確認できてから)。
    const boardPrep = this.prepareBoardMcpConfig();
    let newTmux: TmuxSession;
    try {
      newTmux = await tmuxManager.createSession(worktreePath);
    } catch (e) {
      if (boardPrep) this.discardBoardMcpConfig(boardPrep.cfgPath);
      throw e;
    }

    // 3. 新ttydを起動 (失敗時は新tmuxを後始末してから throw、旧は無傷)
    let newTtyd: Awaited<ReturnType<typeof ttydManager.startInstance>>;
    try {
      newTtyd = await ttydManager.startInstance(
        newTmux.id,
        newTmux.tmuxSessionName
      );
    } catch (e) {
      tmuxManager.killSession(newTmux.id);
      if (boardPrep) this.discardBoardMcpConfig(boardPrep.cfgPath);
      throw e;
    }

    // 4. DB の切替を「旧tmux/ttyd停止より前」に atomic 実施する。
    //    sessions.id は messages.session_id から外部キー参照されており、
    //    messages 行に ON UPDATE CASCADE がないため、UPSERT による id 書き換えは
    //    SQLite に拒否される。よって旧行を delete (messages は ON DELETE CASCADE
    //    で連鎖削除) → 新行を upsert する順序にする。delete と insert を別個に
    //    実行すると、insert 失敗時に DB行+messages を失ったまま旧tmux が残るので、
    //    `replaceSession` (transaction) で atomic 化し、失敗時は ROLLBACK で
    //    旧行を保護する。
    //    restart は新たな claude プロセスを起動する仕様で、Ark側の会話履歴
    //    (messages) も同期して破棄する想定。
    //    ここで失敗した場合は旧tmuxはまだ生きているので新tmuxを後始末して throw。
    try {
      const newSessionInput = {
        id: newTmux.id,
        worktreeId,
        worktreePath,
        repoPath,
        status: "active" as const,
        boardMcpConfigPath: boardPrep?.cfgPath ?? null,
        // 再起動しても親子の表示を保つ
        parentWorktreePath: dbSession?.parentWorktreePath ?? null,
        parentRepoPath: dbSession?.parentRepoPath ?? null,
      };
      if (dbSession) {
        db.replaceSession(dbSession.id, newSessionInput);
      } else {
        db.upsertSession(newSessionInput);
      }
    } catch (e) {
      ttydManager.stopInstance(newTmux.id);
      tmuxManager.killSession(newTmux.id);
      if (boardPrep) this.discardBoardMcpConfig(boardPrep.cfgPath);
      throw e;
    }
    this.sessionConfigDirs.delete(sessionId);
    this.previewCaptureFailures.forget(sessionId);
    this.repoPathCache.delete(worktreePath);
    if (boardPrep) {
      this.registerBoardToken(
        newTmux.id,
        worktreePath,
        boardPrep.token,
        boardPrep.cfgPath
      );
    }
    // 旧セッションの board token を解除する (新セッションのIDに切り替わるため)
    this.unregisterBoardToken(sessionId);

    // 5. ここまで成功 → 旧 tmux/ttyd を停止
    ttydManager.stopInstance(sessionId);
    tmuxManager.killSession(sessionId);

    // 6. クライアント通知。順序が重要:
    //    created(新) → restarted(旧→新の対応) → stopped(旧)。
    //    stopped を先に流すと、受信側で「選択中セッションの消失」による
    //    フォールバック選択が session:restarted の到着より先に走り、
    //    選択追従 (prev === oldSessionId) が失敗するため
    const managed: ManagedSession = {
      id: newTmux.id,
      worktreeId,
      worktreePath,
      repoPath,
      status: "active",
      createdAt: newTmux.createdAt,
      tmuxSessionName: newTmux.tmuxSessionName,
      ttydPort: newTtyd.port,
      ttydUrl: `/ttyd/${newTmux.id}/`,
      parentWorktreePath: dbSession?.parentWorktreePath ?? null,
      parentRepoPath: dbSession?.parentRepoPath ?? null,
    };
    this.emit("session:created", managed);
    this.emit("session:restarted", {
      oldSessionId: sessionId,
      session: managed,
    });
    this.emit("session:stopped", sessionId);
    return managed;
  }

  /**
   * メッセージを送信
   */
  sendMessage(sessionId: string, message: string): void {
    tmuxManager.sendKeys(sessionId, message);

    // ここから先は tmux への投入が完了している。status 更新の失敗で throw すると
    // 呼び出し側（図解コメントの send 等）が「未送信」と誤認して再送し、同じ
    // メッセージが二重に届くため、付随処理の失敗はログに留める。
    try {
      const session = tmuxManager.getSession(sessionId);
      if (session) {
        db.updateSessionStatus(sessionId, "active");
      }
    } catch (error) {
      console.error(
        `[SessionOrchestrator] Failed to update status after sendMessage (${sessionId}): ${getErrorMessage(error)}`
      );
    }
  }

  /**
   * 特殊キーを送信
   */
  sendSpecialKey(sessionId: string, key: SpecialKey): void {
    tmuxManager.sendSpecialKey(sessionId, key);
  }

  /**
   * セッションを削除（tmux/ttyd停止 + DB削除）
   * worktreeの削除はserver/index.tsのハンドラ側で行う
   */
  stopSession(
    sessionId: string
  ): { worktreePath: string; repoPath?: string } | null {
    const tmuxSession = tmuxManager.getSession(sessionId);
    const dbSession = tmuxSession
      ? db.getSessionByWorktreePath(tmuxSession.worktreePath)
      : null;
    const worktreePath = tmuxSession?.worktreePath || "";
    // DBにrepoPathがない場合はgitコマンドで導出を試みる
    const repoPath =
      dbSession?.repoPath ||
      (worktreePath ? this.deriveRepoPath(worktreePath) : undefined);

    ttydManager.stopInstance(sessionId);
    tmuxManager.killSession(sessionId);
    db.deleteSession(sessionId);
    this.sessionConfigDirs.delete(sessionId);
    this.previewCaptureFailures.forget(sessionId);
    this.unregisterBoardToken(sessionId);
    if (worktreePath) {
      this.repoPathCache.delete(worktreePath);
    }
    this.emit("session:stopped", sessionId);

    return worktreePath ? { worktreePath, repoPath } : null;
  }

  /**
   * IDでセッションを取得
   */
  /**
   * セッションの設定ディレクトリ。既定 (~/.claude) なら null。
   * 毎秒の previews で引くので、tmux と DB を読まずメモリだけで答える
   */
  getSessionConfigDir(sessionId: string): string | null {
    return this.sessionConfigDirs.get(sessionId) ?? null;
  }

  /** セッションの worktree のパス。毎秒の previews で引くので、メモリだけで答える */
  getSessionWorktreePath(sessionId: string): string | null {
    return tmuxManager.getSession(sessionId)?.worktreePath ?? null;
  }

  getSession(sessionId: string): ManagedSession | undefined {
    const tmuxSession = tmuxManager.getSession(sessionId);
    if (!tmuxSession) return undefined;

    // DBからworktreeIdを取得
    const dbSession = db.getSessionByWorktreePath(tmuxSession.worktreePath);
    const worktreeId = dbSession?.worktreeId || "";

    return this.toManagedSession(tmuxSession, worktreeId);
  }

  /**
   * worktreeパスでセッションを取得
   */
  getSessionByWorktree(worktreePath: string): ManagedSession | undefined {
    const tmuxSession = tmuxManager.getSessionByWorktree(worktreePath);
    if (!tmuxSession) return undefined;

    const dbSession = db.getSessionByWorktreePath(worktreePath);
    const worktreeId = dbSession?.worktreeId || "";

    return this.toManagedSession(tmuxSession, worktreeId);
  }

  /**
   * 既存セッションを復元（ttydが起動していなければ起動）
   */
  async restoreSession(
    worktreePath: string
  ): Promise<ManagedSession | undefined> {
    const tmuxSession = tmuxManager.getSessionByWorktree(worktreePath);
    if (!tmuxSession) return undefined;

    // ttydが起動していなければ起動
    let ttydInstance = ttydManager.getInstance(tmuxSession.id);
    if (!ttydInstance) {
      ttydInstance = await ttydManager.startInstance(
        tmuxSession.id,
        tmuxSession.tmuxSessionName
      );
    }

    const dbSession = db.getSessionByWorktreePath(worktreePath);
    const worktreeId = dbSession?.worktreeId || "";

    const managed = this.toManagedSession(tmuxSession, worktreeId);
    this.emit("session:restored", managed);
    return managed;
  }

  /**
   * 全セッションを取得
   */
  getAllSessions(): ManagedSession[] {
    const allSessions = tmuxManager.getAllSessions();
    // 孤立セッション（worktree削除済み）をクリーンアップ
    for (const s of allSessions) {
      if (s.worktreePath && !fs.existsSync(s.worktreePath)) {
        console.log(
          `[Orchestrator] Cleaning up orphaned session: ${s.tmuxSessionName} -> ${s.worktreePath}`
        );
        ttydManager.stopInstance(s.id);
        tmuxManager.killSession(s.id);
        // board token を解除する。削除済み worktree を指す token が registry に
        // 残ると、その token での board_write が realpathSync の ENOENT により
        // 「board scene の保存先 worktree が見つかりません」で失敗し続ける。
        this.unregisterBoardToken(s.id);
        const dbSession = db.getSessionByWorktreePath(s.worktreePath);
        if (dbSession) {
          db.deleteSession(dbSession.id);
        }
        this.sessionConfigDirs.delete(s.id);
        this.previewCaptureFailures.forget(s.id);
        this.repoPathCache.delete(s.worktreePath);
        this.emit("session:stopped", s.id);
      }
    }
    return tmuxManager.getAllSessions().map(s => {
      const dbSession = db.getSessionByWorktreePath(s.worktreePath);
      return this.toManagedSession(s, dbSession?.worktreeId || "");
    });
  }

  /**
   * ttydのURLを取得
   */
  getTtydUrl(sessionId: string): string | null {
    const instance = ttydManager.getInstance(sessionId);
    if (!instance) return null;
    return `/ttyd/${sessionId}/`;
  }

  /**
   * ttydのポートを取得
   */
  getTtydPort(sessionId: string): number | null {
    const instance = ttydManager.getInstance(sessionId);
    return instance?.port || null;
  }

  /**
   * 起動したばかりのセッションに、最初の文を送ってよいかを見るための状態 (task-start.ts が使う)。
   *
   * 画面の判定 (bridgeStatus) だけでは足りない。tmux を作って claude の起動コマンドを打った直後は、
   * シェルのプロンプトと打ったコマンドだけが画面にあり、transcript もまだ無いので READY に倒れる。
   * そこで送るとシェルに打ち込まれる。claude 本体が起動したことは CLI の状態ファイル
   * (`<configDir>/sessions/<pid>.json`) が書かれたことで見る。/proc の無い環境ではこれを読めないので
   * cliRecordSupported=false を返し、呼び出し側は自動送信をあきらめる。
   *
   * @returns セッションが無いか画面を取れなければ null
   */
  readLaunchState(sessionId: string): {
    bridgeStatus: BridgeSessionStatus;
    cliState: CliSessionState | null;
    cliRecordSupported: boolean;
  } | null {
    const session = tmuxManager.getSession(sessionId);
    if (!session) return null;
    const captured = tmuxManager.capturePaneVisible(sessionId);
    if (!captured.ok) return null;
    const configDir = this.getSessionConfigDir(sessionId);
    const cliRecord = cliSessionStatusReader.recordFor({
      tmuxSessionName: session.tmuxSessionName,
      worktreePath: session.worktreePath,
      configDir,
    });
    const { status } = analyzeBridgeStatus(
      captured.value,
      session.status === "stopped",
      cliRecord?.state ?? null,
      () =>
        readTranscriptConversationState(
          session.worktreePath,
          configDir,
          cliRecord?.sessionId ?? null
        ),
      {
        entry: sessionHookStatusStore.get(sessionId),
        cliRecord,
        cliSupported: process.platform === "linux",
        now: Date.now(),
      }
    );
    return {
      bridgeStatus: status,
      cliState: cliRecord?.state ?? null,
      cliRecordSupported: process.platform === "linux",
    };
  }

  /**
   * いま動いている claude の transcript に会話が既にあるか。task_start の最初の文を
   * 二重に送らないために見る (task-start.ts)
   */
  readConversationState(sessionId: string): TranscriptConversationState {
    const session = tmuxManager.getSession(sessionId);
    if (!session) return "unknown";
    const configDir = this.getSessionConfigDir(sessionId);
    const cliRecord = cliSessionStatusReader.recordFor({
      tmuxSessionName: session.tmuxSessionName,
      worktreePath: session.worktreePath,
      configDir,
    });
    return readTranscriptConversationState(
      session.worktreePath,
      configDir,
      cliRecord?.sessionId ?? null
    );
  }

  /**
   * 子のセッションの最後の返事 (task_list が返す。定義は transcript-last-reply.ts)。
   * 現行の JSONL の選び方は readConversationState と同じ
   */
  readLastReply(sessionId: string): LastReplyResult {
    const session = tmuxManager.getSession(sessionId);
    if (!session) return { reply: null, reason: "no_transcript" };
    const configDir = this.getSessionConfigDir(sessionId);
    let cliSessionId: string | null = null;
    try {
      cliSessionId =
        cliSessionStatusReader.recordFor({
          tmuxSessionName: session.tmuxSessionName,
          worktreePath: session.worktreePath,
          configDir,
        })?.sessionId ?? null;
    } catch {
      // 状態ファイルを読めなければ pickLatestJsonl に任せる (読めないことで task_list を落とさない)
    }
    return readTranscriptLastReply(
      session.worktreePath,
      configDir,
      cliSessionId
    );
  }

  /**
   * セッションの名前 (Claude Code の SendMessage の宛先)。task_start / task_list が返す。
   * 照合の決まりは cli-session-status.ts の「セッションの名前」。configDir は JSONL と同じ出所
   */
  readPeerName(sessionId: string): PeerNameResult {
    const session = tmuxManager.getSession(sessionId);
    if (!session) return { name: null, missing: "not_found" };
    return cliSessionStatusReader.peerNameFor({
      tmuxSessionName: session.tmuxSessionName,
      worktreePath: session.worktreePath,
      configDir: this.getSessionConfigDir(sessionId),
    });
  }

  /**
   * 全アクティブセッションのプレビューテキストを取得
   */
  getAllPreviews(): Array<{
    sessionId: string;
    activityText: string;
    status: SessionStatus;
    bridgeStatus: BridgeSessionStatus;
    awaitingText?: string;
    liveTail?: string;
    lastUpdatedAt: number | null;
    timestamp: number;
    hookStop: HookStopRecord | null;
  }> {
    const allSessions = tmuxManager.getAllSessions();
    // 停止・再起動で消えたセッションの hook の記録を捨てる
    sessionHookStatusStore.retainOnly(allSessions.map(session => session.id));
    auqHookBridge.retainOnly(allSessions.map(session => session.id));
    const previews: Array<{
      sessionId: string;
      activityText: string;
      status: SessionStatus;
      bridgeStatus: BridgeSessionStatus;
      awaitingText?: string;
      liveTail?: string;
      lastUpdatedAt: number | null;
      timestamp: number;
      hookStop: HookStopRecord | null;
    }> = [];

    for (const session of allSessions) {
      // 可視範囲のみ取得 (scrollback 込みだと /clear 後にも過去ログが残り、
      // BridgeSessionStatus の READY 判定や preview 表示が壊れる)
      const captured = tmuxManager.capturePaneVisible(session.id);
      // 失敗は同内容なら 1 度だけ警告し (回復時も 1 行)、プレビューから除外する
      this.previewCaptureFailures.report(session.id, captured);
      if (!captured.ok) continue;
      const raw = captured.value;
      // Bridge dashboard / サイドバードット / RepoGridView で共通利用する状態判定。
      // activityText/status (legacy SessionStatus) と同じ raw から
      // 派生させて、tmux capture を1回で済ませる。
      //
      // さらに Claude Code CLI が状態ファイルに busy を書いていれば「作業中」に格上げする。
      // 画面には subagent 実行中の行が出ないため、これが無いと IDLE
      // (=「あなたの番」) に落ちる。configDir は lastUpdatedAt と同じ出所を使う
      const cliRecord = cliSessionStatusReader.recordFor({
        tmuxSessionName: session.tmuxSessionName,
        worktreePath: session.worktreePath,
        configDir: this.getSessionConfigDir(session.id),
      });
      // 画面が IDLE でも、現行 transcript に会話が 1 件も無ければ待機に倒す。
      // /clear 直後の画面は空にならない (起動バナー・お知らせ・打った `/clear` が
      // 残る) ので、画面だけでは応答直後と区別できない
      //
      // 状態の正本は Claude Code の hook (session-hook-status.ts)。画面の判定は、
      // hook がまだ来ていないか、状態ファイルが hook の主張を崩したときの予備
      const hookEntry = sessionHookStatusStore.get(session.id);
      const { status: bridgeStatus, hookAdopted } = analyzeBridgeStatus(
        raw,
        session.status === "stopped",
        cliRecord?.state ?? null,
        () =>
          readTranscriptConversationState(
            session.worktreePath,
            this.getSessionConfigDir(session.id),
            cliRecord?.sessionId ?? null
          ),
        {
          entry: hookEntry,
          cliRecord,
          cliSupported: process.platform === "linux",
          now: Date.now(),
        }
      );
      // Esc で閉じた AskUserQuestion には hook が来ない。状態ファイルか画面で終える
      // (auq-hook-bridge.ts)
      auqHookBridge.reconcile(session.id, {
        cliSupported: process.platform === "linux",
        cli: cliRecord,
        status: bridgeStatus,
      });
      // 「終わったが、まだ見ていない」に渡す Stop の記録 (session-unseen-done.ts)。
      // この周回で hook の記録を採ったときだけ渡す
      const hookStop = hookAdopted ? hookStopRecordOf(hookEntry) : null;
      const allLines = stripAnsi(raw)
        .split("\n")
        .map(line => line.trim())
        .filter(line => line !== "");

      // Claude Code UI行を判定する関数
      const isUiLine = (line: string): boolean => {
        // アニメーション記号行（✢ ✻ や起動アニメーションのブロック要素）は常にUI行として除外
        if (/[✢✻▘▝▛▜▐▌█]/.test(line)) return true;
        // Sautéed/Baked等のアイドル表示
        if (line.includes("Sautéed for")) return true;
        // ステータスバー・モード表示
        if (line.includes("⏵")) return true;
        if (line.includes("bypass permissions")) return true;
        if (line.includes("shift+tab to cycle")) return true;
        if (line.includes("auto mode")) return true;
        if (line.includes("plan mode")) return true;
        // 対話UIのヒント行（Enter to selectは選択待ちなので除外しない）
        if (line.includes("Baked for")) return true;
        if (line.includes("Chat about this")) return true;
        // メニュー選択肢（"1. ...", "S. ...", "a. ..." 等の短い行）
        if (/^[A-Za-z0-9]\.\s/.test(line) && line.length < 60) return true;
        // プロンプト記号のみ
        if (/^[>❯$%#]\s*$/.test(line)) return true;
        // ─ や ━ のみの区切り線
        if (/^[─━═▔▁]{3,}$/.test(line)) return true;
        // Claude Code起動ヘッダー
        if (/^Claude Code\s/.test(line)) return true;
        // モデル情報行（Opus/Sonnet/Haiku + context）
        if (/context\)/.test(line) && /Opus|Sonnet|Haiku/.test(line))
          return true;
        // リポジトリパス表示（~/path や /path でスペースなし）
        if (/^[~/][\w.\-/]+$/.test(line)) return true;
        // Claude Codeスラッシュコマンド（/clear等）
        if (/^\/[a-z][\w-]*$/.test(line)) return true;
        // (no content)表示
        if (line.includes("(no content)")) return true;
        // ツリー文字行（└├│で始まる）
        if (/^[└├│]/.test(line)) return true;
        return false;
      };

      // UI行を除外した内容行。有無だけを status の判定に使う
      const contentLines = allLines.filter(line => !isUiLine(line));
      // ✢✻行（アイドル時表示用）
      const activityLine = allLines.findLast(line => /[✢✻]/.test(line)) || "";

      // コンテンツ行が空 → idle（起動中アニメーションやno content）
      // コンテンツ行あり → active
      const status: SessionStatus =
        contentLines.length === 0 ? "idle" : "active";
      // ステータス変化時のみDB更新（不要なI/Oを回避）
      // stopped/errorはライフサイクル駆動のstatusなので上書きしない
      const dbSession = db.getSessionByWorktreePath(session.worktreePath);
      if (
        dbSession &&
        dbSession.status !== "stopped" &&
        dbSession.status !== "error" &&
        dbSession.status !== status
      ) {
        db.updateSessionStatus(session.id, status);
      }

      // AWAITING (ユーザー判断待ち) のときは、確認 UI の生テキストを添える。
      // チャットビューのバナーが「何を聞かれているか」をそのまま表示するため。
      //
      // AUQ ボックス (ヘッダ「☐/☒」行 〜 フッタ「Enter to select/confirm」行) だけを
      // 抽出する。以前は末尾 slice(-18) だったため、選択肢が多い縦長 AUQ では先頭の
      // 質問文/見出しが落ちて ttyd と一致しなかった。
      // ボックスのヘッダ行 (☐/☒) を上端アンカーにすることで、その上にある assistant
      // prose やツール結果 (⎿ = Edit プレビュー/ファイル内容など機密が混じり得る) を
      // 構造上一切含めない (ツール結果の継続行も混入しない)。
      // AUQ_HEADER_RE: AUQ のヘッダ/タブ行 (単問「☐ <header>」/ 複数問タブバー)
      // フッタ正規表現は bridge-collector.ts の AWAITING 検出契約 (先頭空白 0〜2) に
      // 揃える。同じ capture-pane のフッタ行を見ているため、緩い \s* だとインデント
      // された引用/混入行を誤検出し得る。
      const AUQ_FOOTER_RE = /^\s{0,2}Enter to (?:select|confirm)\b/;
      // AUQ ヘッダ/タブ行: 行頭 (任意の先頭空白 + 複数問タブの「←」) の直後に
      // チェックボックス記号。本文・選択肢内に紛れた ☐/☒ を誤検出しないよう
      // 行頭形状に限定する。
      const AUQ_HEADER_RE = /^\s*(?:←\s*)?[☐☒]\s/;
      // ツール結果 (⎿) / assistant 出力ブロック (●) の「先頭行」。継続行は
      // toolBlockEnd でインデントから判定し、ブロックごと除外する。
      const BLOCK_START_RE = /^\s*(?:⎿|●)/;
      const MAX_SCAN_LINES = 60; // ヘッダ探索の上限 (暴走防止)
      const FALLBACK_TAIL_LINES = 20; // フッタ未検出時に出す末尾行数の上限
      let awaitingText: string | undefined;
      if (bridgeStatus === "AWAITING") {
        const rawLines = stripAnsi(raw)
          .split("\n")
          .map(l => l.replace(/\s+$/, ""));
        while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
          rawLines.pop();
        }
        // ⎿/● ブロックを「先頭行 + それより深いインデントの継続行 (空行含む)」と
        // みなし、ブロック直後の行 index を返す。継続行 (⎿ Edited 配下の差分や
        // ファイル内容) がバナーへ漏れるのを防ぐ。選択肢/プロンプト (先頭行と同等
        // 以下のインデント) で打ち切る。
        const toolBlockEnd = (headerIdx: number): number => {
          const headerIndent =
            rawLines[headerIdx].match(/^\s*/)?.[0].length ?? 0;
          let j = headerIdx + 1;
          while (j < rawLines.length) {
            const line = rawLines[j];
            if (line === "") {
              j++;
              continue;
            }
            const indent = line.match(/^\s*/)?.[0].length ?? 0;
            if (indent > headerIndent) {
              j++;
              continue;
            }
            break;
          }
          return j;
        };
        let footerIdx = -1;
        for (let i = rawLines.length - 1; i >= 0; i--) {
          if (AUQ_FOOTER_RE.test(rawLines[i])) {
            footerIdx = i;
            break;
          }
        }
        if (footerIdx >= 0) {
          // フッタから上へヘッダ (☐/☒) を探す。ヘッダ = ボックス先頭なので
          // それ以上は遡らない。ヘッダ前にツール結果ブロックに当たったら、
          // ブロック (継続行含む) を丸ごと除外した直後から開始する。
          let startIdx = footerIdx;
          for (
            let i = footerIdx - 1;
            i >= 0 && footerIdx - i <= MAX_SCAN_LINES;
            i--
          ) {
            if (AUQ_HEADER_RE.test(rawLines[i])) {
              startIdx = i;
              break;
            }
            if (BLOCK_START_RE.test(rawLines[i])) {
              startIdx = toolBlockEnd(i);
              break;
            }
            startIdx = i;
          }
          // 除外の結果フッタしか残らない場合があるため start<=footer を保証
          if (startIdx > footerIdx) startIdx = footerIdx;
          awaitingText = rawLines.slice(startIdx, footerIdx + 1).join("\n");
        } else {
          // フッタ未検出 (permission プロンプト等)。末尾 FALLBACK_TAIL_LINES 行を窓と
          // し、その中で最下位のツール結果ブロックを検出したら、ブロック (継続行含む)
          // を丸ごと除外した直後から下を出す (フッタが無くてもツール出力を漏らさない)。
          let startIdx = Math.max(0, rawLines.length - FALLBACK_TAIL_LINES);
          for (let i = rawLines.length - 1; i >= startIdx; i--) {
            if (BLOCK_START_RE.test(rawLines[i])) {
              startIdx = toolBlockEnd(i);
              break;
            }
          }
          awaitingText = rawLines.slice(startIdx).join("\n");
        }
      }

      // 一覧をセクションの中で最終更新の降順に並べるための値。
      // configDir は JSONL tail (getSessionConfigDir) と同じ出所を使い、
      // チャットビューが映しているのと同じ JSONL の mtime を返す。
      // 読めなければ null (不明) になり、一覧では後ろへ回る
      const lastUpdatedAt = readTranscriptLastUpdatedAt(
        session.worktreePath,
        this.getSessionConfigDir(session.id)
      );

      // 画面を取れたセッションでは状態に関係なく、画面末尾を添える (AUQ の「直前の画面」と同じ整形。解釈はしない)。
      // 末尾の入力欄の枠から下だけは出さない (理由と決まりは screen-tail.ts の「例外」)
      const liveTail =
        buildScreenTail(dropTrailingPromptBox(stripAnsi(raw)), {
          maxLines: LIVE_TAIL_LINES,
          maxChars: LIVE_TAIL_MAX_CHARS,
        }) ?? undefined;

      previews.push({
        sessionId: session.id,
        activityText: activityLine,
        status,
        bridgeStatus,
        awaitingText,
        liveTail,
        lastUpdatedAt,
        timestamp: Date.now(),
        hookStop,
      });
    }

    return previews;
  }

  /**
   * リソースをクリーンアップ
   * 注意: tmuxセッションは永続化のため終了しない
   */
  cleanup(): void {
    ttydManager.cleanup();
    // tmuxManager.cleanup() は呼ばない - セッション永続化のため
  }
}

export const sessionOrchestrator = new SessionOrchestrator();
