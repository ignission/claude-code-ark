/**
 * SplitChatPane - JSONL ベースの会話チャットビュー
 *
 * Claude Code が永続化する JSONL transcript を唯一の会話データソースとして
 * 描画する (assistant text は markdown レンダリング、user input は bubble、
 * tool call は軽量 chip)。**tmux 画面パースは行わない** (チャット UI v3 の
 * 設計原則。busy/AWAITING 等の状態は session:previews の bridgeStatus を使う)。
 *
 * 入力欄は最下部に固定 (layout="mobile" では本文の上に浮かぶガラスバー)。
 * 送信は tmux send-keys 経由 (onSendMessage)。
 *
 * 入力欄のすぐ上には、端末の画面末尾を覗く帯 (TerminalStrip) を固定で置く。
 * - 出すのは `onOpenTerminal` を渡されたときだけ (端末を持たない場面では出さない)
 * - 会話の流れ (スクロール領域) の外に置く。画面末尾は1秒ごとに差し替わるので、
 *   流れの中に置くと会話の高さが揺れる
 * - 状態に関係なく常に出す。画面末尾 (`liveTail`) は解釈も加工もせず、等幅でそのまま出す
 * - 帯は覗き窓で、読むのは端末の窓を開いてから。8行ぶんの高さに下端 (最新の行) を
 *   寄せ、はみ出す分は切る (折り返しもスクロールもしない)。行が少なくても高さは
 *   変えない (出力が増えるたびに入力欄が動かないように)
 * - 画面末尾が届いていないときも、1行の高さで端末への入口を残す
 * - 帯の全体が1つのボタンで、押すと端末の窓を開く。作業中の表示 (「考えています」) は
 *   帯とは別に、会話の最後に出す
 * - 画面末尾が差し替わるたびに描画し直すのは帯だけにする。帯 (TerminalStrip) と
 *   会話の列 (ChatEventList) はメモ化してあり、会話の列には画面末尾で変わらない
 *   propsだけを渡す (markdownの描画を1秒ごとにやり直さない)
 *
 * スラッシュコマンドの補完の候補は、入力欄 (フォーム) を基準にそのすぐ上へ出す。
 * 帯やモバイルの上段に重なってよい (帯の上へ離すと、打っている場所から遠い)。
 *
 * ファイルアップロード (D&D / ペースト / 選択) に対応。
 */

import type {
  BridgeSessionStatus,
  ClientToServerEvents,
  ManagedSession,
  PlanLimits,
  ServerToClientEvents,
  SlashCommandInfo,
  SpecialKey,
} from "@ark/shared";
import { isImagePath, splitTextWithFilePaths } from "@ark/shared/file-paths";
import {
  ArrowDown,
  ArrowUp,
  Bell,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleQuestionMark,
  CornerDownRight,
  Download,
  ImageOff,
  Loader2,
  Maximize2,
  Paperclip,
  Scissors,
  Wrench,
} from "lucide-react";
import {
  createContext,
  type FormEvent,
  memo,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Socket } from "socket.io-client";
import { toast } from "sonner";
import { CodeBlock } from "@/components/CodeBlock";
import { ContextUsageRing } from "@/components/ContextUsageRing";
import { MermaidBlock } from "@/components/MermaidBlock";
import { PlanLimitsBadge } from "@/components/PlanLimitsBadge";
import { StatusChip } from "@/components/StatusChip";
import { fileToBase64, validateFile } from "@/hooks/useFileUpload";
import { useRepoMentions } from "@/hooks/useRepoMentions";
import { useSessionJsonl } from "@/hooks/useSessionJsonl";
import { useSlashCommands } from "@/hooks/useSlashCommands";
import { type ActiveAuq, parseAuqInput } from "@/lib/ask-user-question-state";
import { setBoardNextActions } from "@/lib/board-next-actions-store";
import { subscribeChatDraft, takeChatDraft } from "@/lib/chat-draft-store";
import {
  buildChatQuickActionMessage,
  CHAT_QUICK_ACTION_LABEL,
  type ChatQuickAction,
} from "@/lib/chat-quick-actions";
import {
  groupSidechain,
  groupToolCalls,
  type ToolCallEvent,
} from "@/lib/chat-render-items";
import { readClipboardImages } from "@/lib/clipboard-images";
import {
  FLOATING_BAR_BOTTOM,
  floatingBarReserve,
} from "@/lib/floating-composer";
import { m } from "@/lib/i18n";
import type { JsonlParsedEvent } from "@/lib/jsonl-event-parser";
import type { LastReply } from "@/lib/last-reply";
import { splitTextWithUrls } from "@/lib/linkify";
import { isMermaidCodeClass } from "@/lib/mermaid-block-utils";
import { type NextAction, pendingNextActions } from "@/lib/next-actions";
import { reconcileEscape } from "@/lib/reconcile-escape";
import {
  type LocalSlashCommand,
  reconcileLocalSlash,
} from "@/lib/reconcile-local-slash";
import { reconcilePending } from "@/lib/reconcile-pending";
import {
  applyRepoMention,
  collapseRepoPaths,
  expandRepoMentions,
  filterRepoMentionCandidates,
  findRepoMentionAtCaret,
  type RepoMentionCandidate,
} from "@/lib/repo-mention";
import { cn } from "@/lib/utils";
import { VIEW_MODE_ICONS } from "@/lib/view-mode-icons";

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

interface SplitChatPaneProps {
  socket: TypedSocket | null;
  session: ManagedSession;
  /**
   * このペインが現在表示中か。false の間は JSONL を購読しない
   * (全セッションのペインが hidden マウントされるため、無条件購読だと
   * セッション数ぶんの tail が常時走ってしまう)
   */
  isActive: boolean;
  /**
   * session:previews 由来のセッション状態。capture-pane の existence
   * チェックのみで導出される (内容パースなし)。busy 表示と、permission
   * prompt 等の AWAITING フォールバックバナーに使う
   */
  bridgeStatus?: BridgeSessionStatus;
  /**
   * AWAITING 時の確認 UI 生テキスト (ANSI 除去済み画面末尾のミラー)。
   * 「何を聞かれているか」をバナーにそのまま表示する。構造のパースはしない
   */
  awaitingText?: string;
  /**
   * 端末の画面末尾の生テキスト。入力欄の上の帯にそのまま出す。内容は解釈しない。
   * 届いていない (画面を取れない、セッションが止まっている) ときは undefined
   */
  liveTail?: string;
  /** セッションのプランの使用量。入力欄の横に出す。読めていなければ undefined */
  planLimits?: PlanLimits;
  /**
   * 帯を押したとき (端末の窓を開く)。渡さなければ帯を出さず、`liveTail` も使わない
   */
  onOpenTerminal?: () => void;
  onSendMessage: (message: string) => void;
  /** AskUserQuestion のキャンセル (Esc) 等で使用 */
  onSendKey: (key: SpecialKey) => void;
  /** ファイルアップロード。返値の path は `@path` で本文に挿入される */
  onUploadFile?: (data: {
    base64Data: string;
    mimeType: string;
    originalFilename?: string;
  }) => Promise<{ path: string; filename: string; originalFilename?: string }>;
  /**
   * "pane" = PC (入力欄は通常の配置)、"mobile" = 入力欄を浮かぶガラスバーにし、
   * 本文をその下に通す。既定は "pane"
   */
  layout?: "pane" | "mobile";
  /** layout="mobile" のとき、ガラスバーの上段 (入力欄の上) に置く要素 */
  composerAccessory?: ReactNode;
  /**
   * 回答待ちの質問 (AskUserQuestion) が変わったときに、その中身 (無ければ null) で呼ぶ。
   * マウント時にも現在の値 (null) で1回呼ぶ。端末を開くのと、モバイルの状態の帯と音声モードが使う。
   * アンマウント時には呼ばない。effectの依存に使うため、呼び出し側は安定した
   * 関数 (useCallback等) を渡すこと
   */
  onActiveAuqChange?: (auq: ActiveAuq | null) => void;
  /**
   * JSONL のイベント列が変わったときに呼ぶ (音声モードがターンの終わりを拾う)。
   * 購読は増やさず、このペインが持っている列をそのまま渡す。hasSnapshot は最初の履歴が
   * 届いているか (届く前の空の列と、本当に空の会話を区別する)。安定した関数を渡すこと
   */
  onEventsChange?: (events: JsonlParsedEvent[], hasSnapshot: boolean) => void;
  /**
   * 会話の履歴を出さず、入力欄まわり (質問のカード、作業中の表示、端末の帯、入力欄) だけにする。
   * 会話の地図を出している間に使う。最後の返答は地図の上に出し (LastReplyCard)、ほかの履歴は端末で読む。購読とスクロールの状態はそのまま持つ。
   * 次の一手は地図の中に出るので、入力欄の上には出さない (ボードへ渡すのは続ける)
   */
  hideLog?: boolean;
  /**
   * hideLog の間、履歴の場所に代わりに出す要素 (モバイルの会話の地図)。浮かぶ入力欄の下に
   * 隠れないよう、下端にバーの高さぶんの余白を取る。PCは地図をこのペインの外に置くので渡さない
   */
  logReplacement?: ReactNode;
  /** 外のバー (モバイル下部バーの1タップ操作) から添付を呼ぶための取っ手 */
  ref?: Ref<SplitChatPaneHandle>;
}

/**
 * 入力欄の外 (モバイル下部バーの1タップ操作) から添付を呼ぶための取っ手。
 * 上げたファイルは入力欄に `@path` として足される。端末側の添付
 * (TerminalPaneHandle) とは別で、確認ダイアログを挟まない
 */
export interface SplitChatPaneHandle {
  /** ファイル選択を開く (入力欄の隠し input の click) */
  openFilePicker: () => void;
  /** クリップボードの画像を読み取って上げる */
  pasteImage: () => void;
}

/** 入力欄の横の丸いアイコンボタン (添付・図解・TODO)。大きさはCOMPOSER_SIZEで足す */
const ROUND_ICON_BUTTON =
  "inline-flex shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50";

/**
 * 入力欄まわりの寸法と入力欄の地の色 (参照モック)。
 * PCは36pxで紙 (カードの上に一段沈める)、モバイルは指で押しやすい40pxで白
 */
