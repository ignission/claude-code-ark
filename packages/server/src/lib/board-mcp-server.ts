/**
 * Board MCP Server (HTTP)
 *
 * board_open ツール（生成した図ファイルをセッションのボードペインで開かせる）を
 * 公開する **Streamable HTTP MCP server** を 127.0.0.1 に公開する。
 * 分岐TODOの todo_add / todo_list も同じサーバーで公開する（完了・削除のツールは持たない）。
 * 子タスクを別の worktree に起こす task_start と、起こした子の今の状態を読む task_list も
 * 同じサーバーで公開する（実装は task-start.ts。子の状態と最後の返事は、親が呼んだときだけ返す。
 * 親へ届ける経路は持たない。最後の返事の定義と理由は transcript-last-reply.ts）。
 * 2 つとも子のセッションの名前 (peerName) を返す。子の終わりを知りたい親は、それを宛先に
 * Claude Code の SendMessage で notify_when_idle を頼む。知らせるのは Claude Code で、Ark ではない
 * (task-start.ts の「親子」)。
 * 次の一手の next_actions も同じサーバーで公開する。サーバーは入力を検証して受け取るだけで、
 * 何も保持も配信もしない。画面は JSONL に残った tool_use の入力から選択肢を出す
 * (web の next-actions.ts)。会話の情報源を JSONL だけにしておけば、リロード、Ark の再起動、
 * 端末から返事をした場合のどれでも、表示が会話と食い違わない。
 * 旧 board_write（Excalidraw scene への直接書き込み）は撤去済み（B-1）。
 *
 * ArkMcpServer（司令塔ツール群）との違い:
 * - 1 worktree = 1 board という前提のため、bearer token は
 *   「固定 1 個」ではなく `BoardSessionRegistry` で token → worktreePath を
 *   per-request 解決する（複数セッションが同一 BoardMcpServer インスタンスを共有する）。
 * - 解決できない token は認証ミドルウェアで 401 を返す（ツール内 isError にはしない）。
 *
 * セキュリティ:
 * - 127.0.0.1 のみで listen する（tunnel/リモートからは到達不可）
 * - registry に登録された token のみ許可する
 */

import { createServer, type Server as HttpServer } from "node:http";
import type { BridgeSessionStatus, Todo } from "@ark/shared";
import { DIAGRAM_DIR, NEXT_ACTIONS_LIMITS } from "@ark/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { z } from "zod";
import type { PeerNameMissingReason } from "./cli-session-status.js";
import { getErrorMessage } from "./errors.js";
import type {
  FirstPromptNotSentReason,
  FirstPromptState,
} from "./task-start.js";
import type {
  LastReply,
  LastReplyMissingReason,
} from "./transcript-last-reply.js";

/** text content だけの CallToolResult を生成するヘルパー */
function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/**
 * bearer token → worktreePath の対応表。
 * セッション開始時に register()、停止時に unregister() する想定。
 */
export class BoardSessionRegistry {
  private map = new Map<string, string>();

  register(token: string, worktreePath: string): void {
    this.map.set(token, worktreePath);
  }

  unregister(token: string): void {
    this.map.delete(token);
  }

  resolve(token: string): string | null {
    return this.map.get(token) ?? null;
  }
}

export interface TaskStartToolInput {
  name: string;
  prompt: string;
  baseBranch?: string;
  /** 子を作るリポジトリ。省くと呼び出し元と同じリポジトリ (解決は task-repo.ts) */
  repo?: string;
}

