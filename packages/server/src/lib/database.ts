/**
 * セッションとメッセージの永続化を担当するSQLiteデータベースクラス
 *
 * @description
 * - better-sqlite3の同期APIを使用
 * - data/sessions.db にデータを保存
 * - 外部キー制約を有効化
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  MESSAGE_SHORTCUT_MAX_LENGTH,
  type Message,
  type MessageShortcut,
  type MessageType,
  type Screen,
  type ScreenInput,
  type ScreenPatch,
  type Session,
  type SessionStatus,
  type Todo,
  type WorktreeDisplayName,
} from "@ark/shared";
import Database from "better-sqlite3";
import { nanoid } from "nanoid";
import { m } from "./i18n.js";
import { getDataDir } from "./paths.js";
import {
  type FirstPromptRecord,
  type FirstPromptState,
  parseFirstPrompt,
} from "./task-start.js";

const LEGACY_DIAGRAM_PREFIX = "docs/diagrams/";

// データディレクトリの解決は `paths.ts` の `getDataDir()` に一元化。
// ARK_DATA_DIR 環境変数 / macOS の Application Support / Linux の cwd ベースを順に判定する。
// 旧: `path.join(process.cwd(), "data")` 直書きだったが、Finder から起動した .app では
// cwd が "/" になり書き込み失敗するため抽象化した。
//
// 注意: モジュール評価時には ARK_DATA_DIR がまだ未設定の場合があるため
// (Electron の `configureAppPaths()` が import 後に走るケース)、
// const で固定せず `getDbPath()` 経由で都度評価する。これは F3 review 指摘事項。
function getDbPath(): string {
  return join(getDataDir(), "sessions.db");
}

export const TODO_TEXT_MAX_LENGTH = 200;
export const TODO_NOTE_MAX_LENGTH = 1000;

/** TODO の本文は 1 行。改行とタブを空白に畳み、上限で切る */
export function normalizeTodoText(text: string): string {
  return text.replace(/\s+/g, " ").slice(0, TODO_TEXT_MAX_LENGTH).trim();
}

export const TODO_BRANCH_MAX_LENGTH = 40;

/**
 * Claude が付けるブランチ名の候補を、git で安全な形に直す。
 * 英数字とハイフンだけを残し ("/" も使わない)、残らなければ null。
 * 大文字はそのまま残す (チケット番号を `ABC-123` のまま名前に使うため)
 */