const COMPOSER_SIZE = {
  pane: { button: "size-9", input: "min-h-9 py-[7px] bg-background" },
  mobile: { button: "size-10", input: "min-h-10 py-[9px] bg-card" },
} as const;

// ===== JSONL イベントカード =====

/**
 * リポジトリメンションの候補。利用者の発言の吹き出しが、本文の絶対パスを短い名前へ
 * 戻して見せるのに使う (lib/repo-mention.ts)
 */
const RepoMentionContext = createContext<readonly RepoMentionCandidate[]>([]);

function useCollapsedRepoPaths(text: string): string {
  const candidates = useContext(RepoMentionContext);
  return useMemo(() => collapseRepoPaths(text, candidates), [text, candidates]);
}

function UserInputCard({ text: rawText }: { text: string }) {
  const text = useCollapsedRepoPaths(rawText);
  return (
    <div className="flex justify-end px-4 pt-4 pb-2">
      <div className="max-w-[78%] whitespace-pre-wrap break-words rounded-xl rounded-br-[4px] bg-primary/14 px-3.5 py-2.5 text-[15px] leading-[1.6] text-foreground">
        {text}
      </div>
    </div>
  );
}

/**
 * Claude が動いている間、会話の最後に出す「入力中」表示。
 * 返事の本文は書き終わってから JSONL にまとめて届くので、そのあいだ目線の先に動きを出す
 */
function WorkingIndicator({
  label,
  announce,
}: {
  label: string;
  /** false (モバイル) のときは状態の帯が読み上げるので、読み上げ領域にしない */
  announce: boolean;
}) {
  const dots = (
    <span className="status-dots text-status-busy" aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
  const className =
    "flex items-center gap-2 px-4 py-3 text-[13px] text-muted-foreground";
  if (!announce) {
    return (
      <div
        data-testid="chat-working-indicator"
        aria-hidden="true"
        className={className}
      >
        {dots}
        <span>{label}</span>
      </div>
    );
  }
  // 可視の文言は THINK と TOOL で 1 秒ごとに切り替わりうるので、読み上げは固定の文にして
  // 出現したときに 1 回だけ読まれるようにする
  return (
    <div
      data-testid="chat-working-indicator"
      role="status"
      aria-live="polite"
      className={className}
    >
      {dots}
      <span aria-hidden="true">{label}</span>
      <span className="sr-only">{m.chat.messages.claudeWorking}</span>
    </div>
  );
}

/**
 * Claude が next_actions で出した「次の一手」。入力欄の上に並べ、押すとその文を送る。
 * どれを出すかは next-actions.ts が JSONL から決める
 */
function NextActionsBar({
  actions,
  onPick,
}: {
  actions: NextAction[];
  onPick: (action: NextAction) => void;
}) {
  return (
    <fieldset
      data-testid="next-actions"
      aria-label={m.chat.nextActions.label}
      // モバイルでは入力欄と同じ高さの上限 (70%) の中に積まれる。狭い幅で3段に折り返しても
      // 入力欄が画面の外へ押し出されないよう、ここだけ縮めてスクロールさせる
      className="flex min-h-0 min-w-0 shrink flex-wrap gap-2 overflow-y-auto"
    >
      {actions.map((action, index) => (
        <button
          // 並びは1回の呼び出しの中で変わらない。同じラベルが重なっても区別できるよう番号も使う
          // biome-ignore lint/suspicious/noArrayIndexKey: 上のとおり
          key={`${index}:${action.label}`}
          type="button"
          onClick={() => onPick(action)}
          title={action.prompt}
          // 入力欄の周りの灰色の部品や、強調色の自分の発言と見分けられるよう、枠と地とアイコンを薄い緑にする
          className="flex min-w-0 max-w-full flex-1 basis-[180px] flex-col items-start gap-0.5 rounded-xl border border-emerald-500/35 bg-emerald-500/6 px-3 py-2 text-left transition-colors hover:border-emerald-500/60 hover:bg-emerald-500/12"
        >
          <span className="flex max-w-full items-center gap-1.5 text-[14px] font-medium text-foreground">
            <CornerDownRight
              className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
              aria-hidden
            />
            <span className="truncate">{action.label}</span>
          </span>
          {action.reason && (
            <span className="line-clamp-2 text-[12px] leading-[1.4] text-muted-foreground">
              {action.reason}
            </span>
          )}
        </button>
      ))}
    </fieldset>
  );
}

/** 帯に見せる行数 */
const TERMINAL_STRIP_LINES = 8;
/** 帯の1行の高さ (px)。帯の高さはこれに行数を掛けて決める */
const TERMINAL_STRIP_LINE_HEIGHT_PX = 16;

/**
 * 入力欄の上に置く、端末の画面末尾の帯。決まりは冒頭のコメントを参照。
 * 中身は1秒ごとに差し替わるので読み上げず、ボタンの名前 (「端末を開く」) だけを読ませる
 */
const TerminalStrip = memo(function TerminalStrip({
  liveTail,
  onOpen,
  className,
}: {
  liveTail?: string;
  onOpen: () => void;
  className?: string;
}) {
  const lines = liveTail ? TERMINAL_STRIP_LINES : 1;
  return (
    <button
      type="button"
      data-testid="chat-terminal-strip"
      aria-label={m.chat.messages.openTerminal}
      title={m.chat.messages.openTerminal}
      onClick={onOpen}
      className={cn(
        "group flex w-full select-none items-start gap-2 rounded-xl border border-border/60 bg-muted/40 py-1.5 pr-2 pl-3 text-left font-mono text-[11px] text-muted-foreground transition-colors hover:border-border hover:bg-muted/70 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className
      )}
      style={{ lineHeight: `${TERMINAL_STRIP_LINE_HEIGHT_PX}px` }}
    >
      <span
        data-testid="chat-terminal-strip-body"
        aria-hidden="true"
        className="flex min-w-0 flex-1 flex-col justify-end overflow-hidden"
        style={{ height: lines * TERMINAL_STRIP_LINE_HEIGHT_PX }}
      >
        {liveTail ? (
          // ボタンの中なので pre ではなく span で、改行と空白をそのまま出す
          <span
            data-testid="chat-live-tail"
            className="shrink-0 whitespace-pre"
          >
            {liveTail}
          </span>
        ) : (
          <span className="font-sans text-[12px]">
            {m.chat.messages.openTerminal}
          </span>
        )}
      </span>
      <Maximize2
        aria-hidden="true"
        className="size-3.5 shrink-0 opacity-60 transition-opacity group-hover:opacity-100"
        style={{ marginTop: (TERMINAL_STRIP_LINE_HEIGHT_PX - 14) / 2 }}
      />
    </button>
  );
});

/**
 * 作業中の表示の文言。状態は BridgeSessionStatus だけから決め、画面テキストは解釈しない。
 * 送った直後は状態の切り替わり (1秒間隔) より送信中の吹き出しが先に出るので、それも作業中として扱う
 */
function workingIndicatorLabel(
  bridgeStatus: BridgeSessionStatus | undefined,
  hasPending: boolean,
  hasActiveAuq: boolean
): string | null {
  if (hasActiveAuq) return null;
  if (bridgeStatus === "THINK") return m.chat.messages.thinking;
  if (bridgeStatus === "TOOL") return m.chat.messages.working;
  // 送った直後の、状態がまだ切り替わっていない間だけ。停止・問題・確認待ちでは出さない
  // (送信が届かず吹き出しが残っても、止まったセッションに「考えています」を出し続けない)
  if (
    hasPending &&
    (bridgeStatus === undefined ||
      bridgeStatus === "IDLE" ||
      bridgeStatus === "READY")
  ) {
    return m.chat.messages.thinking;
  }
  return null;
}

function PendingMessageCard({ text: rawText }: { text: string }) {
  const text = useCollapsedRepoPaths(rawText);
  return (
    <div className="flex justify-end px-4 pt-4 pb-2">
      <div className="flex max-w-[78%] items-start gap-2 whitespace-pre-wrap break-words rounded-xl rounded-br-[4px] bg-primary/14 px-3.5 py-2.5 text-[15px] leading-[1.6] text-foreground opacity-60">
        <Loader2
          role="img"
          aria-label={m.chat.sending}
          className="mt-1 size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
        />
        <span className="min-w-0">{text}</span>
      </div>
    </div>
  );
}

function SlashCommandCard({ name, args }: { name: string; args?: string }) {
  return (
    <div className="flex justify-end px-4 pt-4 pb-2">
      <div className="rounded-md bg-muted px-3 py-1 text-sm font-medium text-muted-foreground">
        {name}
        {args ? ` ${args}` : ""}
      </div>
    </div>
  );
}

/**
 * assistant text はモデル出力由来の信用できない Markdown。
 * - 画像はレンダリングしない (外部 URL の自動読込によるトラッキング/
 *   情報漏えいを防ぐ。alt テキストのプレースホルダ表示に置き換える)
 * - リンクは http/https のみ許可し、新規タブ + noopener noreferrer で開く
 */
// remarkFilePaths が検出パスを link ノード化する際に使う内部 sentinel scheme。
// 外部 URL として許可された scheme ではなく、`a` component 上書きで FileLink へ
// 振り替えるための内部マーカー。urlTransform は href を素通しさせるため許可する。
// 実際の配信可否はサーバ側の transcript allowlist が唯一の境界であり、sentinel が
// 任意パスを指していても allowlist 外なら 403 になる。
const INTERNAL_FILE_LINK_SCHEME = "ark-file:";

const MD_URL_TRANSFORM = (url: string): string =>
  /^(https?:|#|ark-file:)/i.test(url) ? url : "";

interface MarkdownNode {
  type?: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MarkdownNode[];
}

function remarkFilePaths() {
  return (tree: MarkdownNode) => {
    transformMarkdownFilePathText(tree);
  };
}

function transformMarkdownFilePathText(node: MarkdownNode): void {
  if (!node.children) return;
  const next: MarkdownNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      const segments = splitTextWithFilePaths(child.value);
      if (segments.some(seg => seg.type === "file")) {
        for (const seg of segments) {
          next.push(
            seg.type === "file"
              ? {
                  type: "link",
                  url: `${INTERNAL_FILE_LINK_SCHEME}${seg.value}`,
                  title: null,
                  children: [{ type: "text", value: seg.value }],
                }
              : { type: "text", value: seg.value }
          );
        }
      } else {
        next.push(child);
      }
      continue;
    }
    if (
      child.type !== "link" &&
      child.type !== "image" &&
      child.type !== "linkReference" &&
      child.type !== "definition"
    ) {
      transformMarkdownFilePathText(child);
    }
    next.push(child);
  }
  node.children = next;
}