/** task_list が返す子 1 件。Ark の一覧に出ている値と、子の最後の返事 */
export interface TaskListItem {
  /** 子の worktree のディレクトリ名 */
  name: string;
  repoPath: string | null;
  worktreePath: string;
  branch: string | null;
  /**
   * working: Claude が動いている / your_turn: 人の返事か確認を待っている /
   * resting: 何も頼まれていないか止まっている / unknown: 画面を読めなかった
   */
  state: "working" | "your_turn" | "resting" | "unknown";
  /** state の元になった Bridge の状態 (読めなければ null) */
  bridgeStatus: BridgeSessionStatus | null;
  pr: {
    number: number;
    url: string;
    state: "OPEN" | "MERGED" | "CLOSED";
    isDraft: boolean;
    checks: "none" | "pending" | "passed" | "failed";
  } | null;
  /**
   * task_start で渡した最初の文の送信 (task-start.ts の「最初の文はArkが届ける」)。
   * 記録が無ければ null。文そのものは返さない
   */
  firstPrompt: {
    state: FirstPromptState;
    reason: FirstPromptNotSentReason | null;
    message: string;
  } | null;
  /** 子の最後の返事 (定義は transcript-last-reply.ts)。取れなければ null */
  lastReply: LastReply | null;
  /** lastReply が null の理由 (取れたときは null) */
  lastReplyMissing: LastReplyMissingReason | null;
  /** 子のセッションの名前 (SendMessage の宛先)。呼ばれるたびに読み直す。取れなければ null */
  peerName: string | null;
  /** peerName が null の理由 (取れたときは null) */
  peerNameMissing: PeerNameMissingReason | null;
}

/** Bridge の状態を、一覧のセクションと同じ 3 区分に寄せる (web の status-tone.ts と同じ分け方) */
export function taskStateOf(
  status: BridgeSessionStatus | null
): TaskListItem["state"] {
  switch (status) {
    case "TOOL":
    case "THINK":
      return "working";
    case "AWAITING":
    case "IDLE":
    case "ERR":
      return "your_turn";
    case "READY":
    case "STOP":
      return "resting";
    default:
      return "unknown";
  }
}

export interface TaskStartToolResult {
  worktreePath: string;
  branch: string;
  /**
   * 最初の文の送信。pending は返す時点で起動を待っていて、Ark が送信を続ける
   * (task-start.ts の「MCP の task_start は 60 秒で打ち切られる」)
   */
  firstPrompt: FirstPromptState;
  /** firstPrompt が sent のときだけ true。送れなかった理由は message にある */
  promptSent: boolean;
  message: string;
  /** 子のセッションの名前 (SendMessage の宛先)。返すまでに取れなければ null */
  peerName: string | null;
  /** peerName が null の理由 (取れたときは null) */
  peerNameMissing: PeerNameMissingReason | null;
}

export interface BoardMcpDeps {
  /**
   * 呼び出し元の worktree を親にして、子タスクの worktree とセッションを起こし、
   * 起動を待って prompt を送る。送信が長引けば、送り終える前に pending で返す。
   * worktree の作成か起動に失敗したら throw する
   */
  startTask(
    worktreePath: string,
    input: TaskStartToolInput
  ): Promise<TaskStartToolResult>;
  /**
   * 呼び出し元の worktree を親に持つ子のうち、セッションが残っているもの。
   * セッションを消した子は返らない
   */
  listTasks(worktreePath: string): Promise<TaskListItem[]>;
  /**
   * 分岐TODOを足す。本文の正規化と空の拒否は DB 側で行う。
   * repo は task_start と同じ決まりで解決する (task-repo.ts)。解決できなければ throw する
   */
  addTodo(
    worktreePath: string,
    input: { text: string; note?: string; branch?: string; repo?: string }
  ): Promise<Todo>;
  /** この worktree の未完了の TODO */
  listTodos(worktreePath: string): Promise<Todo[]>;
  /**
   * 図ファイルをボードペインで開かせる。
   * 実際に readDiagram で読めることを確認してから開かせる（403/404 の
   * 理由をそのまま呼び出し元 = Claude に返す）ため非同期。
   */
  openDiagram(
    worktreePath: string,
    relPath: string
  ): Promise<{ ok: boolean; error?: string }>;
}

export interface BoardOpenInput {
  path: string;
}

export interface BoardOpenResult {
  ok: boolean;
  error?: string;
}

/** board_open の純ロジック（HTTP/MCP から分離してテスト可能にする）。 */
export async function handleBoardOpen(
  deps: Pick<BoardMcpDeps, "openDiagram">,
  worktreePath: string,
  input: BoardOpenInput
): Promise<BoardOpenResult> {
  return deps.openDiagram(worktreePath, input.path);
}