export function normalizeTodoBranch(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const kebab = input
    .replace(/[^a-zA-Z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
  const cut = kebab.slice(0, TODO_BRANCH_MAX_LENGTH).replace(/-$/, "");
  return cut || null;
}

/** 分岐TODOの行データ */
interface TodoRow {
  id: string;
  worktree_path: string;
  text: string;
  note: string | null;
  created_at: number;
  done_at: number | null;
  started_worktree_path: string | null;
  started_at: number | null;
  branch_name: string | null;
  repo_path: string | null;
}

function rowToTodo(row: TodoRow): Todo {
  return {
    id: row.id,
    worktreePath: row.worktree_path,
    text: row.text,
    note: row.note,
    createdAt: row.created_at,
    doneAt: row.done_at,
    startedWorktreePath: row.started_worktree_path,
    startedAt: row.started_at,
    branchName: row.branch_name,
    repoPath: row.repo_path ?? null,
  };
}

/** データベースに保存されるセッションの行データ */
interface SessionRow {
  id: string;
  worktree_id: string;
  worktree_path: string;
  repo_path: string | null;
  status: string;
  board_mcp_config_path: string | null;
  /** セッションで最後に開いた図（.claude/diagrams/*.diagram.html）の worktree 相対パス */
  last_diagram_path: string | null;
  parent_worktree_path: string | null;
  parent_repo_path: string | null;
  /** 手動で休止にした時刻 (epochミリ秒)。休止にしていなければ null */
  rested_at: number | null;
  /** 人が最後にこのセッションを見た時刻 (epochミリ秒)。session-unseen-done.ts */
  seen_at: number | null;
  /** task_start で起こした子の最初の文の送信 (task-start.ts)。それ以外のセッションは null */
  first_prompt_state: string | null;
  first_prompt_reason: string | null;
  first_prompt_detail: string | null;
  created_at: string;
  updated_at: string;
}

/** 行の first_prompt_* 列を記録に戻す */
function parseFirstPromptRow(
  row: Pick<
    SessionRow,
    "first_prompt_state" | "first_prompt_reason" | "first_prompt_detail"
  >
): FirstPromptRecord | null {
  return parseFirstPrompt(
    row.first_prompt_state,
    row.first_prompt_reason,
    row.first_prompt_detail
  );
}

/** データベースに保存されるメッセージの行データ */
interface MessageRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  type: string;
  timestamp: string;
}

/** screens テーブルの行 */
interface ScreenRow {
  id: string;
  name: string;
  ssh_host: string;
  ssh_port: number;
  ssh_user: string;
  vnc_host: string;
  vnc_port: number;
  vnc_user: string;
  vnc_password: string;
  created_at: number;
  updated_at: number;
}

/** パスワード込みの画面。サーバ内部だけで使い、クライアントへは出さない */
export type ScreenRecord = Screen & { vncPassword: string };

/** セッション作成時の入力データ */
interface CreateSessionInput {
  readonly id: string;
  readonly worktreeId: string;
  readonly worktreePath: string;
  readonly repoPath?: string;
  readonly status: SessionStatus;
  /**
   * board MCP の per-session mcp-config ファイルのパス。
   * 稼働中の claude は起動時に渡された token を保持し続けるため、サーバー
   * 再起動後もこのファイルから token を読み戻して registry へ復帰させる
   * （復帰しないと board_write が 401 で全滅する）。token 自体は 0600 の
   * このファイルにのみ置き、DB にはパスだけを持つ。
   */
  readonly boardMcpConfigPath?: string | null;
  /** 親の worktree のパス (task_start で起こした子だけ) */
  readonly parentWorktreePath?: string | null;
  /** 親の worktree が属するリポジトリ (task_start で起こした子だけ) */
  readonly parentRepoPath?: string | null;
}

/** メッセージ作成時の入力データ */
interface CreateMessageInput {
  readonly id: string;
  readonly sessionId: string;
  readonly role: "user" | "assistant" | "system";
  readonly content: string;
  readonly type?: MessageType;
  readonly timestamp: Date;
}

/**
 * セッションとメッセージを管理するSQLiteデータベースクラス
 *
 * @example
 * ```typescript
 * import { db } from './database.js';
 *
 * // セッション作成
 * db.createSession({
 *   id: 'session-123',
 *   worktreeId: 'wt-456',
 *   worktreePath: '/path/to/worktree',
 *   status: 'idle'
 * });
 *
 * // メッセージ追加
 * db.addMessage({
 *   id: 'msg-789',
 *   sessionId: 'session-123',
 *   role: 'user',
 *   content: 'Hello, Claude!',
 *   timestamp: new Date()
 * });
 * ```
 */
export class SessionDatabase {
  private readonly db: Database.Database;

  /**
   * @param dbPath - DBファイルのパス。省略時はデフォルトの `<dataDir>/sessions.db` を使用
   * デフォルトパスは constructor 呼び出し時点で評価するため、
   * import 後に process.env.ARK_DATA_DIR を override する Electron 用途でも追従する。
   */
  constructor(dbPath?: string) {
    const resolvedPath = dbPath ?? getDbPath();
    this.ensureDataDirectory(resolvedPath);
    this.db = new Database(resolvedPath);
    this.initialize();
  }

  /**
   * DBファイルの親ディレクトリが存在しない場合は作成
   */
  private ensureDataDirectory(dbPath: string): void {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  /**
   * データベースの初期化
   * - 外部キー制約を有効化
   * - テーブルが存在しない場合は作成
   */
  private initialize(): void {
    // 外部キー制約を有効化
    this.db.pragma("foreign_keys = ON");

    // セッションテーブルの作成
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        worktree_id TEXT NOT NULL,
        worktree_path TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);

    // メッセージテーブルの作成
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        type TEXT DEFAULT 'text',
        timestamp TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      )
    `);

    // インデックスの作成（パフォーマンス向上）
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_worktree_path ON sessions(worktree_path);
    `);

    // 設定テーブルの作成（汎用KVストア）
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);

    // マイグレーション: sessionsテーブルにrepo_pathカラムを追加
    // SQLiteのALTER TABLEはIF NOT EXISTSをサポートしないためtry-catchで囲む
    try {
      this.db.exec("ALTER TABLE sessions ADD COLUMN repo_path TEXT");
    } catch (e) {
      // カラムが既に存在する場合のみ無視、それ以外は再スロー
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("duplicate column name")) {
        throw e;
      }
    }

    // マイグレーション: sessionsテーブルにboard_mcp_config_path列を追加
    // (サーバー再起動後に board token を registry へ復帰させるため)
    try {
      this.db.exec(
        "ALTER TABLE sessions ADD COLUMN board_mcp_config_path TEXT"
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("duplicate column name")) {
        throw e;
      }
    }

    // マイグレーション: sessionsテーブルにlast_diagram_path列を追加
    // (board_open で開いた図をリロード後も右ペインに復元するため)
    try {
      this.db.exec("ALTER TABLE sessions ADD COLUMN last_diagram_path TEXT");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("duplicate column name")) {
        throw e;
      }
    }
    // マイグレーション: sessionsテーブルにparent_worktree_path列を追加
    // (task_start で起こした子を、サーバー再起動後も親の下に並べるため)
    try {
      this.db.exec("ALTER TABLE sessions ADD COLUMN parent_worktree_path TEXT");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("duplicate column name")) {
        throw e;
      }
    }
    // マイグレーション: sessionsテーブルにparent_repo_path列を追加
    // (親のセッションを止めたあとも、別のリポジトリへ切り出した子かを見分けるため)
    try {
      this.db.exec("ALTER TABLE sessions ADD COLUMN parent_repo_path TEXT");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("duplicate column name")) {
        throw e;
      }
    }
    // マイグレーション: sessionsテーブルにrested_at列を追加
    // (手動の休止を、PCとモバイルの両方とサーバー再起動のあとにも効かせるため)
    try {
      this.db.exec("ALTER TABLE sessions ADD COLUMN rested_at INTEGER");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("duplicate column name")) {
        throw e;
      }
    }
    // マイグレーション: sessionsテーブルにresume_attempt_id / resume_attempt_tmux_id列を追加
    // (tmux が消えた会話を戻すのを 1 回だけにするため。session-resume.ts)
    for (const column of ["resume_attempt_id", "resume_attempt_tmux_id"]) {
      try {
        this.db.exec(`ALTER TABLE sessions ADD COLUMN ${column} TEXT`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.includes("duplicate column name")) {
          throw e;
        }
      }
    }
    // マイグレーション: sessionsテーブルにseen_at列を追加 (session-unseen-done.ts)。
    // 列を足したときだけ既存の行を「いま見た」にする。入れないと、既に終わっている
    // セッションがデプロイ直後に一斉に「まだ見ていない」になる
    try {
      this.db.exec("ALTER TABLE sessions ADD COLUMN seen_at INTEGER");
      this.db.prepare("UPDATE sessions SET seen_at = ?").run(Date.now());
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("duplicate column name")) {
        throw e;
      }
    }
    // マイグレーション: sessionsテーブルにfirst_prompt_*列を追加
    // (task_start の最初の文を、Ark の再起動をまたいで pending / sent / not_sent で残すため。task-start.ts)
    for (const column of [
      "first_prompt_state",
      "first_prompt_reason",
      "first_prompt_detail",
    ]) {
      try {
        this.db.exec(`ALTER TABLE sessions ADD COLUMN ${column} TEXT`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.includes("duplicate column name")) {
          throw e;
        }
      }
    }
    // 旧 root の保存値は実ファイルの移行を保証できず stale tab を作るため、
    // prefix rewrite せず無効化する。同じ UPDATE の再実行は結果を変えない。
    this.db
      .prepare(
        "UPDATE sessions SET last_diagram_path = NULL WHERE substr(last_diagram_path, 1, ?) = ?"
      )
      .run(LEGACY_DIAGRAM_PREFIX.length, LEGACY_DIAGRAM_PREFIX);

    // 既存のpetsテーブルを破棄（pet機能はサーバー側を廃止済み）
    this.db.exec("DROP TABLE IF EXISTS pets;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS worktree_display_names (
        worktree_path TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    // 注意: canvas_boards（旧 Excalidraw ボードの scene 永続化）テーブルは
    // B-1 でコードから撤去した。既存 DB に残っている canvas_boards テーブルは
    // 意図的に DROP していない（使われなくなるだけで害はなく、稼働中 DB を
    // 誤って壊すリスクの方が大きいため）。新規 DB でも作成しない。
    // 撤去したプロファイル切替の profiles / repo_profile_links /
    // worktree_profile_links テーブルと sessions.profile_id / profile_config_dir 列も
    // 同じ扱いにする。加えて、撤去前のコードへ戻したときに紐付けが残るようにもなる。

    // リモート画面 (SSH 越しの VNC)。vnc_password は平文で持つ
    // (単一ユーザー前提。data/ は gitignore 済み)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS screens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        ssh_host TEXT NOT NULL,
        ssh_port INTEGER NOT NULL,
        ssh_user TEXT NOT NULL,
        vnc_host TEXT NOT NULL,
        vnc_port INTEGER NOT NULL,
        vnc_user TEXT NOT NULL,
        vnc_password TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // メッセージショートカット（全リポジトリ共通の定型送信メッセージ）
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS message_shortcuts (
        id TEXT PRIMARY KEY,
        message TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_message_shortcuts_sort
        ON message_shortcuts (sort_order, created_at);
    `);

    // 分岐TODO。worktree を消しても行は残す (全体一覧で「削除済み」として出す)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY,
        worktree_path TEXT NOT NULL,
        text TEXT NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL,
        done_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_todos_worktree
        ON todos (worktree_path, created_at);
    `);

    // マイグレーション: 会話を始めた先の 2 列。本番には todos が既にあるので、
    // 列の有無を見てから足す (何度起動しても同じ結果)
    const todoColumns = (
      this.db.prepare("PRAGMA table_info(todos)").all() as { name: string }[]
    ).map(c => c.name);
    if (!todoColumns.includes("started_worktree_path")) {
      this.db.exec("ALTER TABLE todos ADD COLUMN started_worktree_path TEXT");
    }
    if (!todoColumns.includes("started_at")) {
      this.db.exec("ALTER TABLE todos ADD COLUMN started_at INTEGER");
    }
    // Claude が付けたブランチ名の候補 (新しいworktreeで話すときの既定値)
    if (!todoColumns.includes("branch_name")) {
      this.db.exec("ALTER TABLE todos ADD COLUMN branch_name TEXT");
    }
    // この TODO を始めるリポジトリ (todo_add の repo。置いた worktree と別のリポジトリで始めるとき)
    if (!todoColumns.includes("repo_path")) {
      this.db.exec("ALTER TABLE todos ADD COLUMN repo_path TEXT");
    }

    // マイグレーション: 旧 label 列を削除する。
    // 1) 列が無ければ何もしない (新規 DB / 既に削除済み)
    // 2) DROP COLUMN は SQLite 3.35+ で対応。古いバージョンでは syntax error
    //    (near "DROP") を返すので、その場合は warn してスキップする。
    //    現行 DDL は label を持たないので、新規挿入は問題ない。
    try {
      const hasLabel = this.db
        .prepare(
          "SELECT 1 FROM pragma_table_info('message_shortcuts') WHERE name = 'label'"
        )
        .get();
      if (hasLabel) {
        try {
          this.db.exec("ALTER TABLE message_shortcuts DROP COLUMN label");
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.warn(
            "[DB] DROP COLUMN label failed (SQLite version too old?):",
            msg
          );
        }
      }
    } catch (e) {
      // pragma_table_info 自体が失敗したら新規 DB の可能性が高い、warn で継続
      const msg = e instanceof Error ? e.message : String(e);
      console.warn("[DB] pragma_table_info check failed:", msg);
    }
  }

  // ============================================================
  // セッションCRUD操作
  // ============================================================

  /**
   * 新しいセッションを作成
   *
   * @param session - セッション作成データ
   * @throws {Error} worktree_pathが重複している場合
   */
  createSession(session: CreateSessionInput): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO sessions (id, worktree_id, worktree_path, repo_path, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      session.id,
      session.worktreeId,
      session.worktreePath,
      session.repoPath ?? null,
      session.status,
      now,
      now
    );
  }

  /**
   * セッションをupsert（存在すれば更新、なければ作成）
   *
   * worktree_pathのUNIQUE制約に基づき、競合時はid, worktree_id, status などを更新する
   *
   * @param session - セッション作成データ
   */
  upsertSession(session: CreateSessionInput): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO sessions (id, worktree_id, worktree_path, repo_path, status, board_mcp_config_path, parent_worktree_path, parent_repo_path, seen_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(worktree_path) DO UPDATE SET
        id = excluded.id,
        worktree_id = excluded.worktree_id,
        repo_path = COALESCE(excluded.repo_path, repo_path),
        status = excluded.status,
        board_mcp_config_path = excluded.board_mcp_config_path,
        -- A start without a parent (session:start etc.) must not erase the parent link of an existing row
        parent_worktree_path = COALESCE(excluded.parent_worktree_path, parent_worktree_path),
        parent_repo_path = COALESCE(excluded.parent_repo_path, parent_repo_path),
        -- Starting or restarting a session is an act of attention, so it clears a manual rest
        rested_at = NULL,
        -- Starting a session over an old transcript must not mark it as finished-but-unseen
        seen_at = excluded.seen_at,
        -- resume_attempt_id / resume_attempt_tmux_id are left as is: a resume attempt must outlive the upsert that follows the launch (session-resume.ts)
        updated_at = excluded.updated_at
    `);
    stmt.run(
      session.id,
      session.worktreeId,
      session.worktreePath,
      session.repoPath ?? null,
      session.status,
      session.boardMcpConfigPath ?? null,
      session.parentWorktreePath ?? null,
      session.parentRepoPath ?? null,
      Date.now(),
      now,
      now
    );
  }

  /**
   * IDでセッションを取得
   *
   * @param id - セッションID
   * @returns セッションオブジェクト、存在しない場合はnull
   */
  getSession(id: string): Session | null {
    const stmt = this.db.prepare("SELECT * FROM sessions WHERE id = ?");
    const row = stmt.get(id) as SessionRow | undefined;
    return row ? this.rowToSession(row) : null;
  }

  /**
   * worktreeパスでセッションを取得
   *
   * @param worktreePath - worktreeのファイルパス
   * @returns セッションオブジェクト、存在しない場合はnull
   */
  getSessionByWorktreePath(worktreePath: string): Session | null {
    const stmt = this.db.prepare(
      "SELECT * FROM sessions WHERE worktree_path = ?"
    );
    const row = stmt.get(worktreePath) as SessionRow | undefined;
    return row ? this.rowToSession(row) : null;
  }

  /**
   * セッションのステータスを更新
   *
   * @param id - セッションID
   * @param status - 新しいステータス
   */
  updateSessionStatus(id: string, status: SessionStatus): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?"
    );
    stmt.run(status, now, id);
  }

  /**
   * セッションのリポジトリパスを更新
   *
   * @param id - セッションID
   * @param repoPath - リポジトリのルートパス
   */
  updateSessionRepoPath(id: string, repoPath: string): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET repo_path = ?, updated_at = ? WHERE id = ?"
    );
    stmt.run(repoPath, now, id);
  }

  /**
   * セッションで最後に開いた図（worktree相対パス）を更新
   *
   * board_open で図を開くたびに呼び出し、リロード後の右ペイン復元に使う。
   * relPath に null を渡すと「最後に開いた図なし」の状態に戻せる。
   *
   * @param sessionId - セッションID
   * @param relPath - 図ファイルの worktree 相対パス、または null
   */
  updateSessionLastDiagram(sessionId: string, relPath: string | null): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET last_diagram_path = ?, updated_at = ? WHERE id = ?"
    );
    stmt.run(relPath, now, sessionId);
  }

  /**
   * 手動の休止の時刻を付ける (restedAt) か外す (null)。
   *
   * @returns 行があって更新したらtrue
   */
  updateSessionRestedAt(sessionId: string, restedAt: number | null): boolean {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET rested_at = ?, updated_at = ? WHERE id = ?"
    );
    return stmt.run(restedAt, now, sessionId).changes > 0;
  }

  /**
   * 休止の時刻が restedAt のままの場合だけ外す。読んでから消すまでの間に
   * 休止にし直された値を消さないよう、比較と更新を単一 SQL にする。
   */
  clearSessionRestedAtIfMatches(sessionId: string, restedAt: number): boolean {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET rested_at = NULL, updated_at = ? WHERE id = ? AND rested_at = ?"
    );
    return stmt.run(now, sessionId, restedAt).changes > 0;
  }

  /**
   * tmux が消えた会話を戻そうとして、まだ成否を確かめていない claude のセッション ID。
   * 1 回だけ試すための記録 (session-resume.ts)。worktree の行が無いか、記録が無ければ null
   */
  getResumeAttemptId(worktreePath: string): string | null {
    return this.getResumeAttempt(worktreePath)?.claudeSessionId ?? null;
  }

  /**
   * まだ成否を確かめていない再開の試行と、その試行で起動した tmux の ID
   * (起動前に失敗した・記録する前に止まったなら null)
   */
  getResumeAttempt(
    worktreePath: string
  ): { claudeSessionId: string; tmuxSessionId: string | null } | null {
    const row = this.db
      .prepare(
        "SELECT resume_attempt_id, resume_attempt_tmux_id FROM sessions WHERE worktree_path = ?"
      )
      .get(worktreePath) as
      | {
          resume_attempt_id: string | null;
          resume_attempt_tmux_id: string | null;
        }
      | undefined;
    if (!row?.resume_attempt_id) return null;
    return {
      claudeSessionId: row.resume_attempt_id,
      tmuxSessionId: row.resume_attempt_tmux_id,
    };
  }

  /** 会話を戻す前に、試す claude のセッション ID を記録する。行があって更新したら true */
  setResumeAttemptId(worktreePath: string, claudeSessionId: string): boolean {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET resume_attempt_id = ?, resume_attempt_tmux_id = NULL, updated_at = ? WHERE worktree_path = ?"
    );
    return stmt.run(claudeSessionId, now, worktreePath).changes > 0;
  }

  /**
   * 試行で起動した tmux の ID を記録する。サーバーを起動し直したときに確かめ直すのは、
   * この tmux だけにする (同じ worktree で後から新しく起動した claude を、再開の成功と取り違えない)
   */
  setResumeAttemptTmuxId(
    worktreePath: string,
    claudeSessionId: string,
    tmuxSessionId: string
  ): boolean {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET resume_attempt_tmux_id = ?, updated_at = ? WHERE worktree_path = ? AND resume_attempt_id = ?"
    );
    return (
      stmt.run(tmuxSessionId, now, worktreePath, claudeSessionId).changes > 0
    );
  }

  /**
   * 戻せたと確かめたら記録を消す。確かめるまでの間に別の ID を試し直していたら、
   * その記録は消さない (比較と更新を単一 SQL にする)
   */
  clearResumeAttemptIfMatches(
    worktreePath: string,
    claudeSessionId: string
  ): boolean {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET resume_attempt_id = NULL, resume_attempt_tmux_id = NULL, updated_at = ? WHERE worktree_path = ? AND resume_attempt_id = ?"
    );
    return stmt.run(now, worktreePath, claudeSessionId).changes > 0;
  }

  /**
   * 人がセッションを見た時刻を記録する (session-unseen-done.ts)。
   *
   * @returns 行があって更新したらtrue
   */
  updateSessionSeenAt(sessionId: string, seenAt: number): boolean {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET seen_at = ?, updated_at = ? WHERE id = ?"
    );
    return stmt.run(seenAt, now, sessionId).changes > 0;
  }

  /** セッションのid → 人が最後に見た時刻。記録の無い行は含めない */
  getSessionSeenAts(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT id, seen_at FROM sessions WHERE seen_at IS NOT NULL")
      .all() as Array<{ id: string; seen_at: number }>;
    return new Map(rows.map(row => [row.id, row.seen_at]));
  }

  /**
   * 最初の文を pending にする (task-start.ts の FirstPromptStore.begin)。
   * 行が無ければ throw する (pending にできないと、送る権利を取れず黙って送らなくなる)
   */
  beginFirstPrompt(sessionId: string): void {
    const now = new Date().toISOString();
    const changes = this.db
      .prepare(
        "UPDATE sessions SET first_prompt_state = 'pending', first_prompt_reason = NULL, first_prompt_detail = NULL, updated_at = ? WHERE id = ?"
      )
      .run(now, sessionId).changes;
    if (changes === 0) {
      throw new Error(
        `No session row to record the first prompt: ${sessionId}`
      );
    }
  }

  /**
   * 最初の文の状態が from のときだけ to に変える。比較と更新を単一 SQL にして、
   * 送る権利を 1 回だけにする (task-start.ts の FirstPromptStore.transition)
   *
   * @returns 変えたら true
   */
  transitionFirstPrompt(
    sessionId: string,
    from: FirstPromptState,
    to: FirstPromptRecord
  ): boolean {
    const now = new Date().toISOString();
    const reason = to.state === "not_sent" ? to.reason : null;
    const detail = to.state === "not_sent" ? (to.detail ?? null) : null;
    return (
      this.db
        .prepare(
          "UPDATE sessions SET first_prompt_state = ?, first_prompt_reason = ?, first_prompt_detail = ?, updated_at = ? WHERE id = ? AND first_prompt_state = ?"
        )
        .run(to.state, reason, detail, now, sessionId, from).changes > 0
    );
  }

  /** 最初の文の記録。task_start で起こしていないセッションや、読めない値なら null */
  getFirstPrompt(sessionId: string): FirstPromptRecord | null {
    const row = this.db
      .prepare(
        "SELECT first_prompt_state, first_prompt_reason, first_prompt_detail FROM sessions WHERE id = ?"
      )
      .get(sessionId) as
      | Pick<
          SessionRow,
          "first_prompt_state" | "first_prompt_reason" | "first_prompt_detail"
        >
      | undefined;
    return row ? parseFirstPromptRow(row) : null;
  }

  /**
   * 送る前に Ark が止まった最初の文を interrupted にする (起動時に呼ぶ)。
   * 待ちはメモリにしか無いので、残った pending はもう誰も送らない
   *
   * @returns 変えた行の数
   */
  interruptPendingFirstPrompts(): number {
    const now = new Date().toISOString();
    return this.db
      .prepare(
        "UPDATE sessions SET first_prompt_state = 'not_sent', first_prompt_reason = 'interrupted', first_prompt_detail = NULL, updated_at = ? WHERE first_prompt_state = 'pending'"
      )
      .run(now).changes;
  }

  /** 手動で休止にしているセッションの id → 休止にした時刻 */
  getRestedSessions(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT id, rested_at FROM sessions WHERE rested_at IS NOT NULL")
      .all() as Array<{ id: string; rested_at: number }>;
    return new Map(rows.map(row => [row.id, row.rested_at]));
  }

  /**
   * 指定 path が現在値と一致する場合だけ last_diagram_path を消去する。
   * board_open との競合で保存された別 path を消さないよう比較と更新を単一 SQL にする。
   */
  clearSessionLastDiagramIfMatches(
    sessionId: string,
    relPath: string
  ): boolean {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE sessions SET last_diagram_path = NULL, updated_at = ? WHERE id = ? AND last_diagram_path = ?"
    );
    return stmt.run(now, sessionId, relPath).changes > 0;
  }

  /**
   * セッションを削除（関連するメッセージも自動削除）
   *
   * @param id - セッションID
   */
  deleteSession(id: string): void {
    const stmt = this.db.prepare("DELETE FROM sessions WHERE id = ?");
    stmt.run(id);
  }

  /**
   * 旧セッションIDを削除し、新しいIDで upsert する操作を atomic に実行。
   *
   * restartSession 用。messages.session_id は ON DELETE CASCADE のみで
   * ON UPDATE CASCADE が無いため、id を直接書き換える upsert は外部キー
   * 違反になる。delete → insert の順で行うが、片方だけ成功すると整合性が
   * 壊れるためトランザクションで括る。失敗時は自動ROLLBACKされ、呼び出し
   * 側は旧行が無傷で残ったまま例外を受け取れる。
   *
   * 再開の試行の記録 (resume_attempt_id) は引き継ぐ。再起動した claude がプロンプトを
   * 受ける前に tmux が消えると、現行の JSONL は試した会話のままなので、消すと再び試してしまう。
   * tmux の ID は引き継がない (再起動した claude は試行で起動したものではない)
   */
  replaceSession(oldId: string, newSession: CreateSessionInput): void {
    const txn = this.db.transaction((oid: string, ns: CreateSessionInput) => {
      const attempt = this.getResumeAttempt(ns.worktreePath);
      this.deleteSession(oid);
      this.upsertSession(ns);
      if (attempt) {
        this.setResumeAttemptId(ns.worktreePath, attempt.claudeSessionId);
      }
    });
    txn(oldId, newSession);
  }

  /**
   * 全てのセッションを取得
   *
   * @returns セッションの配列
   */
  getAllSessions(): Session[] {
    const stmt = this.db.prepare(
      "SELECT * FROM sessions ORDER BY created_at DESC"
    );
    const rows = stmt.all() as SessionRow[];
    return rows.map(row => this.rowToSession(row));
  }

  // ============================================================
  // メッセージCRUD操作
  // ============================================================

  /**
   * 新しいメッセージを追加
   *
   * @param message - メッセージ作成データ
   * @throws {Error} session_idが存在しない場合（外部キー制約違反）
   */
  addMessage(message: CreateMessageInput): void {
    const stmt = this.db.prepare(`
      INSERT INTO messages (id, session_id, role, content, type, timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      message.id,
      message.sessionId,
      message.role,
      message.content,
      message.type ?? "text",
      message.timestamp.toISOString()
    );
  }

  /**
   * セッションに紐づくメッセージを取得
   *
   * @param sessionId - セッションID
   * @returns メッセージの配列（タイムスタンプ昇順）
   */
  getMessagesBySession(sessionId: string): Message[] {
    const stmt = this.db.prepare(
      "SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp ASC"
    );
    const rows = stmt.all(sessionId) as MessageRow[];
    return rows.map(row => this.rowToMessage(row));
  }

  /**
   * セッションのメッセージを全て削除
   *
   * @param sessionId - セッションID
   */
  clearMessages(sessionId: string): void {
    const stmt = this.db.prepare("DELETE FROM messages WHERE session_id = ?");
    stmt.run(sessionId);
  }

  // ============================================================
  // ユーティリティメソッド
  // ============================================================

  /**
   * データベース行をSessionオブジェクトに変換
   */
  private rowToSession(row: SessionRow): Session {
    return {
      id: row.id,
      worktreeId: row.worktree_id,
      worktreePath: row.worktree_path,
      repoPath: row.repo_path ?? undefined,
      status: row.status as SessionStatus,
      createdAt: new Date(row.created_at),
      boardMcpConfigPath: row.board_mcp_config_path,
      lastDiagramPath: row.last_diagram_path,
      parentWorktreePath: row.parent_worktree_path ?? null,
      parentRepoPath: row.parent_repo_path ?? null,
      restedAt: row.rested_at ?? null,
    };
  }

  /**
   * データベース行をMessageオブジェクトに変換
   */
  private rowToMessage(row: MessageRow): Message {
    return {
      id: row.id,
      sessionId: row.session_id,
      role: row.role as "user" | "assistant" | "system",
      content: row.content,
      type: row.type as MessageType,
      timestamp: new Date(row.timestamp),
    };
  }

  // ============================================================
  // リモート画面 CRUD
  // ============================================================

  private rowToScreenRecord(row: ScreenRow): ScreenRecord {
    return {
      id: row.id,
      name: row.name,
      sshHost: row.ssh_host,
      sshPort: row.ssh_port,
      sshUser: row.ssh_user,
      vncHost: row.vnc_host,
      vncPort: row.vnc_port,
      vncUser: row.vnc_user,
      vncPassword: row.vnc_password,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private static stripScreenPassword(record: ScreenRecord): Screen {
    const { vncPassword: _password, ...screen } = record;
    return screen;
  }

  /** 登録済み画面を全件取得 (作成順)。パスワードは含めない */
  listScreens(): Screen[] {
    const rows = this.db
      .prepare("SELECT * FROM screens ORDER BY created_at ASC")
      .all() as ScreenRow[];
    return rows.map(row =>
      SessionDatabase.stripScreenPassword(this.rowToScreenRecord(row))
    );
  }

  /** パスワード込みの行。ブリッジと credentials 配布だけが使う */
  getScreenRecord(id: string): ScreenRecord | null {
    const row = this.db.prepare("SELECT * FROM screens WHERE id = ?").get(id) as
      | ScreenRow
      | undefined;
    return row ? this.rowToScreenRecord(row) : null;
  }

  getScreen(id: string): Screen | null {
    const record = this.getScreenRecord(id);
    return record ? SessionDatabase.stripScreenPassword(record) : null;
  }

  /** @throws name が既存と重複している場合 (UNIQUE 制約違反) */
  createScreen(input: ScreenInput): Screen {
    const id = nanoid();
    const now = Date.now();
    this.db
      .prepare(`
      INSERT INTO screens (id, name, ssh_host, ssh_port, ssh_user, vnc_host, vnc_port, vnc_user, vnc_password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        id,
        input.name,
        input.sshHost,
        input.sshPort,
        input.sshUser,
        input.vncHost,
        input.vncPort,
        input.vncUser,
        input.vncPassword,
        now,
        now
      );
    const created = this.getScreen(id);
    if (!created) {
      throw new Error(`Failed to create screen: ${id}`);
    }
    return created;
  }

  /** undefined のフィールドはスキップ。vncPassword も指定時だけ更新 */
  updateScreen(id: string, patch: ScreenPatch): Screen {
    const columns: Array<[keyof ScreenPatch, string]> = [
      ["name", "name"],
      ["sshHost", "ssh_host"],
      ["sshPort", "ssh_port"],
      ["sshUser", "ssh_user"],
      ["vncHost", "vnc_host"],
      ["vncPort", "vnc_port"],
      ["vncUser", "vnc_user"],
      ["vncPassword", "vnc_password"],
    ];
    const setClauses: string[] = [];
    const params: Array<string | number> = [];
    for (const [key, column] of columns) {
      const value = patch[key];
      if (value !== undefined) {
        setClauses.push(`${column} = ?`);
        params.push(value);
      }
    }
    setClauses.push("updated_at = ?");
    params.push(Date.now(), id);
    const result = this.db
      .prepare(`UPDATE screens SET ${setClauses.join(", ")} WHERE id = ?`)
      .run(...params);
    if (result.changes === 0) {
      throw new Error(`Screen not found: ${id}`);
    }
    const updated = this.getScreen(id);
    if (!updated) {
      throw new Error(`Screen not found after update: ${id}`);
    }
    return updated;
  }

  deleteScreen(id: string): void {
    this.db.prepare("DELETE FROM screens WHERE id = ?").run(id);
  }

  // ============================================================
  // Worktree カスタム表示名CRUD操作
  // 未設定時は UI 側で branch 名にフォールバックする
  // ============================================================

  /**
   * すべてのworktree表示名を取得（クライアントの初期同期用）
   */
  listWorktreeDisplayNames(): WorktreeDisplayName[] {
    const stmt = this.db.prepare(
      "SELECT * FROM worktree_display_names ORDER BY updated_at DESC"
    );
    const rows = stmt.all() as Array<{
      worktree_path: string;
      display_name: string;
      updated_at: number;
    }>;
    return rows.map(row => ({
      worktreePath: row.worktree_path,
      displayName: row.display_name,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * worktreeパスから表示名を取得
   */
  getWorktreeDisplayName(worktreePath: string): WorktreeDisplayName | null {
    const stmt = this.db.prepare(
      "SELECT * FROM worktree_display_names WHERE worktree_path = ?"
    );
    const row = stmt.get(worktreePath) as
      | {
          worktree_path: string;
          display_name: string;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      worktreePath: row.worktree_path,
      displayName: row.display_name,
      updatedAt: row.updated_at,
    };
  }

  /**
   * worktreeにカスタム表示名を設定（UPSERT）
   */
  setWorktreeDisplayName(worktreePath: string, displayName: string): void {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO worktree_display_names (worktree_path, display_name, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(worktree_path) DO UPDATE SET
        display_name = excluded.display_name,
        updated_at = excluded.updated_at
    `);
    stmt.run(worktreePath, displayName, now);
  }

  /**
   * worktreeの表示名を解除（branch名にフォールバック）
   */
  removeWorktreeDisplayName(worktreePath: string): void {
    const stmt = this.db.prepare(
      "DELETE FROM worktree_display_names WHERE worktree_path = ?"
    );
    stmt.run(worktreePath);
  }

  // ============================================================
  // 設定CRUD操作
  // ============================================================

  /**
   * 全ての設定を取得
   */
  getAllSettings(): Record<string, unknown> {
    const stmt = this.db.prepare("SELECT key, value FROM settings");
    const rows = stmt.all() as Array<{ key: string; value: string }>;
    const result: Record<string, unknown> = {};
    for (const row of rows) {
      try {
        result[row.key] = JSON.parse(row.value);
      } catch {
        result[row.key] = row.value;
      }
    }
    return result;
  }

  /**
   * 特定キーの設定を取得
   */
  getSetting(key: string): unknown | undefined {
    const stmt = this.db.prepare("SELECT value FROM settings WHERE key = ?");
    const row = stmt.get(key) as { value: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  }

  /**
   * 設定を保存（UPSERT）
   */
  setSetting(key: string, value: unknown): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    stmt.run(key, JSON.stringify(value), now);
  }

  /**
   * 複数の設定を一括保存（トランザクション）
   */
  setSettings(entries: Record<string, unknown>): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    const transaction = this.db.transaction(() => {
      for (const [key, value] of Object.entries(entries)) {
        stmt.run(key, JSON.stringify(value), now);
      }
    });
    transaction();
  }

  /**
   * 設定を削除
   */
  deleteSetting(key: string): void {
    const stmt = this.db.prepare("DELETE FROM settings WHERE key = ?");
    stmt.run(key);
  }

  // ============================================================
  // メッセージショートカットCRUD操作
  // ============================================================

  private rowToMessageShortcut(row: {
    id: string;
    message: string;
    sort_order: number;
    created_at: number;
    updated_at: number;
  }): MessageShortcut {
    return {
      id: row.id,
      message: row.message,
      sortOrder: row.sort_order,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** ショートカットを並び順 → 作成順で全件取得 */
  listMessageShortcuts(): MessageShortcut[] {
    const stmt = this.db.prepare(
      "SELECT * FROM message_shortcuts ORDER BY sort_order ASC, created_at ASC"
    );
    const rows = stmt.all() as Array<{
      id: string;
      message: string;
      sort_order: number;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map(row => this.rowToMessageShortcut(row));
  }

  getMessageShortcut(id: string): MessageShortcut | null {
    const stmt = this.db.prepare(
      "SELECT * FROM message_shortcuts WHERE id = ?"
    );
    const row = stmt.get(id) as
      | {
          id: string;
          message: string;
          sort_order: number;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    return row ? this.rowToMessageShortcut(row) : null;
  }

  /**
   * message を trim 後に検証する。
   * 上位レイヤー (server handler) も trim しているが、SessionDatabase は public API
   * なので別経路から呼ばれた際にも invariant を保つよう DB 層でも正規化する。
   */
  private normalizeShortcutMessage(value: unknown): string {
    if (typeof value !== "string") {
      throw new Error(m().serverFiles.shortcut.messageNotString);
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      throw new Error(m().serverFiles.shortcut.messageEmpty);
    }
    if (trimmed.length > MESSAGE_SHORTCUT_MAX_LENGTH) {
      throw new Error(
        m().serverFiles.shortcut.messageTooLong(MESSAGE_SHORTCUT_MAX_LENGTH)
      );
    }
    return trimmed;
  }

  /** 新規作成（sortOrderは既存の最大+1で末尾追加） */
  createMessageShortcut(input: { message: string }): MessageShortcut {
    const message = this.normalizeShortcutMessage(input.message);
    const id = nanoid();
    const now = Date.now();
    const maxStmt = this.db.prepare(
      "SELECT COALESCE(MAX(sort_order), 0) AS m FROM message_shortcuts"
    );
    const { m } = maxStmt.get() as { m: number };
    const stmt = this.db.prepare(`
      INSERT INTO message_shortcuts (id, message, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    stmt.run(id, message, m + 1, now, now);
    const created = this.getMessageShortcut(id);
    if (!created) {
      throw new Error(`Failed to create message shortcut: ${id}`);
    }
    return created;
  }

  /** 部分更新。undefined のフィールドはスキップ */
  updateMessageShortcut(
    id: string,
    patch: { message?: string; sortOrder?: number }
  ): MessageShortcut {
    let normalizedMessage: string | undefined;
    if (patch.message !== undefined) {
      normalizedMessage = this.normalizeShortcutMessage(patch.message);
    }
    if (patch.sortOrder !== undefined && !Number.isInteger(patch.sortOrder)) {
      throw new Error(m().serverFiles.shortcut.sortOrderNotInteger);
    }
    const setClauses: string[] = [];
    const params: Array<string | number> = [];
    if (normalizedMessage !== undefined) {
      setClauses.push("message = ?");
      params.push(normalizedMessage);
    }
    if (patch.sortOrder !== undefined) {
      setClauses.push("sort_order = ?");
      params.push(patch.sortOrder);
    }
    setClauses.push("updated_at = ?");
    params.push(Date.now());
    params.push(id);
    const stmt = this.db.prepare(
      `UPDATE message_shortcuts SET ${setClauses.join(", ")} WHERE id = ?`
    );
    const result = stmt.run(...params);
    if (result.changes === 0) {
      throw new Error(`Message shortcut not found: ${id}`);
    }
    const updated = this.getMessageShortcut(id);
    if (!updated) {
      throw new Error(`Message shortcut not found after update: ${id}`);
    }
    return updated;
  }

  deleteMessageShortcut(id: string): void {
    const stmt = this.db.prepare("DELETE FROM message_shortcuts WHERE id = ?");
    stmt.run(id);
  }

  // ============================================================
  // 分岐TODO
  // ============================================================

  addTodo(input: {
    worktreePath: string;
    text: string;
    note?: string | null;
    branch?: string | null;
    /** 解決済みのリポジトリの絶対パス。置いた worktree と同じリポジトリなら渡さない */
    repoPath?: string | null;
  }): Todo {
    const text = normalizeTodoText(input.text);
    if (!text) throw new Error("TODO text is empty");
    const note = input.note?.slice(0, TODO_NOTE_MAX_LENGTH).trim() || null;
    const row: TodoRow = {
      id: nanoid(),
      worktree_path: input.worktreePath,
      text,
      note,
      created_at: Date.now(),
      done_at: null,
      started_worktree_path: null,
      started_at: null,
      branch_name: normalizeTodoBranch(input.branch),
      repo_path: input.repoPath?.trim() || null,
    };
    this.db
      .prepare(
        `INSERT INTO todos (id, worktree_path, text, note, created_at, done_at, branch_name, repo_path)
         VALUES (@id, @worktree_path, @text, @note, @created_at, @done_at, @branch_name, @repo_path)`
      )
      .run(row);
    return rowToTodo(row);
  }

  /** 未完了を先に、それぞれ足した順で返す */
  listTodos(
    filter: { worktreePath?: string; includeDone?: boolean } = {}
  ): Todo[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.worktreePath !== undefined) {
      where.push("worktree_path = ?");
      params.push(filter.worktreePath);
    }
    if (filter.includeDone === false) where.push("done_at IS NULL");
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM todos ${whereSql}
         ORDER BY (done_at IS NOT NULL) ASC, created_at ASC, rowid ASC`
      )
      .all(...params) as TodoRow[];
    return rows.map(rowToTodo);
  }

  setTodoDone(id: string, done: boolean): boolean {
    const result = this.db
      .prepare("UPDATE todos SET done_at = ? WHERE id = ?")
      .run(done ? Date.now() : null, id);
    return result.changes > 0;
  }

  /** 会話を始めた先を記録する (始め直したら上書き)。無い id は null */
  setTodoStarted(
    id: string,
    worktreePath: string,
    now: number = Date.now()
  ): Todo | null {
    const result = this.db
      .prepare(
        "UPDATE todos SET started_worktree_path = ?, started_at = ? WHERE id = ?"
      )
      .run(worktreePath, now, id);
    if (result.changes === 0) return null;
    const row = this.db
      .prepare("SELECT * FROM todos WHERE id = ?")
      .get(id) as TodoRow;
    return rowToTodo(row);
  }

  deleteTodo(id: string): boolean {
    const result = this.db.prepare("DELETE FROM todos WHERE id = ?").run(id);
    return result.changes > 0;
  }

  /**
   * データベース接続を閉じる
   */
  close(): void {
    this.db.close();
  }
}

/** シングルトンインスタンス */
export const db = new SessionDatabase();