function buildSessionFileUrl(
  sessionId: string,
  filePath: string,
  mode: "download" | "inline"
): string {
  const token =
    typeof window === "undefined"
      ? null
      : new URLSearchParams(window.location.search).get("token");
  let url = `/api/session/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(filePath)}&mode=${mode}`;
  if (token) {
    url += `&token=${encodeURIComponent(token)}`;
  }
  return url;
}

function FileLink({
  sessionId,
  filePath,
  compact = false,
}: {
  sessionId: string;
  filePath: string;
  compact?: boolean;
}) {
  const [missing, setMissing] = useState(false);
  const downloadUrl = buildSessionFileUrl(sessionId, filePath, "download");

  if (compact || !isImagePath(filePath)) {
    return (
      <a
        href={downloadUrl}
        download
        className="break-all text-primary underline underline-offset-2"
      >
        {filePath}
      </a>
    );
  }

  const inlineUrl = buildSessionFileUrl(sessionId, filePath, "inline");
  return (
    <span className="my-2 inline-flex max-w-full flex-col gap-1 rounded-md border border-border bg-muted/30 p-2 align-top">
      {missing ? (
        <span className="flex min-h-20 max-w-full items-center justify-center rounded bg-muted px-3 py-6 text-sm text-muted-foreground">
          {m.chat.messages.fileNotFound}
        </span>
      ) : (
        <img
          src={inlineUrl}
          alt={filePath}
          loading="lazy"
          onError={() => setMissing(true)}
          className="max-h-[200px] max-w-full object-contain rounded bg-background"
        />
      )}
      <span className="flex min-w-0 items-center gap-2">
        <a
          href={downloadUrl}
          download
          className="inline-flex h-7 items-center gap-1 rounded border border-border bg-background px-2 text-xs text-foreground hover:bg-muted"
        >
          <Download className="h-3.5 w-3.5" />
          <span>DL</span>
        </a>
        <span className="min-w-0 break-all font-mono text-xs text-muted-foreground">
          {filePath}
        </span>
      </span>
    </span>
  );
}

function FilePathText({
  text,
  sessionId,
  compact = false,
}: {
  text: string;
  sessionId: string;
  compact?: boolean;
}) {
  return splitTextWithFilePaths(text).map((seg, i) =>
    seg.type === "file" ? (
      <FileLink
        // biome-ignore lint/suspicious/noArrayIndexKey: セグメント列は text から純粋導出され順序不変
        key={i}
        sessionId={sessionId}
        filePath={seg.value}
        compact={compact}
      />
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: 同上
      <span key={i}>{seg.value}</span>
    )
  );
}

function reactNodeToText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(reactNodeToText).join("");
  return "";
}

function createMarkdownComponents(sessionId: string): Components {
  return {
    img: ({ alt }) => (
      <span
        className="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
        title={m.chat.messages.externalImageBlocked}
      >
        <ImageOff aria-hidden="true" className="size-3.5 shrink-0" />
        {alt || m.chat.messages.image}
      </span>
    ),
    a: ({ href, children }) => {
      if (href?.startsWith(INTERNAL_FILE_LINK_SCHEME)) {
        return (
          <FileLink
            sessionId={sessionId}
            filePath={href.slice(INTERNAL_FILE_LINK_SCHEME.length)}
          />
        );
      }
      return (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    },
    pre: ({ children, node: _node, ...props }) => {
      // mermaid ブロックは MermaidBlock 自身が描画するので pre を被せない
      const child = Array.isArray(children) ? children[0] : children;
      const childProps =
        child && typeof child === "object" && "props" in child
          ? (
              child as {
                props?: { className?: string; children?: ReactNode };
              }
            ).props
          : undefined;
      if (isMermaidCodeClass(childProps?.className)) return <>{children}</>;
      // コピーするのは code の描画前の子 (生テキスト)。フェンス由来の末尾の
      // 改行 1 個だけ落とす (端末へ貼ると余分な Enter になるため)
      const code = reactNodeToText(childProps?.children).replace(/\n$/, "");
      return (
        <CodeBlock code={code} {...props}>
          {children}
        </CodeBlock>
      );
    },
    code: ({ className, children, node: _node, ...props }) => {
      if (isMermaidCodeClass(className)) {
        return <MermaidBlock code={reactNodeToText(children)} />;
      }
      return (
        <code className={className} {...props}>
          <FilePathText
            text={reactNodeToText(children)}
            sessionId={sessionId}
            compact
          />
        </code>
      );
    },
  };
}

function AssistantTextCard({
  text,
  sessionId,
}: {
  text: string;
  sessionId: string;
}) {
  const components = useMemo(
    () => createMarkdownComponents(sessionId),
    [sessionId]
  );
  return (
    <div className="px-4 py-2">
      <div className="md-prose text-[15px] text-foreground">
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkFilePaths]}
          urlTransform={MD_URL_TRANSFORM}
          components={components}
        >
          {text}
        </ReactMarkdown>
      </div>
    </div>
  );
}

/**
 * 会話の地図の上に出す、Claudeの最後の返答 (どれを出すかの決まりは last-reply.ts)。
 * 本文はチャットと同じ Markdown の描画にする。高さの上限とスクロールは className で呼び出し側が決める
 * (返答が長くても地図を画面から押し出さないため)。返答が替わったらスクロールを先頭へ戻す。
 * 親は端末の画面末尾が届くたびに描画し直すので、メモ化して Markdown の描画を巻き込まない
 */
export const LastReplyCard = memo(function LastReplyCard({
  reply,
  sessionId,
  className,
}: {
  reply: LastReply;
  sessionId: string;
  className?: string;
}) {
  return (
    <section
      key={reply.id}
      data-testid="last-reply"
      aria-label={m.chat.messages.lastReply}
      className={cn("overflow-y-auto", className)}
    >
      <div className="sticky top-0 z-10 bg-inherit px-4 pt-2 text-xs font-medium text-muted-foreground">
        {reply.endTurn
          ? m.chat.messages.lastReply
          : m.chat.messages.lastReplyInProgress}
      </div>
      <div className="mx-auto w-full max-w-[760px]">
        <AssistantTextCard text={reply.text} sessionId={sessionId} />
      </div>
    </section>
  );
});

/** /compact 実行で会話が要約されたことを示すセパレータ */
function CompactMarkerCard() {
  return (
    <div className="flex items-center gap-3 px-6 py-3 select-none">
      <div className="flex-1 border-t border-dashed border-border" />
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
        <Scissors aria-hidden="true" className="size-3" />
        {m.chat.messages.compacted}
      </span>
      <div className="flex-1 border-t border-dashed border-border" />
    </div>
  );
}

/**
 * プレーンテキスト中の URL をクリック可能なリンクにして描画する。
 * リンク方針は assistant markdown と揃える (http/https のみ・新規タブ・noopener)。
 */
function Linkify({ text }: { text: string }) {
  return splitTextWithUrls(text).map((seg, i) =>
    seg.type === "url" ? (
      <a
        // biome-ignore lint/suspicious/noArrayIndexKey: セグメント列は text から純粋導出され順序不変
        key={i}
        href={seg.value}
        target="_blank"
        rel="noopener noreferrer"
        className="break-all text-primary underline underline-offset-2"
      >
        {seg.value}
      </a>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: 同上
      <span key={i}>{seg.value}</span>
    )
  );
}