/** todo_add の純ロジック。完了・削除は人間だけが行うので、ツールは足すことしかできない */
export async function handleTodoAdd(
  deps: Pick<BoardMcpDeps, "addTodo">,
  worktreePath: string,
  input: { text: string; note?: string; branch?: string; repo?: string }
): Promise<{ added: { id: string; text: string } } | { error: string }> {
  try {
    const todo = await deps.addTodo(worktreePath, input);
    return { added: { id: todo.id, text: todo.text } };
  } catch (error) {
    return { error: getErrorMessage(error) };
  }
}

/** todo_list の純ロジック。重複を避けるため Claude が自分で呼ぶ（セッションへは配らない） */
export async function handleTodoList(
  deps: Pick<BoardMcpDeps, "listTodos">,
  worktreePath: string
): Promise<{
  todos: Array<{
    id: string;
    text: string;
    note: string | null;
    repo: string | null;
  }>;
}> {
  const todos = await deps.listTodos(worktreePath);
  return {
    todos: todos.map(t => ({
      id: t.id,
      text: t.text,
      note: t.note,
      repo: t.repoPath,
    })),
  };
}

/** task_start の純ロジック。子を待たない (子の返事は、親が task_list で読む) */
export async function handleTaskStart(
  deps: Pick<BoardMcpDeps, "startTask">,
  worktreePath: string,
  input: TaskStartToolInput
): Promise<TaskStartToolResult | { error: string }> {
  try {
    return await deps.startTask(worktreePath, input);
  } catch (error) {
    return { error: getErrorMessage(error) };
  }
}

/** task_list の純ロジック。親が自分で呼んだときだけ返す (子の状態や返事をセッションへ配ることはしない) */
export async function handleTaskList(
  deps: Pick<BoardMcpDeps, "listTasks">,
  worktreePath: string
): Promise<{ tasks: TaskListItem[] } | { error: string }> {
  try {
    return { tasks: await deps.listTasks(worktreePath) };
  } catch (error) {
    return { error: getErrorMessage(error) };
  }
}

/**
 * board_open ツールを登録した McpServer を構築する。
 * stateless transport では request 毎に新しい server を作るため、
 * deps + worktreePath（認証で解決済み）を引数に取るファクトリ関数にしている。
 */
export function createBoardMcpServer(
  deps: BoardMcpDeps,
  worktreePath: string
): McpServer {
  const server = new McpServer({ name: "ark-board", version: "1.0.0" });

  server.registerTool(
    "board_open",
    {
      description:
        `Open the HTML you wrote (${DIAGRAM_DIR}/*.diagram.html) in this session's board pane. ` +
        "Call it right after writing the file. Specify path relative to the worktree.",
      inputSchema: {
        path: z
          .string()
          .describe(
            `Board file path relative to the worktree (e.g. ${DIAGRAM_DIR}/purchase-flow.diagram.html)`
          ),
      },
    },
    async args => {
      try {
        const res = await handleBoardOpen(deps, worktreePath, {
          path: args.path,
        });
        return textResult(
          res.ok
            ? JSON.stringify({ opened: args.path })
            : `board_open failed: ${res.error ?? "unknown error"}`
        );
      } catch (e) {
        return textResult(`board_open failed: ${getErrorMessage(e)}`);
      }
    }
  );

  server.registerTool(
    "todo_add",
    {
      description:
        "When the user asks, add a topic that was put on hold, postponed, or set aside as a separate matter to this session's TODOs. TODOs are for the human to read later as a reminder; the human completes and deletes them. Before adding, call todo_list to check that the same item does not already exist.",
      inputSchema: {
        text: z
          .string()
          .describe(
            "One-line text (up to 200 characters). Word it so that it is clear what to do when read later"
          ),
        note: z
          .string()
          .optional()
          .describe(
            "Supplementary note (why it was put on hold, related files, etc.)"
          ),
        branch: z
          .string()
          .optional()
          .describe(
            "Suggested branch name for when a new worktree is created from this TODO; it becomes the task's name. English kebab-case summarizing the topic (e.g. fix-log-format), about 3 to 5 words. When the work has a ticket, start with the ticket key as written (e.g. ABC-123-estimate). Always give it when you give repo"
          ),
        repo: z
          .string()
          .optional()
          .describe(
            "Repository the work belongs to, when it is not this session's. An absolute path, or the trailing part of one (e.g. name, owner/name), resolved the same way as task_start's repo. With it, the user can start the TODO as a task in that repository in one step. Omit it when the repository is unknown"
          ),
      },
    },
    async args => {
      const result = await handleTodoAdd(deps, worktreePath, {
        text: args.text,
        ...(args.note === undefined ? {} : { note: args.note }),
        ...(args.branch === undefined ? {} : { branch: args.branch }),
        ...(args.repo === undefined ? {} : { repo: args.repo }),
      });
      return textResult(
        "error" in result
          ? `todo_add failed: ${result.error}`
          : JSON.stringify(result)
      );
    }
  );

  server.registerTool(
    "todo_list",
    {
      description:
        "Read this session's open TODOs. Call it before adding with todo_add to check that the same item does not already exist.",
      inputSchema: {},
    },
    async () => {
      try {
        return textResult(
          JSON.stringify(await handleTodoList(deps, worktreePath))
        );
      } catch (error) {
        return textResult(`todo_list failed: ${getErrorMessage(error)}`);
      }
    }
  );

  server.registerTool(
    "task_start",
    {
      description:
        "Start a child task in a separate git worktree. Creates a worktree on a new branch with the caller's worktree as its parent, " +
        "starts an Ark session, waits for it to start, and sends prompt as the first message. The child appears as its own row in Ark's list. " +
        "If the session is slow to start, this tool returns before the message is sent with firstPrompt: pending, and Ark keeps waiting and sends it once (do not send it yourself and do not call task_start again; check firstPrompt in task_list). " +
        "By default the worktree is created in the caller's repository; pass repo to start the task in another repository. " +
        "This tool does not wait for the child. To learn what the child said, call task_list: it returns each child's last reply, so you do not need to ask the child in prompt to report back or send you a message when done. " +
        "To learn when the child finishes, send it SendMessage({to: peerName, notify_when_idle: true}) (if SendMessage is a deferred tool, load it with ToolSearch first): Claude Code then tells you once, with the child's last reply, when the child's turn ends. It notifies only once, and it comes whenever the child's turn ends, including a pause partway through the work (e.g. the child waiting for CI in the background). Read the last reply in the notice (or lastReply from task_list), and if the child is not done yet, send it again to keep waiting. Ark itself never reports a child's progress to you. " +
        "Returns the new worktree's path and branch name, the state of the first message (firstPrompt: sent, pending, or not_sent with the reason in message; promptSent is true only when sent), " +
        "and peerName, the child session's name to use as the SendMessage recipient. peerName is null when it was not available yet, with peerNameMissing: not_found (the child's session has not written it yet; get it from task_list later), no_name, or unsupported (this machine cannot confirm it).",
      inputSchema: {
        name: z
          .string()
          .describe(
            "Task name. It becomes the branch name and the worktree directory name. English kebab-case summarizing the topic (e.g. fix-log-format), about 3 to 5 words"
          ),
        prompt: z
          .string()
          .describe(
            "The first message sent to the child session. The child does not know this conversation, so state the goal, the background, and the completion criteria"
          ),
        baseBranch: z
          .string()
          .optional()
          .describe(
            "Base branch. Defaults to the current branch of the caller's worktree, or to the latest remote default branch of repo (fetched first, e.g. origin/main) when repo is another repository"
          ),
        repo: z
          .string()
          .optional()
          .describe(
            "Repository to create the worktree in, when it is not the caller's. An absolute path, or the trailing part of one (e.g. name, owner/name). It must be a repository Ark knows; an ambiguous value fails and lists the candidates"
          ),
      },
    },
    async args => {
      const result = await handleTaskStart(deps, worktreePath, {
        name: args.name,
        prompt: args.prompt,
        ...(args.baseBranch === undefined
          ? {}
          : { baseBranch: args.baseBranch }),
        ...(args.repo === undefined ? {} : { repo: args.repo }),
      });
      return textResult(
        "error" in result
          ? `task_start failed: ${result.error}`
          : JSON.stringify(result)
      );
    }
  );

  server.registerTool(
    "task_list",
    {
      description:
        "List the child tasks you started with task_start that still have an Ark session, with each one's current state. " +
        "state is working (Claude is running), your_turn (waiting for the user's reply or a confirmation), resting (nothing asked yet, or stopped), or unknown (the screen could not be read). " +
        "Also returns the repository, the worktree path, the branch, and the pull request with its checks when one exists. " +
        "firstPrompt tells whether the first message given to task_start reached the child: sent, pending (Ark is still waiting for the session to start and will send it), or not_sent with a reason " +
        "(already_started means a conversation had already begun, so Ark did not send it to avoid a duplicate; interrupted means Ark restarted before sending). It is null for a child without a record. " +
        "lastReply is the text of the child's latest assistant message from its transcript (thinking and tool calls excluded; long text keeps its head and tail with the middle omitted, truncated: true, length is the original length; at is its timestamp). " +
        "followedBy tells where that text stands: nothing (the last thing the child said, e.g. its final answer for the turn), tool_use (the child kept working after saying it, so it may be a progress note), or user_message (the child received a new message after it, so it is the reply to an earlier one). " +
        "pendingQuestion lists the questions and option labels of an AskUserQuestion the child is waiting on, if any. " +
        "lastReply is null when unavailable, with lastReplyMissing: no_transcript (no message received yet), no_reply (no reply yet, including right after /clear), not_in_tail, or unreadable. " +
        "peerName is the child session's name, read fresh on each call because the user can rename a session; it is null with peerNameMissing: not_found, no_name, or unsupported. " +
        "To learn when the child finishes, send it SendMessage({to: peerName, notify_when_idle: true}) (if SendMessage is a deferred tool, load it with ToolSearch first): Claude Code then tells you once, with the child's last reply, when the child's turn ends. It notifies only once, and it comes whenever the child's turn ends, including a pause partway through the work (e.g. the child waiting for CI in the background). Read the last reply in the notice (or lastReply from task_list), and if the child is not done yet, send it again to keep waiting. Ark itself never reports a child's progress to you. " +
        "Call this when you or the user want to know how a task is going or what a child answered.",
      inputSchema: {},
    },
    async () => {
      const result = await handleTaskList(deps, worktreePath);
      return textResult(
        "error" in result
          ? `task_list failed: ${result.error}`
          : JSON.stringify(result)
      );
    }
  );

  server.registerTool(
    "next_actions",
    {
      description:
        "Show the user up to three next actions as buttons above Ark's chat input. Tapping one sends its prompt to you as the user's next message, so the user can continue without typing. " +
        "Call it once at the end of your work, just before you write your final reply, when there are concrete next steps the user is likely to take (e.g. commit and open a PR, run the remaining tests, fix the issue you found). Do not mention the buttons or repeat the steps in your reply. " +
        "Do not call it when there is no obvious next step, and do not use it to ask a question that needs an answer before you can continue (use AskUserQuestion for that). The buttons disappear when the user sends any message.",
      inputSchema: {
        actions: z
          .array(
            z.object({
              label: z
                .string()
                .trim()
                .min(1)
                .max(NEXT_ACTIONS_LIMITS.label)
                .describe(
                  `Button text for the human (up to ${NEXT_ACTIONS_LIMITS.label} characters), in the language of the conversation`
                ),
              prompt: z
                .string()
                .trim()
                .min(1)
                .max(NEXT_ACTIONS_LIMITS.prompt)
                .describe(
                  `The message sent to you when the button is tapped (up to ${NEXT_ACTIONS_LIMITS.prompt} characters). Write it as the user's instruction, specific enough to act on without a follow-up question`
                ),
              reason: z
                .string()
                .trim()
                .max(NEXT_ACTIONS_LIMITS.reason)
                .optional()
                .describe(
                  `Why this is a good next step (up to ${NEXT_ACTIONS_LIMITS.reason} characters). Shown under the button text`
                ),
            })
          )
          .min(1)
          .max(NEXT_ACTIONS_LIMITS.maxActions)
          .describe("One to three actions, the most recommended first"),
      },
    },
    async args => textResult(JSON.stringify({ shown: args.actions.length }))
  );

  return server;
}