function AskUserQuestionResultCard({
  input,
  result,
  structuredResult,
  isError,
}: {
  input: Record<string, unknown>;
  result: string | undefined;
  structuredResult?: unknown;
  isError?: boolean;
}) {
  const questions =
    (input.questions as { question: string }[] | undefined) ?? [];
  // 回答の第一情報源は tool_result と同一レコードの toolUseResult
  // (構造化 JSON、自由入力の回答もそのまま入る)。取れない場合は
  // tool_result content の "Q"="A" テキストへフォールバックする。
  const answers = useMemo(() => {
    const map = new Map<string, string>();
    const structured = structuredResult as
      | { answers?: Record<string, unknown> }
      | undefined;
    if (
      structured &&
      typeof structured === "object" &&
      structured.answers &&
      typeof structured.answers === "object"
    ) {
      for (const [q, a] of Object.entries(structured.answers)) {
        if (typeof a === "string") map.set(q, a);
      }
      if (map.size > 0) return map;
    }
    if (!result) return map;
    const re = /"([^"]+)"="([^"]+)"/g;
    let m: RegExpExecArray | null;
    m = re.exec(result);
    while (m !== null) {
      map.set(m[1], m[2]);
      m = re.exec(result);
    }
    return map;
  }, [result, structuredResult]);
  const isDecline =
    isError === true || (result?.includes("User declined") ?? false);

  return (
    <div className="px-4 py-2.5">
      <div className="mb-1.5 flex items-center gap-1.5 text-sm text-muted-foreground">
        <CircleQuestionMark aria-hidden="true" className="size-4 shrink-0" />
        <span className="font-medium">
          {result
            ? isDecline
              ? m.chat.messages.questionCancelled
              : m.chat.messages.questionAnswered
            : "AskUserQuestion"}
        </span>
      </div>
      <div className="space-y-1 text-[15px]">
        {questions.map((q, i) => {
          const answer = answers.get(q.question);
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: 質問文だけでは重複時に key が衝突するため
              key={`${i}-${q.question}`}
              className="flex gap-1.5 items-start"
            >
              <span className="text-muted-foreground shrink-0">·</span>
              <div className="min-w-0 flex-1">
                <span className="text-foreground">
                  <Linkify text={q.question} />
                </span>
                {answer && (
                  <>
                    <span className="text-muted-foreground"> → </span>
                    <span className="font-medium text-primary">
                      <Linkify text={answer} />
                    </span>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 入力引数から1行サマリを取る: file_path / command / pattern / urlなど、最初に見つかった "らしい" 値 */
function summarizeToolInput(input: Record<string, unknown>): string {
  const keys = [
    "file_path",
    "command",
    "pattern",
    "query",
    "url",
    "path",
    "description",
    "prompt",
  ];
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string" && v.length > 0) {
      return v.length > 100 ? `${v.slice(0, 100)}…` : v;
    }
  }
  return "";
}

/** ツール呼び出し1件の1行表示 (ツール名 + 引数の要約) */
function ToolCallRow({
  tool,
  input,
  running = false,
}: {
  tool: string;
  input: Record<string, unknown>;
  /** 折りたたんだまとまりの下に出す「実行中の最新の1件」か */
  running?: boolean;
}) {
  const summary = useMemo(() => summarizeToolInput(input), [input]);
  return (
    <div className="inline-flex max-w-full items-center gap-2 text-xs text-muted-foreground">
      <Wrench
        aria-hidden="true"
        className={`size-3.5 shrink-0 ${running ? "text-status-busy" : "opacity-60"}`}
      />
      {running && <span className="sr-only">{m.chat.messages.running}</span>}
      <span className="shrink-0 font-medium text-foreground">{tool}</span>
      {summary && (
        <span className="min-w-0 truncate font-mono opacity-70">{summary}</span>
      )}
    </div>
  );
}

function ToolCallCard({
  tool,
  input,
  result,
  structuredResult,
  isError,
}: {
  tool: string;
  input: Record<string, unknown>;
  result: string | undefined;
  structuredResult?: unknown;
  isError?: boolean;
}) {
  // AskUserQuestion は専用レンダリング
  if (tool === "AskUserQuestion") {
    return (
      <AskUserQuestionResultCard
        input={input}
        result={result}
        structuredResult={structuredResult}
        isError={isError}
      />
    );
  }

  return (
    <div className="px-4 py-1">
      <ToolCallRow tool={tool} input={input} />
    </div>
  );
}

/** 完了通知の `<status>` を短い日本語にする。知らない値はそのまま出す */
function systemNoteStatusLabel(status: string | undefined): string | null {
  if (!status) return null;
  if (status === "completed") return m.chat.messages.statusCompleted;
  if (status === "failed") return m.chat.messages.statusFailed;
  if (status === "killed") return m.chat.messages.statusKilled;
  return status;
}

/**
 * 人が書いていない user 行 (バックグラウンド作業の完了通知・isMeta の行)。
 * 発言の吹き出しにすると会話の流れを乱すので、「作業N件」と同じ見た目の
 * 折りたたみにして、閉じている間は要約 1 行だけを出す
 */
function SystemNoteCard({
  source,
  summary,
  status,
  text,
}: {
  source: "task-notification" | "meta";
  summary: string;
  status?: string;
  text: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const statusLabel = systemNoteStatusLabel(status);
  const label =
    source === "task-notification"
      ? m.chat.messages.taskNotification
      : m.chat.messages.system;
  return (
    <div className="px-4 py-1.5">
      <button
        type="button"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
        className="inline-flex h-9 max-w-full items-center gap-2 rounded-sm border border-border bg-transparent pr-3 pl-2.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground"
      >
        <Chevron aria-hidden="true" className="size-4 shrink-0" />
        <Bell aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
        <span className="shrink-0 font-semibold text-foreground">{label}</span>
        {statusLabel && (
          <span
            className={`shrink-0 ${status === "failed" ? "text-destructive" : ""}`}
          >
            {statusLabel}
          </span>
        )}
        <span className="min-w-0 truncate">{summary}</span>
      </button>
      {expanded && (
        <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words border-l-2 border-border pl-3 font-mono text-xs text-muted-foreground">
          {text}
        </pre>
      )}
    </div>
  );
}

/**
 * sidechainの外で連続するツール呼び出しの折りたたみ表示 (「作業N件」)。
 * 閉じているときは、実行中のまとまりに限りrunningのうち最新の1件を下に出す
 */
function ToolGroupCard({
  calls,
  latestRunning,
  expanded,
  onToggle,
  surfaceClassName,
}: {
  calls: ToolCallEvent[];
  latestRunning: ToolCallEvent | null;
  expanded: boolean;
  onToggle: () => void;
  /** 要約ボタンの背景。周りの面から1段ずらす */
  surfaceClassName: string;
}) {
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <div className="px-4 py-1.5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className={`inline-flex h-9 max-w-full items-center gap-2 rounded-sm border border-border pr-3 pl-2.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground ${surfaceClassName}`}
      >
        <Chevron aria-hidden="true" className="size-4 shrink-0" />
        <span className="font-semibold text-foreground">
          {m.chat.messages.toolCalls(calls.length)}
        </span>
      </button>
      {expanded ? (
        <div className="mt-1 border-l-2 border-border pl-3">
          {calls.map(call => (
            <div key={call.id} className="py-0.5">
              <ToolCallRow
                tool={call.tool}
                input={call.input}
                running={call.status === "running"}
              />
            </div>
          ))}
        </div>
      ) : (
        latestRunning && (
          <div className="mt-1 pl-1">
            <ToolCallRow
              tool={latestRunning.tool}
              input={latestRunning.input}
              running
            />
          </div>
        )
      )}
    </div>
  );
}

/**
 * AWAITING フォールバックのミニ操作パッド。
 *
 * hook 未注入セッション (質問で端末が開かない) や permission prompt で、
 * ターミナルを開かずに確認 UI を操作する。確認 UI の生テキスト表示 +
 * キーパッド (数字ジャンプ/トグル・矢印・Space・Enter・Esc) +
 * 自由入力 (Type something 用 literal 送信)。
 * 画面の構造はパースしない: ユーザーが生テキストを読んでキーを選ぶ。
 */
function AwaitingPad({
  socket,
  sessionId,
  awaitingText,
  onSendKey,
}: {
  socket: TypedSocket | null;
  sessionId: string;
  awaitingText?: string;
  onSendKey: (key: SpecialKey) => void;
}) {
  const [freeText, setFreeText] = useState("");

  const submitFreeText = () => {
    const value = freeText;
    if (!value.trim() || !socket) return;
    // 「Type something」行にフォーカスした状態 (数字キーでジャンプ済み) で
    // literal 送信 → Enter で確定する。C-u は送らない (選択 UI 上の
    // 不要な端末操作になるため)。チャット入力欄の session:send を使わない
    // のも同じ理由 (C-u + 即 Enter が確認 UI を誤操作する)
    socket.emit("session:send-literal", { sessionId, text: value });
    setTimeout(() => onSendKey("Enter"), 250);
    setFreeText("");
  };

  const keyBtn = (label: string, key: SpecialKey, title: string) => (
    <button
      key={label}
      type="button"
      onClick={() => onSendKey(key)}
      className="rounded-sm border border-border bg-background px-2 py-0.5 font-mono text-xs transition-colors hover:bg-muted"
      title={title}
    >
      {label}
    </button>
  );

  return (
    <div className="min-h-0 overflow-y-auto rounded-lg border border-border bg-card px-4 pt-3.5 pb-3 shadow-card">
      <div className="flex min-w-0 items-center gap-2">
        <StatusChip statusKey="AWAITING" />
        <span className="min-w-0 text-[13px] font-semibold text-foreground">
          {m.chat.awaiting.title}
        </span>
      </div>
      {awaitingText && (
        <pre className="mt-2 overflow-x-auto whitespace-pre rounded-sm border border-border bg-muted/50 px-2.5 py-2 font-mono text-[11px] leading-[1.5] text-foreground/80">
          {awaitingText}
        </pre>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1">
        {(["1", "2", "3", "4", "5", "6"] as const).map(d =>
          keyBtn(d, d, m.chat.awaiting.sendDigit(d))
        )}
        <span className="w-2" />
        {keyBtn("↑", "Up", m.chat.awaiting.focusUp)}
        {keyBtn("↓", "Down", m.chat.awaiting.focusDown)}
        {keyBtn("→", "Right", m.chat.awaiting.nextTab)}
        {keyBtn("Space", "Space", m.chat.awaiting.toggleCheck)}
        {keyBtn("Enter", "Enter", m.chat.awaiting.selectFocused)}
        {keyBtn("Esc", "Escape", m.common.cancel)}
      </div>
      <div className="mt-2 flex items-center gap-2 rounded-lg border border-border bg-background py-1 pr-1 pl-3 focus-within:border-primary">
        <input
          type="text"
          value={freeText}
          onChange={e => setFreeText(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submitFreeText();
            }
          }}
          aria-label={m.chat.awaiting.freeText}
          placeholder={m.chat.awaiting.freeTextPlaceholder}
          className="min-w-0 flex-1 bg-transparent py-0.5 text-[13px] placeholder:text-muted-foreground focus:outline-none"
        />
        <button
          type="button"
          onClick={submitFreeText}
          disabled={!freeText.trim()}
          className="shrink-0 rounded-md bg-primary px-3 py-1 text-xs font-semibold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-30"
        >
          {m.chat.awaiting.submitFreeText}
        </button>
      </div>
    </div>
  );
}

/**
 * subagent (isSidechain) の連続イベントを 1 ブロックに集約した折りたたみ表示。
 * 大量のツール呼び出しがメイン会話を埋めないようにする。
 */
function SidechainGroupCard({
  events,
  sessionId,
}: {
  events: JsonlParsedEvent[];
  sessionId: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <div className="px-4 py-1">
      <button
        type="button"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <Chevron aria-hidden="true" className="size-3.5 shrink-0" />
        <Bot aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{m.chat.messages.subagent(events.length)}</span>
      </button>
      {expanded && (
        <div className="mt-1 border-l-2 border-border pl-2 opacity-80">
          {events.map(ev => (
            <EventCard key={ev.id} event={ev} sessionId={sessionId} />
          ))}
        </div>
      )}
    </div>
  );
}

function EventCard({
  event,
  sessionId,
}: {
  event: JsonlParsedEvent;
  sessionId: string;
}) {
  switch (event.kind) {
    case "user-input":
      return <UserInputCard text={event.text} />;
    case "system-note":
      return (
        <SystemNoteCard
          source={event.source}
          summary={event.summary}
          status={event.status}
          text={event.text}
        />
      );
    case "slash-command":
      return <SlashCommandCard name={event.name} args={event.args} />;
    case "assistant-text":
      return <AssistantTextCard text={event.text} sessionId={sessionId} />;
    case "compact-marker":
      return <CompactMarkerCard />;
    case "tool-call":
      // 回答待ちの AskUserQuestion は端末で答えるので、履歴側には出さない。
      // tool_result が来て done になったら回答済みカードとして表示する
      if (
        event.tool === "AskUserQuestion" &&
        event.status === "running" &&
        event.isSidechain !== true
      ) {
        return null;
      }
      return (
        <ToolCallCard
          tool={event.tool}
          input={event.input}
          result={event.result}
          structuredResult={event.structuredResult}
          isError={event.isError}
        />
      );
    case "thinking":
      return null;
    default:
      return null;
  }
}

/** 送信してからJSONLに現れるまでのあいだ出す吹き出し */
interface PendingMessage {
  id: string;
  text: string;
  sentAt: number;
}

/**
 * 会話の列 (履歴のカード・ローカルのスラッシュコマンド・送信中の吹き出し)。
 * 本体は端末の画面末尾が届くたびに描画し直すので、メモ化して切り離す。
 * propsは、会話の中身が変わったときだけ同一性が変わるものに限ること
 */
const ChatEventList = memo(function ChatEventList({
  hasEvents,
  renderItems,
  localSlashCommands,
  pending,
  hasMore,
  sessionId,
  expandedToolGroups,
  onToggleToolGroup,
  toolGroupSurfaceClassName,
}: {
  /** JSONLのイベントが1件でもあるか (まとまりにならないイベントだけのときも true) */
  hasEvents: boolean;
  renderItems: ReturnType<typeof groupToolCalls>;
  localSlashCommands: LocalSlashCommand[];
  pending: PendingMessage[];
  hasMore: boolean;
  sessionId: string;
  expandedToolGroups: ReadonlySet<string>;
  onToggleToolGroup: (id: string) => void;
  toolGroupSurfaceClassName: string;
}) {
  if (!hasEvents && pending.length === 0 && localSlashCommands.length === 0) {
    return (
      <div className="pt-8 text-center text-sm text-muted-foreground">
        {m.chat.messages.noHistory}
      </div>
    );
  }
  return (
    <>
      {hasMore && (
        <div className="flex justify-center py-2 text-sm text-muted-foreground">
          {m.common.loading}
        </div>
      )}
      {renderItems.map(item => {
        if (item.kind === "sidechain") {
          return (
            <SidechainGroupCard
              key={item.id}
              events={item.events}
              sessionId={sessionId}
            />
          );
        }
        if (item.kind === "tool-group") {
          return (
            <ToolGroupCard
              key={item.id}
              calls={item.calls}
              latestRunning={item.latestRunning}
              expanded={expandedToolGroups.has(item.id)}
              onToggle={() => onToggleToolGroup(item.id)}
              surfaceClassName={toolGroupSurfaceClassName}
            />
          );
        }
        return (
          <EventCard
            key={item.event.id}
            event={item.event}
            sessionId={sessionId}
          />
        );
      })}
      {localSlashCommands.map(c => (
        <SlashCommandCard key={c.id} name={c.name} args={c.args} />
      ))}
      {pending.map(p => (
        <PendingMessageCard key={p.id} text={p.text} />
      ))}
    </>
  );
});

/**
 * 要素の高さ (px) をResizeObserverで追う。enabledがfalseの間は0。
 * ResizeObserverの無い環境 (jsdom等) では最初の1回だけ測る
 */
function useElementHeight(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean
): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) {
      setHeight(0);
      return;
    }
    const measure = () => setHeight(el.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, enabled]);
  return height;
}

// ===== 本体 =====

export function SplitChatPane({
  socket,
  session,
  isActive,
  bridgeStatus,
  awaitingText,
  liveTail,
  planLimits,
  onOpenTerminal,
  onSendMessage,
  onSendKey,
  onUploadFile,
  layout = "pane",
  composerAccessory,
  onActiveAuqChange,
  onEventsChange,
  hideLog = false,
  logReplacement,
  ref,
}: SplitChatPaneProps) {
  const [inputValue, setInputValue] = useState("");

  // JSONL: 会話の構造化履歴 (markdown レンダリング用)。アクティブ時のみ購読
  const { events, loadMore, hasMore, hasSnapshot, contextUsage } =
    useSessionJsonl(socket, isActive ? session.id : null);

  // Claude 処理中に送ったメッセージを即時表示するための pending state。
  // JSONL に同じテキストの user-input が現れたら自動で消える。
  const [pending, setPending] = useState<PendingMessage[]>([]);

  // events 更新のたびに pending を整理: マッチしたものを除去。ロジックは
  // テスト容易性のため reconcilePending に純粋関数として切り出してある。
  // 状態が変わったときも整理し直す。送信が届かず JSONL に何も来ない場合でも、
  // 時間の規則で古い吹き出し (と作業中の表示) を片付けられるようにするため
  // biome-ignore lint/correctness/useExhaustiveDependencies(bridgeStatus): 状態の遷移のたびに時間の規則を再評価するための意図的な依存
  useEffect(() => {
    setPending(prev => reconcilePending(prev, events, Date.now()));
  }, [events, bridgeStatus]);

  // built-in slash command (/compact, /clear 等) は JSONL に user-input として
  // 記録されないため、ローカルで永続的に表示する slash-command イベントを保持する。
  const [localSlashCommands, setLocalSlashCommands] = useState<
    LocalSlashCommand[]
  >([]);

  // 消費済みの記録イベント id。events は更新のたびに全履歴を突き合わせ直すので、
  // 1 回の呼び出しの中だけで 1 対 1 を守っても、次の呼び出しで同じ記録が
  // 再利用されてしまう。呼び出しをまたいで覚えるために ref で持ち回る
  const consumedSlashEventIdsRef = useRef<ReadonlySet<string>>(new Set());

  // /clear のように JSONL へ slash-command として記録されるコマンドは、記録が
  // 現れた時点でローカルのカードを消さないと同じコマンドが 2 枚並ぶ。
  // ロジックは reconcilePending と同様に純粋関数へ切り出してある
  useEffect(() => {
    const result = reconcileLocalSlash(
      localSlashCommands,
      events,
      consumedSlashEventIdsRef.current
    );
    consumedSlashEventIdsRef.current = result.consumedEventIds;
    if (result.local !== localSlashCommands)
      setLocalSlashCommands(result.local);
  }, [events, localSlashCommands]);

  // biome-ignore lint/correctness/useExhaustiveDependencies(session.id): セッション切替を検知して pending を破棄するための意図的な依存
  useEffect(() => {
    setPending([]);
    setLocalSlashCommands([]);
    consumedSlashEventIdsRef.current = new Set();
  }, [session.id]);

  // ===== Slash command 補完 =====
  const { commands: slashCommands } = useSlashCommands(
    socket,
    isActive ? session.id : null
  );
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const filteredSlashCommands = useMemo(() => {
    if (!slashOpen) return [];
    const q = inputValue.trim().toLowerCase();
    if (!q.startsWith("/")) return [];
    return slashCommands
      .filter(c => c.name.toLowerCase().startsWith(q))
      .slice(0, 8);
  }, [slashOpen, slashCommands, inputValue]);

  useEffect(() => {
    const firstLine = inputValue.split("\n")[0] ?? "";
    const shouldOpen = firstLine.startsWith("/");
    setSlashOpen(shouldOpen);
    if (shouldOpen) setSlashIndex(0);
  }, [inputValue]);

  // ===== リポジトリメンションの補完 (lib/repo-mention.ts) =====
  const { candidates: repoMentions, refresh: refreshRepoMentions } =
    useRepoMentions(socket, isActive);
  // カーソルの位置。打ちかけのメンションは、入力値とカーソルの位置から毎回導く
  const [caret, setCaret] = useState(0);
  const activeMention = useMemo(
    () => findRepoMentionAtCaret(inputValue, caret),
    [inputValue, caret]
  );
  const mentionStart = activeMention?.start ?? null;
  // Esc で閉じた補完は、その `@` を打ち直すまで開かない
  const [dismissedMentionStart, setDismissedMentionStart] = useState<
    number | null
  >(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const filteredRepoMentions = useMemo(
    () =>
      activeMention && activeMention.start !== dismissedMentionStart
        ? filterRepoMentionCandidates(repoMentions, activeMention.query)
        : [],
    [activeMention, dismissedMentionStart, repoMentions]
  );
  const mentionOpen = filteredRepoMentions.length > 0;
  const mentionQuery = activeMention?.query ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies(mentionQuery): 打った文字が変わるたびに先頭の候補へ戻すための意図的な依存
  useEffect(() => {
    setMentionIndex(0);
  }, [mentionQuery]);
  useEffect(() => {
    if (mentionStart === null) {
      setDismissedMentionStart(null);
      return;
    }
    // `@` を打った時点で候補を取り直す (あとから clone したリポジトリを出すため)
    refreshRepoMentions();
  }, [mentionStart, refreshRepoMentions]);
  // 補完を確定したあとのカーソルの位置。入力値が描画に反映されてから当てる
  const pendingCaretRef = useRef<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies(inputValue): 入力値が DOM に反映された直後に走らせるための意図的な依存
  useLayoutEffect(() => {
    const next = pendingCaretRef.current;
    if (next === null) return;
    pendingCaretRef.current = null;
    inputRef.current?.setSelectionRange(next, next);
    setCaret(next);
  }, [inputValue]);
  const applyMention = (candidate: RepoMentionCandidate) => {
    if (!activeMention) return;
    const next = applyRepoMention(inputValue, activeMention, caret, candidate);
    pendingCaretRef.current = next.caret;
    setInputValue(next.value);
  };

  // 次の一手。答えたら JSONL に発言が出る前でも消す (同じものを二度送らせない)。
  // built-in のスラッシュコマンドは JSONL に発言として残らないので、送った時点で
  // そのとき出ていた選択肢を答え済みにする。あとから届く別の next_actions はまた出る
  const nextActions = useMemo(() => pendingNextActions(events), [events]);
  const [answeredNextActionsId, setAnsweredNextActionsId] = useState<
    string | null
  >(null);
  const nextActionsIdRef = useRef<string | null>(null);
  nextActionsIdRef.current = nextActions?.toolUseId ?? null;

  const appendLocalSlashCommand = useCallback((name: string, args?: string) => {
    setAnsweredNextActionsId(nextActionsIdRef.current);
    setLocalSlashCommands(prev => [
      ...prev,
      {
        id: `lsc:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
        name,
        args,
        sentAt: Date.now(),
      },
    ]);
  }, []);

  // 回答待ちの AskUserQuestion。始まりも終わりもサーバーが決めて session:auq で送るので、
  // 受けた値をそのまま映す (auq-hook-bridge.ts)。回答は端末で行い、このペインは
  // 回答待ちを親へ知らせるだけで、カードは出さない
  const [activeAuq, setActiveAuq] = useState<ActiveAuq | null>(null);

  useEffect(() => {
    // 表示中でない間は受けない。購読をやめる直前に届いた質問を持つと、表示し直した
    // ときに (その間に答えられていても) サーバーの今の値より先に端末を開いてしまう
    if (!socket || !isActive) return;
    const handler = (data: {
      sessionId: string;
      auq: { id: string; questions: unknown } | null;
    }) => {
      if (data.sessionId !== session.id) return;
      const questions = data.auq
        ? parseAuqInput({ questions: data.auq.questions })
        : null;
      setActiveAuq(
        data.auq && questions ? { toolUseId: data.auq.id, questions } : null
      );
    };
    socket.on("session:auq", handler);
    return () => {
      socket.off("session:auq", handler);
    };
  }, [socket, session.id, isActive]);

  // 購読していない間 (表示中でないペイン) は session:auq が届かず、持っている値は古くなる。
  // セッションを替えたときと表示が切り替わったときに捨て、購読し直してサーバーが送る値を待つ
  // biome-ignore lint/correctness/useExhaustiveDependencies(session.id): セッション切替を検知して回答待ちを破棄するための意図的な依存
  // biome-ignore lint/correctness/useExhaustiveDependencies(isActive): 表示の切り替えで回答待ちを破棄するための意図的な依存
  useEffect(() => {
    setActiveAuq(null);
  }, [session.id, isActive]);

  // 質問が端末に出ている間は、入力欄からは送らない。送ると文字が質問の画面に入り、Enter で
  // 選択中の選択肢 (1 番) が選ばれてしまう。入力欄の文は残し、端末を開いて答えてもらう。
  // 送らなかったら true を返す
  const holdWhileAuq = useCallback((): boolean => {
    if (!activeAuq) return false;
    toast.info(m.chat.composer.answerQuestionInTerminal);
    onOpenTerminal?.();
    return true;
  }, [activeAuq, onOpenTerminal]);

  const applySlashCommand = useCallback(
    (cmd: SlashCommandInfo) => {
      setSlashOpen(false);
      if (cmd.source === "built-in") {
        if (holdWhileAuq()) return;
        onSendMessage(cmd.name);
        appendLocalSlashCommand(cmd.name);
        setInputValue("");
        return;
      }
      setInputValue(prev => {
        const lines = prev.split("\n");
        lines[0] = `${cmd.name} `;
        return lines.join("\n");
      });
    },
    [onSendMessage, appendLocalSlashCommand, holdWhileAuq]
  );

  // 入力値が built-in slash command と一致するか判定する
  const matchBuiltInSlashCommand = useCallback(
    (value: string): { name: string; args?: string } | null => {
      const firstLine = value.split("\n")[0]?.trim() ?? "";
      if (!firstLine.startsWith("/")) return null;
      const [head, ...rest] = firstLine.split(/\s+/);
      const cmd = slashCommands.find(
        c => c.source === "built-in" && c.name === head
      );
      if (!cmd) return null;
      const args = rest.join(" ").trim();
      return { name: cmd.name, args: args || undefined };
    },
    [slashCommands]
  );

  // 回答待ちを親へ知らせる (端末を開くのと、モバイルの状態の帯と音声モードが使う)
  const hasActiveAuq = activeAuq !== null;
  const workingLabel = workingIndicatorLabel(
    bridgeStatus,
    pending.length > 0,
    hasActiveAuq
  );
  useEffect(() => {
    onActiveAuqChange?.(activeAuq);
  }, [activeAuq, onActiveAuqChange]);

  // 音声モードがターンの終わりを拾う。購読は増やさず、この列を渡す
  useEffect(() => {
    onEventsChange?.(events, hasSnapshot);
  }, [events, hasSnapshot, onEventsChange]);

  // 連続するsubagentイベントと、sidechainの外で連続するツール呼び出しを
  // それぞれ折りたたみのまとまりへ
  const renderItems = useMemo(
    () => groupToolCalls(groupSidechain(events)),
    [events]
  );

  // 「作業N件」の展開状態 (まとまりのidの集合)。カード内のstateにしないのは、
  // 非表示 (isActive=false) の間はuseSessionJsonlがeventsを空にしてカードが
  // アンマウントされるため。本体に持てばセッションを切り替えて戻っても開いたまま残る
  const [expandedToolGroups, setExpandedToolGroups] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const toggleToolGroup = useCallback((id: string) => {
    setExpandedToolGroups(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies(session.id): セッション切替を検知して展開状態を破棄するための意図的な依存
  useEffect(() => {
    setExpandedToolGroups(new Set());
  }, [session.id]);

  // 入力欄。会話エリアのクリックでここにフォーカスを移す
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 分岐TODOなどから置かれた下書きを、自分のworktreeの分だけ受け取る (マウント時と通知時)。
  // 空なら置き換え、書きかけがあれば空行を挟んで後ろに足す。送信はしない
  const draftWorktreePath = session.worktreePath;
  useEffect(() => {
    const receive = () => {
      const draft = takeChatDraft(draftWorktreePath);
      if (draft === null) return;
      setInputValue(prev => (prev === "" ? draft : `${prev}\n\n${draft}`));
      inputRef.current?.focus();
      // 呼び出し側は下書きを置いてから、このセッションを選ぶ・会話モードへ切り替える。
      // 見えていない間の focus は効かないので、切り替えを描画したあとにもう一度置く
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    receive();
    return subscribeChatDraft(receive);
  }, [draftWorktreePath]);

  // ===== スクロール追従 + 上端で過去読み込み =====
  const jsonlScrollRef = useRef<HTMLDivElement>(null);
  // モバイルの浮かぶバー (と上に積んだカード) の高さ。本文の下端の余白に使う
  const isMobile = layout === "mobile";
  const floatingStackRef = useRef<HTMLDivElement>(null);
  const floatingStackHeight = useElementHeight(floatingStackRef, isMobile);
  const bottomReserve = isMobile
    ? floatingBarReserve(floatingStackHeight)
    : undefined;
  const [isNearBottom, setIsNearBottom] = useState(true);
  // 帯はスクロール領域の外にあるので、画面末尾の中身が替わっても会話の高さは変わらない。
  // スクロール領域の高さが変わるのは、帯そのものの高さが変わるとき
  // (画面末尾が届いた / 届かなくなった) だけ
  const terminalStripLines = !onOpenTerminal
    ? 0
    : liveTail
      ? TERMINAL_STRIP_LINES
      : 1;
  // 「過去読み込み中」を ref で持つ。同じスクロールイベントで多重発火させないため
  const loadingMoreRef = useRef(false);
  // 過去読み込み発火時の scrollHeight / scrollTop。受信後に新しい高さとの差を
  // 足してスクロール位置を視覚的に固定する
  const prevScrollMetricsRef = useRef<{ height: number; top: number } | null>(
    null
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies(events): イベント追加 (高さ変化) のたびに末尾追従スクロールを再実行するための意図的な依存
  // biome-ignore lint/correctness/useExhaustiveDependencies(expandedToolGroups): 「作業N件」の開閉 (高さ変化) のたびに末尾追従スクロールを再実行するための意図的な依存
  // biome-ignore lint/correctness/useExhaustiveDependencies(floatingStackHeight): モバイルで入力欄が伸びて本文の下端の余白が増えるたびに末尾追従スクロールを再実行するための意図的な依存
  // biome-ignore lint/correctness/useExhaustiveDependencies(workingLabel): 作業中の表示が出入りする (高さ変化) たびに末尾追従スクロールを再実行するための意図的な依存
  // biome-ignore lint/correctness/useExhaustiveDependencies(terminalStripLines): 帯の高さが変わる (スクロール領域の高さが変わる) たびに末尾追従スクロールを再実行するための意図的な依存
  useEffect(() => {
    const el = jsonlScrollRef.current;
    if (!el) return;
    // 過去読み込み直後はスクロール位置を保存値 + 高さ差分に補正 (視覚的に固定)
    if (prevScrollMetricsRef.current) {
      const { height, top } = prevScrollMetricsRef.current;
      const diff = el.scrollHeight - height;
      el.scrollTop = top + diff;
      prevScrollMetricsRef.current = null;
      loadingMoreRef.current = false;
      return;
    }
    if (isNearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    events,
    isNearBottom,
    expandedToolGroups,
    floatingStackHeight,
    workingLabel,
    terminalStripLines,
  ]);

  // 「下までジャンプ」ボタン用。一気に末尾へ飛ばす副作用ハンドラ。
  // isNearBottom も true にしておくことで以降の自動追従も復活する。
  const scrollToBottom = useCallback(() => {
    const el = jsonlScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setIsNearBottom(true);
  }, []);

  // 会話エリアのクリックで入力欄にフォーカスする。ただし
  //  - テキスト選択中 (ドラッグでコピー等) はフォーカスを奪わない
  //  - ボタン / リンク / 入力など操作要素のクリックは本来の挙動を優先する
  // (AskUserQuestion の選択肢ボタン、ファイルリンク、「最新へ」ボタン等)
  const handleConversationClick = useCallback((e: React.MouseEvent) => {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    // e.target は Node 型保証がない (closest 非存在で例外になり得る) ため
    // Element であることを実行時に確認してから扱う
    const target = e.target;
    if (!(target instanceof Element)) return;
    // 操作要素・フォーカス可能要素のクリックは本来の挙動を優先する。
    // contenteditable は属性値 ("" / true / plaintext-only) を問わず拾う
    if (
      target.closest(
        "button, a, input, textarea, select, [role='button'], [role='link'], [tabindex], [contenteditable]"
      )
    ) {
      return;
    }
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const el = jsonlScrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      setIsNearBottom(distance < 100);
      // 上端に近づいたら過去履歴を自動ロード
      if (
        el.scrollTop < 200 &&
        hasMore &&
        !loadingMoreRef.current &&
        events.length > 0
      ) {
        loadingMoreRef.current = true;
        prevScrollMetricsRef.current = {
          height: el.scrollHeight,
          top: el.scrollTop,
        };
        loadMore();
      }
    };
    onScroll();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [hasMore, loadMore, events.length]);

  // ===== 送信 =====
  // 直近に送信したテキストを保持する。Esc 押下時に Claude Code 本体と同じく
  // 「中断 + 入力欄に直前のテキストを復元」を再現するため。
  // 復元したら ref をクリアし、次の submit で上書きされる。
  const lastSubmittedRef = useRef<string>("");
  // 直近に送った本文 (メンションを絶対パスへ置き換えたあと)。Esc で送信中の吹き出しを消すときに
  // 照合する。候補は送ったあとに変わりうるので、置き換えをやり直さずに送った時点の文を持つ
  const lastSentRef = useRef<string>("");

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    submitText(inputValue.trim());
  };

  // 入力欄の左のボタン。入力欄の文があれば、それを対象にして送る
  const sendQuickAction = (action: ChatQuickAction) => {
    submitText(buildChatQuickActionMessage(action, inputValue));
  };

  const pickNextAction = (toolUseId: string, action: NextAction) => {
    setAnsweredNextActionsId(toolUseId);
    // 入力欄に書きかけの文があれば残す
    submitText(action.prompt, { keepDraft: true });
  };

  const submitText = (value: string, options?: { keepDraft?: boolean }) => {
    if (!value) return;
    if (holdWhileAuq()) return;
    // Esc で入力欄へ戻すのは、書いたままの文 (`@名前`)。送るのは絶対パスへ置き換えた文
    lastSubmittedRef.current = value;
    const sent = expandRepoMentions(value, repoMentions);
    lastSentRef.current = sent;
    onSendMessage(sent);
    // built-in slash command (/compact, /clear 等) は JSONL に user-input として
    // 記録されないため、pending bubble だと永遠に spinner が残る。
    // 代わりにローカル slash-command カードを即時追加する。
    const builtIn = matchBuiltInSlashCommand(value);
    if (builtIn) {
      appendLocalSlashCommand(builtIn.name, builtIn.args);
    } else {
      setPending(prev => [
        ...prev,
        {
          id: `p:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
          text: sent,
          sentAt: Date.now(),
        },
      ]);
    }
    if (!options?.keepDraft) setInputValue("");
  };

  // ===== ファイルアップロード =====
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const recentUploadsRef = useRef<Map<string, number>>(new Map());

  const uploadAndAppend = useCallback(
    async (files: File[]) => {
      if (!onUploadFile || files.length === 0) return;
      const now = Date.now();
      const DEDUP_MS = 5000;
      const dedup: File[] = [];
      for (const [k, ts] of recentUploadsRef.current) {
        if (now - ts > 60_000) recentUploadsRef.current.delete(k);
      }
      for (const f of files) {
        const key = `${f.name}|${f.size}|${f.type}|${f.lastModified}`;
        const last = recentUploadsRef.current.get(key) ?? 0;
        if (now - last < DEDUP_MS) continue;
        recentUploadsRef.current.set(key, now);
        dedup.push(f);
      }
      if (dedup.length === 0) return;
      setUploadingCount(c => c + dedup.length);
      try {
        for (const file of dedup) {
          const v = validateFile(file);
          if (!v.ok) {
            toast.error(v.reason ?? m.chat.composer.unsupportedFile(file.name));
            continue;
          }
          try {
            const { base64, mimeType, filename } = await fileToBase64(file);
            const res = await onUploadFile({
              base64Data: base64,
              mimeType,
              originalFilename: filename,
            });
            setInputValue(prev => {
              const ref = `@${res.path}`;
              if (prev.includes(ref)) return prev;
              return prev.length === 0 || /\s$/.test(prev)
                ? `${prev}${ref} `
                : `${prev} ${ref} `;
            });
          } catch (err) {
            toast.error(
              m.chat.composer.uploadFailed(
                file.name,
                err instanceof Error ? err.message : String(err)
              )
            );
          }
        }
      } finally {
        setUploadingCount(c => Math.max(0, c - dedup.length));
      }
    },
    [onUploadFile]
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!onUploadFile) return;
      const collected: File[] = [];
      const seen = new Set<string>();
      const push = (f: File | null) => {
        if (!f) return;
        const key = `${f.name}|${f.size}|${f.type}`;
        if (seen.has(key)) return;
        seen.add(key);
        collected.push(f);
      };
      for (const f of Array.from(e.clipboardData.files)) push(f);
      for (const item of Array.from(e.clipboardData.items)) {
        if (item.kind === "file") push(item.getAsFile());
      }
      if (collected.length === 0) return;
      e.preventDefault();
      uploadAndAppend(collected);
    },
    [onUploadFile, uploadAndAppend]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      if (!onUploadFile) return;
      const files = Array.from(e.dataTransfer.files);
      if (files.length > 0) uploadAndAppend(files);
    },
    [onUploadFile, uploadAndAppend]
  );

  // クリップボードから画像を読み取る。ボタンを押した時点でバーは閉じているので、
  // 空振りと失敗はトーストで知らせる (端末側の TerminalPane と同じ作法)
  const pasteImageFromClipboard = useCallback(async () => {
    if (!onUploadFile) return;
    try {
      const files = await readClipboardImages();
      if (files.length === 0) {
        toast.info(m.chat.composer.clipboardNoImage);
        return;
      }
      await uploadAndAppend(files);
    } catch (err) {
      console.error("Failed to read clipboard:", err);
      toast.error(m.chat.composer.clipboardReadFailed);
    }
  }, [onUploadFile, uploadAndAppend]);

  useImperativeHandle(ref, () => ({
    openFilePicker: () => {
      fileInputRef.current?.click();
    },
    pasteImage: () => {
      pasteImageFromClipboard();
    },
  }));

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // リポジトリメンションの補完が出ている間は、選択と確定と Esc をそちらで受ける
    if (mentionOpen && !e.nativeEvent.isComposing) {
      const count = filteredRepoMentions.length;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex(i => (i + 1) % count);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex(i => (i - 1 + count) % count);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        const target = filteredRepoMentions[mentionIndex];
        if (target) applyMention(target);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedMentionStart(mentionStart);
        return;
      }
    }
    if (!mentionOpen && slashOpen && filteredSlashCommands.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex(i => (i + 1) % filteredSlashCommands.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex(
          i =>
            (i - 1 + filteredSlashCommands.length) %
            filteredSlashCommands.length
        );
        return;
      }
      if (
        (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) &&
        !e.nativeEvent.isComposing
      ) {
        e.preventDefault();
        const target = filteredSlashCommands[slashIndex];
        if (target) applySlashCommand(target);
        return;
      }
    }
    // Esc は Claude Code 本体と同じ挙動 (4 分岐) を reconcileEscape に委譲する。
    // 副作用 (setState / tmux 送信) はここで action 種別に応じて発火させる。
    if (e.key === "Escape" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const action = reconcileEscape({
        inputValue,
        slashOpen: slashOpen && filteredSlashCommands.length > 0,
        lastSubmitted: lastSubmittedRef.current,
      });
      if (action.kind === "close-slash") {
        setSlashOpen(false);
      } else if (action.kind === "clear-input") {
        setInputValue("");
      } else {
        onSendKey("Escape");
        if (action.restore !== null) {
          setInputValue(action.restore);
          lastSubmittedRef.current = "";
        }
        if (action.removePendingText !== null) {
          const norm = lastSentRef.current.trim();
          setPending(prev => prev.filter(p => p.text.trim() !== norm));
        }
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSubmit(e as unknown as FormEvent);
    }
  };

  // 補完候補。入力欄 (フォーム) を基準に、そのすぐ上へ出す
  const slashMenu = slashOpen && filteredSlashCommands.length > 0 && (
    <div
      data-testid="chat-slash-menu"
      className="absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-lg border border-border bg-popover shadow-card"
    >
      {filteredSlashCommands.map((cmd, i) => (
        <button
          type="button"
          key={cmd.name}
          onMouseDown={e => {
            e.preventDefault();
            applySlashCommand(cmd);
          }}
          onMouseEnter={() => setSlashIndex(i)}
          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm ${
            i === slashIndex
              ? "bg-accent text-accent-foreground"
              : "hover:bg-muted/50"
          }`}
        >
          <span className="shrink-0 font-medium text-foreground">
            {cmd.name}
          </span>
          {cmd.description && (
            <span className="flex-1 truncate text-xs text-muted-foreground">
              {cmd.description}
            </span>
          )}
          {/* 種類は文言で見分ける。状態の色をカテゴリの色に転用しない */}
          <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            {cmd.source}
          </span>
        </button>
      ))}
    </div>
  );

  const repoMentionMenu = mentionOpen && (
    <div
      data-testid="chat-repo-mention-menu"
      className="absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-lg border border-border bg-popover shadow-card"
    >
      {filteredRepoMentions.map((repo, i) => (
        <button
          type="button"
          key={repo.path}
          onMouseDown={e => {
            e.preventDefault();
            applyMention(repo);
          }}
          onMouseEnter={() => setMentionIndex(i)}
          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm ${
            i === mentionIndex
              ? "bg-accent text-accent-foreground"
              : "hover:bg-muted/50"
          }`}
        >
          <span className="shrink-0 font-medium text-foreground">
            @{repo.label}
          </span>
          <span className="flex-1 truncate text-xs text-muted-foreground">
            {repo.parent}
          </span>
        </button>
      ))}
    </div>
  );

  const composerSize = COMPOSER_SIZE[layout];

  // フォームの relative は補完候補の位置の基準。入力欄だけを包み、帯は含めない
  const composerForm = (
    <form
      onSubmit={handleSubmit}
      onDragEnter={e => {
        if (!onUploadFile) return;
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragOver={e => {
        if (!onUploadFile) return;
        e.preventDefault();
      }}
      onDragLeave={e => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setIsDragging(false);
      }}
      onDrop={handleDrop}
      className={`relative flex items-end gap-1.5 rounded-xl ${
        isDragging ? "ring-2 ring-primary/50" : ""
      }`}
    >
      {repoMentionMenu || slashMenu}
      {onUploadFile && (
        <>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,application/pdf,text/*,.md,.json,.csv,.xlsx,.xls,.xlsm"
            className="hidden"
            onChange={e => {
              const files = Array.from(e.target.files ?? []);
              if (files.length > 0) uploadAndAppend(files);
              if (fileInputRef.current) fileInputRef.current.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className={`${ROUND_ICON_BUTTON} ${composerSize.button}`}
            aria-label={m.chat.composer.attachFile}
            title={m.chat.composer.attachFileHint}
            disabled={uploadingCount > 0}
          >
            {uploadingCount > 0 ? (
              <Loader2 className="size-5 animate-spin motion-reduce:animate-none" />
            ) : (
              <Paperclip className="size-5" />
            )}
          </button>
        </>
      )}
      {(["diagram", "todo"] as const).map(action => {
        const Icon =
          action === "diagram" ? VIEW_MODE_ICONS.board : VIEW_MODE_ICONS.todo;
        const label = CHAT_QUICK_ACTION_LABEL[action];
        return (
          <button
            key={action}
            type="button"
            onClick={() => sendQuickAction(action)}
            className={`${ROUND_ICON_BUTTON} ${composerSize.button}`}
            aria-label={label}
            // 添付の途中で送ると、あとから入力欄に足される @path が届かない
            disabled={uploadingCount > 0}
            title={m.chat.composer.quickActionHint(label)}
          >
            <Icon className="size-5" />
          </button>
        );
      })}
      <textarea
        ref={inputRef}
        value={inputValue}
        onChange={e => {
          setInputValue(e.target.value);
          setCaret(e.target.selectionStart);
        }}
        onSelect={e => setCaret(e.currentTarget.selectionStart)}
        onKeyDown={handleKeyDown}
        onPaste={onUploadFile ? handlePaste : undefined}
        data-focus-target="chat-input"
        aria-label={m.chat.composer.message}
        placeholder={
          isMobile
            ? m.chat.composer.placeholderMobile
            : onUploadFile
              ? m.chat.composer.placeholderWithUpload
              : m.chat.composer.placeholder
        }
        rows={1}
        className={`field-sizing-content max-h-32 min-w-0 flex-1 resize-none rounded-xl border border-border px-3.5 text-[15px] leading-[1.4] placeholder:text-muted-foreground focus:border-primary focus:outline-none ${composerSize.input}`}
      />
      {contextUsage && <ContextUsageRing usage={contextUsage} />}
      {planLimits && <PlanLimitsBadge limits={planLimits} />}
      <button
        type="submit"
        disabled={!inputValue.trim()}
        aria-label={m.chat.send}
        className={`inline-flex shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground transition-opacity disabled:cursor-not-allowed disabled:opacity-40 ${composerSize.button}`}
      >
        <ArrowUp className="size-5" />
      </button>
      {isDragging && onUploadFile && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-background/90 text-sm font-medium text-primary">
          {m.chat.composer.dropHere}
        </div>
      )}
    </form>
  );

  // permission prompt 等のユーザー判断待ちフォールバック。
  // AskUserQuestion の回答待ちは端末で答えるので出さない。hook が取りこぼされた場合の
  // セーフティネットも兼ねる
  const showAwaitingPad = bridgeStatus === "AWAITING" && !activeAuq;
  // 入力欄の上に固定で出すカード (確認待ちのキー操作)。
  // 高さが足りないときはカード自身の中をスクロールさせる。外側の枠でスクロールさせると
  // カードの下端 (罫線と角丸) が切れて、途中で途切れたように見えるため
  const dockedCard = showAwaitingPad ? (
    <AwaitingPad
      socket={socket}
      sessionId={session.id}
      awaitingText={awaitingText}
      onSendKey={onSendKey}
    />
  ) : null;

  // 次の一手は Claude が止まっているときだけ出す。動いている間 (最後の返答を書いている
  // 途中を含む)、確認待ち、質問への回答待ち、送った文が届く前は出さない
  const showNextActions =
    nextActions !== null &&
    nextActions.toolUseId !== answeredNextActionsId &&
    pending.length === 0 &&
    !activeAuq &&
    // 状態がまだ届いていない間は、止まっているとみなさない
    bridgeStatus !== undefined &&
    bridgeStatus !== "TOOL" &&
    bridgeStatus !== "THINK" &&
    bridgeStatus !== "AWAITING";
  // 入力欄に出している次の一手を、ボードの図にも出す (図で押せば、ここで押したのと同じ)
  const pickNextActionRef = useRef(pickNextAction);
  pickNextActionRef.current = pickNextAction;
  const shownNextActions = showNextActions ? nextActions : null;
  useEffect(() => {
    if (!shownNextActions) {
      setBoardNextActions(session.id, null);
      return;
    }
    const { toolUseId, actions } = shownNextActions;
    setBoardNextActions(session.id, {
      toolUseId,
      actions,
      pick: action => pickNextActionRef.current(toolUseId, action),
    });
    return () => setBoardNextActions(session.id, null);
  }, [session.id, shownNextActions]);

  // 地図を出している間 (hideLog) は、次の一手を地図の data-ark-next だけに出し、入力欄の上には重ねない
  const nextActionsBar =
    showNextActions && nextActions && !hideLog ? (
      <NextActionsBar
        actions={nextActions.actions}
        onPick={action => pickNextAction(nextActions.toolUseId, action)}
      />
    ) : null;

  return (
    <div
      className={
        hideLog && !isMobile
          ? "relative flex min-h-0 flex-col"
          : "relative flex h-full flex-col"
      }
    >
      {/* JSONL イベントリスト (上段、flex-1)。hideLog の間は隠すだけで、ref と購読は残す。
          relative ラッパーで囲み「下へジャンプ」ボタンをスクロール領域に
          重ねて配置する。スクロール領域自体は absolute inset-0 で内側を埋める。 */}
      <div
        data-testid="chat-log"
        className={hideLog ? "hidden" : "relative min-h-0 flex-1"}
      >
        {/* biome-ignore lint/a11y/noStaticElementInteractions: クリックで入力欄にフォーカスを移すだけの補助操作。会話ログ自体は非対話要素のまま */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: キーボード利用者は Tab で入力欄 (textarea) に直接到達できるため、キーハンドラは不要 */}
        <div
          ref={jsonlScrollRef}
          onClick={handleConversationClick}
          className="absolute inset-0 overflow-y-auto"
        >
          <div
            data-testid="chat-scroll-content"
            className="mx-auto w-full max-w-[760px] py-2"
            style={bottomReserve ? { paddingBottom: bottomReserve } : undefined}
          >
            <RepoMentionContext value={repoMentions}>
              <ChatEventList
                hasEvents={events.length > 0}
                renderItems={renderItems}
                localSlashCommands={localSlashCommands}
                pending={pending}
                hasMore={hasMore}
                sessionId={session.id}
                expandedToolGroups={expandedToolGroups}
                onToggleToolGroup={toggleToolGroup}
                toolGroupSurfaceClassName={
                  isMobile ? "bg-card" : "bg-background"
                }
              />
            </RepoMentionContext>
            {!hideLog && workingLabel && (
              <WorkingIndicator label={workingLabel} announce={!isMobile} />
            )}
          </div>
        </div>
        {!isNearBottom && (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute left-1/2 z-10 flex size-9 -translate-x-1/2 items-center justify-center rounded-full bg-foreground/85 text-background shadow-card transition-colors hover:bg-foreground"
            style={{ bottom: bottomReserve ?? "12px" }}
            title={m.chat.composer.scrollToLatest}
            aria-label={m.chat.composer.scrollToLatest}
          >
            <ArrowDown className="size-4" />
          </button>
        )}
      </div>

      {hideLog && isMobile && (
        <div
          data-testid="chat-log-replacement"
          className="flex min-h-0 flex-1 flex-col"
          style={bottomReserve ? { paddingBottom: bottomReserve } : undefined}
        >
          {logReplacement}
        </div>
      )}
      {isMobile ? (
        // カードとガラスバーを1つのスタックに積み、本文コンテナの下端から浮かせる。
        // ガラスはバーだけに使い、カードは不透明のまま上に置く
        <div
          ref={floatingStackRef}
          data-testid="floating-composer"
          className="absolute inset-x-3 z-10 flex max-h-[70%] flex-col gap-2"
          style={{ bottom: FLOATING_BAR_BOTTOM }}
        >
          {dockedCard && (
            <div className="-mx-1 flex min-h-0 flex-col px-1 pb-2">
              {dockedCard}
            </div>
          )}
          {nextActionsBar}
          {onOpenTerminal && (
            <TerminalStrip
              liveTail={liveTail}
              onOpen={onOpenTerminal}
              className="shrink-0 bg-card hover:bg-card"
            />
          )}
          {/* data-mobile-bottom-bar: Task 12の検証スクリプトが下部バーの位置を測る目印
              (端末・図モードのバーにはTask 10が付ける) */}
          <div
            data-mobile-bottom-bar=""
            className="glass-bar flex shrink-0 flex-col gap-2 rounded-2xl p-2"
          >
            {composerAccessory}
            {composerForm}
          </div>
        </div>
      ) : (
        <>
          {dockedCard && (
            <div
              className={
                hideLog
                  ? "flex min-h-0 flex-col px-4 pt-2 pb-3"
                  : "flex max-h-[45%] shrink-0 flex-col px-4 pt-2 pb-3"
              }
            >
              <div className="mx-auto flex min-h-0 w-full max-w-[760px] flex-col">
                {dockedCard}
              </div>
            </div>
          )}
          <div className="shrink-0 px-4 pt-2 pb-3.5">
            <div className="mx-auto flex w-full max-w-[792px] flex-col gap-2">
              {hideLog && workingLabel && (
                <WorkingIndicator label={workingLabel} announce />
              )}
              {nextActionsBar}
              {onOpenTerminal && (
                <TerminalStrip liveTail={liveTail} onOpen={onOpenTerminal} />
              )}
              {composerForm}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