/**
 * Board MCP server (HTTP) のライフサイクル管理。
 * 1 プロセスに 1 インスタンスで良く、worktree ごとの区別は
 * bearer token → worktreePath の registry 解決で行う。
 */
export class BoardMcpServer {
  private httpServer: HttpServer | null = null;
  private port: number | null = null;
  private starting: Promise<{ url: string }> | null = null;

  /**
   * HTTP MCP server を起動する（冪等）。起動済みなら既存 endpoint を返す。
   * 127.0.0.1 で listen し、Authorization: Bearer を registry で解決する。
   *
   * @param opts.port 希望する bind ポート（省略/0 で ephemeral）。EADDRINUSE の場合は
   *   ephemeral に 1 度だけフォールバックする（ArkMcpServer と同じ方針）。
   * @param opts.token 受け付けない（`never`）。token は per-request で
   *   registry から解決するため、ArkMcpServer のような server 単一 token は持たない。
   */
  start(
    deps: BoardMcpDeps,
    registry: BoardSessionRegistry,
    opts: { port?: number; token?: never } = {}
  ): Promise<{ url: string }> {
    if (this.port !== null) {
      return Promise.resolve({ url: `http://127.0.0.1:${this.port}/mcp` });
    }
    if (this.starting) return this.starting;

    const preferredPort = opts.port;
    this.starting = new Promise<{ url: string }>((resolve, reject) => {
      const app = express();
      app.use(express.json({ limit: "8mb" }));

      // 認証: Bearer token を registry で worktree に解決。解決できなければ 401。
      const requireSession: express.RequestHandler = (req, res, next) => {
        const auth = req.header("authorization") ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        const worktreePath = registry.resolve(token);
        if (!worktreePath) {
          res.status(401).json({
            jsonrpc: "2.0",
            error: { code: -32001, message: "unauthorized" },
            id: null,
          });
          return;
        }
        (req as express.Request & { worktreePath: string }).worktreePath =
          worktreePath;
        next();
      };

      app.post("/mcp", requireSession, async (req, res) => {
        const worktreePath = (req as express.Request & { worktreePath: string })
          .worktreePath;
        // stateless: request 毎に server + transport を生成する。
        const server = createBoardMcpServer(deps, worktreePath);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.on("close", () => {
          transport.close().catch(() => {});
          server.close().catch(() => {});
        });
        try {
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
        } catch (err) {
          console.error(
            "[BoardMcpServer] handleRequest error:",
            getErrorMessage(err)
          );
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: "2.0",
              error: { code: -32603, message: "internal error" },
              id: null,
            });
          }
        }
      });
      // stateless モードでは GET(SSE)/DELETE は使わない
      app.get("/mcp", (_req, res) => res.status(405).end());
      app.delete("/mcp", (_req, res) => res.status(405).end());

      const httpServer = createServer(app);
      let triedFallback = false;
      const onListening = () => {
        const addr = httpServer.address();
        if (!addr || typeof addr === "string") {
          httpServer.close();
          this.starting = null;
          reject(new Error("BoardMcpServer: failed to get the port"));
          return;
        }
        this.httpServer = httpServer;
        this.port = addr.port;
        this.starting = null;
        const endpoint = { url: `http://127.0.0.1:${addr.port}/mcp` };
        console.log(
          `[BoardMcpServer] HTTP MCP server started: ${endpoint.url}`
        );
        resolve(endpoint);
      };
      httpServer.on("error", err => {
        if (
          !triedFallback &&
          preferredPort &&
          (err as NodeJS.ErrnoException).code === "EADDRINUSE"
        ) {
          triedFallback = true;
          console.warn(
            `[BoardMcpServer] Preferred port ${preferredPort} is in use. Falling back to an ephemeral port`
          );
          httpServer.listen(0, "127.0.0.1", onListening);
          return;
        }
        this.starting = null;
        reject(err);
      });
      httpServer.listen(preferredPort ?? 0, "127.0.0.1", onListening);
    });
    return this.starting;
  }

  /** 現在の bind ポート（未起動なら null） */
  getPort(): number | null {
    return this.port;
  }

  /** HTTP MCP server を停止する */
  stop(): void {
    if (this.httpServer) {
      this.httpServer.close();
      this.httpServer = null;
    }
    this.port = null;
    this.starting = null;
  }
}
