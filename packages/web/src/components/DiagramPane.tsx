/**
 * 図ファイルを表示するペイン。
 *
 * HtmlViewerPane と同じく fetch した本文を srcDoc に流し込む
 * （認証トークンを iframe 内に露出させないため）。
 * sandbox は allow-scripts のみで allow-same-origin を付けない。
 * 外部送信の遮断は本文に注入された meta CSP が担う（サーバー側で注入済み）。
 *
 * ツールバーの「画像としてコピー」は、図の中の層に図の全体を画像にさせ、親が
 * クリップボードへ書く (書き方は board-copy-image.ts)。
 *
 * 図に `data-ark-todo` で描かれた分岐TODOには、図の中の層がボタンを付ける。何を押せるかは
 * board-todo.ts で決めて port で送り、押された操作は Dashboard が渡す操作 (board-todo-context.ts) で行う。
 * 操作の id は図の中から来るので、この worktree のTODOでなければ何もしない。
 * 図を見せていない (図が無い、選んでいない、読めない) 間は層が動かないので、未完了のTODOを
 * 親が同じボタンで並べる (BoardTodoList.tsx)。TODOのタブは無いので、ここで出さないと見えなくなる。
 *
 * 図の `data-ark-next` には、入力欄の上にいま出ている次の一手を層が並べる。中身と押したときの
 * 送り方は入力欄 (SplitChatPane.tsx) が board-next-actions-store.ts に置いたもの。
 * 図の `data-ark-last-reply` の位置には、会話ビューが board-last-reply-store.ts に置いたClaudeの最後の返答を
 * iframe の外から重ねて描く (LastReplyOverlay.tsx)。会話の地図は履歴の代わりに出るので、返答を地図の中で
 * 読めるようにする。図の中の層は目印の位置を知らせ、重ねた高さだけ場所を空ける。本文は図へ渡さない
 * (理由は server の diagram-reply-layer.ts の冒頭)。
 */
import type {
  ClientToServerEvents,
  DiagramDeleteResponse,
  DiagramListItem,
  ServerToClientEvents,
  Todo,
} from "@ark/shared";
import type { CSSProperties, ReactNode, RefObject } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Socket } from "socket.io-client";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  copyImageToClipboard,
  diagramImageFileName,
  pngDataUrlToBlob,
  readDiagramCopyMessage,
} from "@/lib/board-copy-image";
import {
  type BoardLastReplySlot,
  boardLastReplySpaceMessage,
  getBoardLastReply,
  readBoardLastReplySlot,
  subscribeBoardLastReply,
} from "@/lib/board-last-reply-store";
import {
  boardNextActionsMessage,
  getBoardNextActions,
  isBoardNextPickMessage,
  readBoardNextPick,
  subscribeBoardNextActions,
} from "@/lib/board-next-actions-store";
import {
  buildSketchDraft,
  EMPTY_SKETCH,
  readDiagramSketchMessage,
  readDiagramSketchStrokesMessage,
  type SketchState,
  sketchLabels,
  uploadSketch,
} from "@/lib/board-sketch";
import {
  boardTodoStartedPath,
  buildBoardTodoItems,
  readBoardTodoActionMessage,
} from "@/lib/board-todo";
import {
  type BoardTodoContextValue,
  useBoardTodos,
} from "@/lib/board-todo-context";
import { requestChatDraft } from "@/lib/chat-draft-store";
import { subscribeDiagram } from "@/lib/diagram-subscriptions";
import { m } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  applyDiagramDeleteResponse,
  getDiagramEmptyState,
  joinDeleteMessages,
  shouldRefreshDiagramList,
} from "../lib/diagram-delete-state";
import { BoardTodoList } from "./BoardTodoList";
import {
  DiagramImageZoom,
  type DiagramZoomedImage,
  readDiagramImageMessage,
} from "./DiagramImageZoom";
import { DiagramSwitcher } from "./DiagramSwitcher";
import {
  LAST_REPLY_MAX_HEIGHT_RATIO,
  LastReplyOverlay,
  lastReplyOverlayStyle,
} from "./LastReplyOverlay";

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

/** 層が画像を返すまで待つ上限。長い図でも数秒で返る */
const COPY_IMAGE_TIMEOUT_MS = 20_000;

/** 始めた先ごと完了にする前の確認を待っているTODO */
interface BoardTodoFinishTarget {
  todo: Todo;
  path: string;
  label: string;
}

/** 図の中の層へ送る、この worktree のTODOの状態 */
function boardTodoMessage(
  boardTodos: BoardTodoContextValue,
  worktreePath: string
) {
  return {
    type: "ark:diagram-todos",
    trayTitle: m.todo.boardTray,
    items: buildBoardTodoItems(boardTodos.todos, worktreePath, {
      worktreeLabel: boardTodos.worktreeLabel,
      canOpenWorktree: boardTodos.canOpenWorktree,
      canStartHere: true,
      canStartInNewWorktree: boardTodos.canStartInNewWorktree,
    }),
  };
}

interface PendingCopy {
  /** 層へ送った番号。返ってきた画像がこの頼みへの返事かを見分ける */
  id: number;
  resolve: (dataUrl: string) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface DiagramPaneProps {
  sessionId: string;
  worktreePath: string;
  relPath?: string;
  /**
   * 図を開く操作のたびに変わる値 (図タブの id)。同じ図を開き直したときも変わるので、
   * 一覧の画面にいても図の画面へ移れる
   */
  openKey?: string;
  onSelectDiagram: (relPath: string, worktreePath: string) => void;
  isConnected: boolean;
  listDiagrams: (worktreePath: string) => Promise<DiagramListItem[]>;
  deleteDiagram: (
    sessionId: string,
    relPath: string,
    expectedTracked: boolean
  ) => Promise<DiagramDeleteResponse>;
  /** 未接続時は null。null の間は診断購読をスキップする */
  socket: TypedSocket | null;
  /**
   * 会話の上に地図として埋め込む。図の切り替え・削除・画像のコピーの列と、図が無いときの
   * 案内やTODOの一覧を出さず、図そのものだけを見せる (図が読めない間は何も出さない)
   */
  embedded?: boolean;
}

/** ピンチの層 (diagram-pinch-layer.ts) が port 経由で送ってくるピンチ */
interface DiagramPinchMessage {
  type: "ark:diagram-pinch";
  deltaY: number;
  /** つまんだ位置 (図の iframe の中の座標)。古い層は送ってこない */
  clientX?: number;
  clientY?: number;
}

/** 拡大縮小の中心にする点 (図の iframe の中の座標) */
export interface DiagramZoomPoint {
  x: number;
  y: number;
}

export const DIAGRAM_ZOOM_MIN = 0.25;
export const DIAGRAM_ZOOM_MAX = 4;
export const DIAGRAM_ZOOM_DEFAULT = 1;

export function applyDiagramPinchZoom(zoom: number, deltaY: number): number {
  const next = zoom * Math.exp(-deltaY / 400);
  // 100% をまたぐときは、いったん 100% で止める。倍率の表示もリセットのボタンも無いので、
  // つまみ戻すだけで元の大きさにぴったり戻せるようにする
  if ((zoom - 1) * (next - 1) < 0) return DIAGRAM_ZOOM_DEFAULT;
  return Math.min(DIAGRAM_ZOOM_MAX, Math.max(DIAGRAM_ZOOM_MIN, next));
}

/**
 * 図の iframe の大きさと拡大率。
 *
 * - **拡大 (100% より上) は、レイアウトを変えずに見た目だけを大きくする** (Mac の Chrome の
 *   ピンチと同じ)。iframe は枠と同じ大きさのまま `scale` で広げ、はみ出したぶんは
 *   外側の入れ物 (`getDiagramZoomSizerStyle`) をスクロールして見る。以前は iframe の幅を
 *   縮めてから広げていたので、中身が折り返し直され、文字は大きくなるのに幅いっぱいの
 *   画像は大きくならなかった
 * - **縮小 (100% より下) は、広いレイアウトを縮めて見せる** (全体を見渡すため)。iframe を
 *   枠より大きくしてから `scale` で枠に収める
 *
 * どちらも式は同じで、入れ物の大きさだけが違う。
 */
export function getDiagramZoomStyle(zoom: number): CSSProperties | undefined {
  if (zoom === DIAGRAM_ZOOM_DEFAULT) return undefined;
  return {
    width: `calc(100% / ${zoom})`,
    height: `calc(100% / ${zoom})`,
    transform: `scale(${zoom})`,
    transformOrigin: "0 0",
  };
}

/** iframe を入れる入れ物の大きさ。拡大のときだけ枠より大きくし、スクロールで動かせるようにする */
export function getDiagramZoomSizerStyle(zoom: number): CSSProperties {
  const scale = Math.max(1, zoom);
  return { width: `${scale * 100}%`, height: `${scale * 100}%` };
}

/**
 * 拡大率を変えたあとのスクロール位置。`point` (iframe の中の座標) が、画面の同じ場所に
 * 残るようにする。`point` が無ければ、見えている範囲の中心を保つ。
 */
export function anchorDiagramScroll(
  previousZoom: number,
  nextZoom: number,
  scroll: { left: number; top: number },
  viewport: { width: number; height: number },
  point: DiagramZoomPoint | null
): { left: number; top: number } {
  if (nextZoom <= 1) return { left: 0, top: 0 };
  const anchor = point ?? {
    x: (scroll.left + viewport.width / 2) / previousZoom,
    y: (scroll.top + viewport.height / 2) / previousZoom,
  };
  // 点が、いま画面のどこに見えているか
  const screenX = anchor.x * previousZoom - scroll.left;
  const screenY = anchor.y * previousZoom - scroll.top;
  return {
    left: Math.max(0, anchor.x * nextZoom - screenX),
    top: Math.max(0, anchor.y * nextZoom - screenY),
  };
}

export function resetDiagramZoom(): number {
  return DIAGRAM_ZOOM_DEFAULT;
}

interface DiagramViewportProps {
  relPath: string;
  html: string;
  zoom: number;
  /** 直近の拡大縮小の中心 (ピンチの位置)。位置が分からないときは null で、見えている範囲の中心を保つ */
  zoomAnchor?: RefObject<DiagramZoomPoint | null>;
  onIframeLoad: (event: React.SyntheticEvent<HTMLIFrameElement>) => void;
  /** iframe の上に重ねるもの (最後の返答)。iframe と一緒にスクロールする */
  overlay?: ReactNode;
}

export function DiagramViewport({
  relPath,
  html,
  zoom,
  zoomAnchor,
  onIframeLoad,
  overlay,
}: DiagramViewportProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const appliedZoomRef = useRef(zoom);
  // 拡大率を変える前のスクロール位置。入れ物が縮むとブラウザが位置を切り詰めるので、
  // 描いたあとに DOM から読むと、縮小のときに元の位置が分からなくなる
  const scrollPositionRef = useRef({ left: 0, top: 0 });

  // 拡大率が変わったら、つまんだ点 (無ければ中心) が動かないようにスクロールを合わせる。
  // 描く前に合わせないと、1 フレームだけ左上へ飛んで見える
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const previous = appliedZoomRef.current;
    appliedZoomRef.current = zoom;
    if (!scroller || previous === zoom) return;
    const next = anchorDiagramScroll(
      previous,
      zoom,
      scrollPositionRef.current,
      { width: scroller.clientWidth, height: scroller.clientHeight },
      zoomAnchor?.current ?? null
    );
    scroller.scrollLeft = next.left;
    scroller.scrollTop = next.top;
    // 端で切り詰められたあとの、実際の位置を覚える
    scrollPositionRef.current = {
      left: scroller.scrollLeft,
      top: scroller.scrollTop,
    };
  }, [zoom, zoomAnchor]);

  return (
    <div className="relative min-h-0 flex-1 overflow-hidden">
      {/* 入れ物の形は拡大率で変えない (変えると iframe が作り直される) */}
      <div
        ref={scrollRef}
        data-diagram-zoom-scroller=""
        onScroll={event => {
          // 入れ物が縮んだときの切り詰めも scroll として届くが、その前にレイアウト effect が
          // 正しい位置を入れているので、ここで読むのはその位置になる
          scrollPositionRef.current = {
            left: event.currentTarget.scrollLeft,
            top: event.currentTarget.scrollTop,
          };
        }}
        className={cn(
          "h-full w-full",
          zoom > 1 ? "overflow-auto" : "overflow-hidden"
        )}
      >
        <div className="relative" style={getDiagramZoomSizerStyle(zoom)}>
          <iframe
            title={relPath}
            srcDoc={html}
            sandbox="allow-scripts"
            className="block h-full w-full border-0 bg-white"
            style={getDiagramZoomStyle(zoom)}
            onLoad={onIframeLoad}
          />
          {overlay}
        </div>
      </div>
    </div>
  );
}

/** スクロールの層 (diagram-scroll-layer.ts) が知らせてくる、図の文書のスクロール位置 */
export interface DiagramScrollPosition {
  x: number;
  y: number;
}

export function readDiagramScrollMessage(
  data: unknown
): DiagramScrollPosition | null {
  if (
    typeof data !== "object" ||
    data === null ||
    (data as { type?: unknown }).type !== "ark:diagram-scroll"
  ) {
    return null;
  }
  const { x, y } = data as { x?: unknown; y?: unknown };
  if (typeof x !== "number" || typeof y !== "number") return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function isDiagramPinchMessage(data: unknown): data is DiagramPinchMessage {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { type?: unknown }).type === "ark:diagram-pinch" &&
    typeof (data as { deltaY?: unknown }).deltaY === "number" &&
    Number.isFinite((data as { deltaY: number }).deltaY)
  );
}

export function handleDiagramPinchMessage(
  data: unknown,
  setZoom: (update: (zoom: number) => number) => void,
  /** つまんだ位置を覚える (その点を中心に拡大縮小する)。位置が無ければ null */
  setAnchor?: (point: DiagramZoomPoint | null) => void
): boolean {
  if (!isDiagramPinchMessage(data)) return false;
  setAnchor?.(
    typeof data.clientX === "number" &&
      typeof data.clientY === "number" &&
      Number.isFinite(data.clientX) &&
      Number.isFinite(data.clientY)
      ? { x: data.clientX, y: data.clientY }
      : null
  );
  setZoom(zoom => applyDiagramPinchZoom(zoom, data.deltaY));
  return true;
}

export type DiagramLinkTarget =
  | { kind: "url"; url: string }
  | { kind: "file"; path: string; line: number | null; endLine: number | null };

export type DiagramOpenMessage =
  | {
      type: "ark:open-file";
      path: string;
      line: number | null;
      endLine: number | null;
      /** 図のリンクから開いた印。PC はこれを見て、図の横のピークで開く */
      source: "board";
    }
  | { type: "ark:open-url"; url: string };

/**
 * ボード内リンクの href を解釈する。
 * - `http(s)://` は外部 URL
 * - それ以外は worktree 相対のファイルパス。`#L<n>` / `#L<a>-L<b>` で行を指せる
 * - `..` を含む・`/` 始まり・空・不明なスキーム・`#` だけは拒否 (null)
 * 端末リンク (`isAllowedFilePath`) と同じ規則だが、/tmp と HTML 絶対パスの特例は持たない
 */
export function parseDiagramLinkHref(href: string): DiagramLinkTarget | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^https?:\/\//i.test(trimmed)) return { kind: "url", url: trimmed };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;

  const hashIndex = trimmed.indexOf("#");
  const rawPath = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const fragment = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : "";
  // href は URL なので `my%20file.ts` のように符号化されて書かれうる。
  // ファイルシステムに渡す前に戻し、traversal の判定は戻した後の値で行う
  // (`%2e%2e` で `..` を隠せないようにする)
  let path: string;
  try {
    path = decodeURIComponent(rawPath.replace(/^\.\//, ""));
  } catch {
    return null; // 壊れたエスケープ
  }
  if (!path || path.startsWith("/") || path.split("/").includes("..")) {
    return null;
  }

  const lines = /^L(\d+)(?:-L(\d+))?$/.exec(fragment);
  const line = lines ? Number.parseInt(lines[1], 10) : Number.NaN;
  const endLine = lines?.[2] ? Number.parseInt(lines[2], 10) : Number.NaN;
  return {
    kind: "file",
    path,
    line: Number.isInteger(line) && line >= 1 ? line : null,
    endLine: Number.isInteger(endLine) && endLine >= 1 ? endLine : null,
  };
}

function isDiagramOpenLinkMessage(
  data: unknown
): data is { type: "ark:diagram-open-link"; href: string } {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { type?: unknown }).type === "ark:diagram-open-link" &&
    typeof (data as { href?: unknown }).href === "string"
  );
}

/**
 * リンク層からのメッセージを、端末リンクと同じ既存の入口 (`ark:open-file` /
 * `ark:open-url` の window message) に流す。扱ったら true。
 */
export function handleDiagramOpenLinkMessage(
  data: unknown,
  post: (message: DiagramOpenMessage) => void
): boolean {
  if (!isDiagramOpenLinkMessage(data)) return false;
  const target = parseDiagramLinkHref(data.href);
  if (!target) return true;
  if (target.kind === "url") {
    post({ type: "ark:open-url", url: target.url });
  } else {
    post({
      type: "ark:open-file",
      path: target.path,
      line: target.line,
      endLine: target.endLine,
      source: "board",
    });
  }
  return true;
}

/**
 * /api/diagram の URL を構築する。
 * リモートアクセス時は token クエリパラメータを継承する。
 */
function buildDiagramUrl(worktreePath: string, relPath: string): string {
  const token = new URLSearchParams(window.location.search).get("token");
  let url =
    `/api/diagram?worktreePath=${encodeURIComponent(worktreePath)}` +
    `&path=${encodeURIComponent(relPath)}`;
  if (token) url += `&token=${encodeURIComponent(token)}`;
  return url;
}

export function DiagramPane({
  sessionId,
  worktreePath,
  relPath,
  openKey,
  socket,
  isConnected,
  listDiagrams,
  deleteDiagram,
  onSelectDiagram,
  embedded = false,
}: DiagramPaneProps) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diagrams, setDiagrams] = useState<DiagramListItem[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [listRefreshKey, setListRefreshKey] = useState(0);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteMessage, setDeleteMessage] = useState<string | null>(null);
  const [zoom, setZoom] = useState(DIAGRAM_ZOOM_DEFAULT);
  // 図の中で押されて、画面いっぱいに見せている画像
  const [zoomedImage, setZoomedImage] = useState<DiagramZoomedImage | null>(
    null
  );
  const closeZoomedImage = useCallback(() => setZoomedImage(null), []);
  const [copyingImage, setCopyingImage] = useState(false);
  // 層に頼んで、まだ返っていないコピーの画像。図が読み直されたら返らないので失敗にする
  const pendingCopyRef = useRef<PendingCopy | null>(null);
  const copyIdRef = useRef(0);
  const settleCopy = useCallback((dataUrl: string | null) => {
    const pending = pendingCopyRef.current;
    if (!pending) return;
    pendingCopyRef.current = null;
    clearTimeout(pending.timer);
    if (dataUrl === null) pending.reject(new Error(m.board.copyImage.failed));
    else pending.resolve(dataUrl);
  }, []);
  const zoomAnchorRef = useRef<DiagramZoomPoint | null>(null);
  const activeListRequestRef = useRef<object | null>(null);
  const deleteInFlightRef = useRef(false);
  // 進行中の fetch を追跡し、古いタブの結果が新しいタブを上書きしないようにする
  const abortControllerRef = useRef<AbortController | null>(null);
  // 図の中の層へ渡した MessageChannel の port1（親側）。再ロードのたびに
  // 張り直すので、常に「今のロードに対応する port」だけを保持する。
  const portRef = useRef<MessagePort | null>(null);
  const portGrantedForRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // 図の文書のスクロール位置。同じ図の読み直しで、見ていた場所へ戻すために覚える
  const scrollPositionRef = useRef<DiagramScrollPosition | null>(null);
  // 図の上の手書きの線と、描いている最中かどうか。図が読み直されると層はどちらも失うので、
  // ここで覚えておいて返す
  const sketchRef = useRef<SketchState>(EMPTY_SKETCH);
  // port の受け口は iframe のロード時に作るので、いまの図と接続は ref で渡す
  const targetRef = useRef({ socket, sessionId, worktreePath, relPath });
  targetRef.current = { socket, sessionId, worktreePath, relPath };
  // 図に描かれたTODOの一覧と操作。port の受け口から最新のものを読むため ref にも置く
  const boardTodos = useBoardTodos();
  const boardTodosRef = useRef(boardTodos);
  boardTodosRef.current = boardTodos;
  // 最後に層へ送ったTODOの状態。同じものを送り直さない (port を張り替えたら空に戻す)
  const sentTodoStateRef = useRef<string | null>(null);
  const [todoFinishTarget, setTodoFinishTarget] =
    useState<BoardTodoFinishTarget | null>(null);

  const sendTodoState = useCallback(() => {
    const port = portRef.current;
    const todos = boardTodosRef.current;
    // 読めるまでの空の一覧を送ると、層が図のTODOの行を「消えた」として隠す
    if (!port || !todos?.loaded) return;
    const message = boardTodoMessage(todos, targetRef.current.worktreePath);
    const json = JSON.stringify(message);
    if (json === sentTodoStateRef.current) return;
    sentTodoStateRef.current = json;
    port.postMessage(message);
  }, []);

  // TODOが変わったら (完了・削除・始めた先のセッションの出入り)、図の印をすぐ付け替える
  useEffect(() => {
    if (boardTodos) sendTodoState();
  }, [boardTodos, sendTodoState]);

  // 入力欄にいま出ている次の一手。変わったら図の層へ送り直す
  const nextActions = useSyncExternalStore(
    subscribeBoardNextActions,
    () => getBoardNextActions(sessionId),
    // サーバー描画 (テスト) では入力欄が無いので、次の一手も無い
    () => null
  );
  const sendNextActions = useCallback(() => {
    portRef.current?.postMessage(
      boardNextActionsMessage(getBoardNextActions(targetRef.current.sessionId))
    );
  }, []);
  useEffect(() => {
    portRef.current?.postMessage(boardNextActionsMessage(nextActions));
  }, [nextActions]);

  // 会話ビューが選んだ最後の返答。図の目印の位置 (層が知らせる) に重ねて描く
  const lastReply = useSyncExternalStore(
    subscribeBoardLastReply,
    () => getBoardLastReply(sessionId),
    () => null
  );
  const [lastReplySlot, setLastReplySlot] = useState<BoardLastReplySlot | null>(
    null
  );
  const [lastReplyHeight, setLastReplyHeight] = useState(0);
  const showLastReply = lastReply !== null && lastReplySlot !== null;
  // 重ねた高さだけ、図の目印に場所を空けさせる (重ねていなければ 0 で戻す)
  const lastReplySpace = showLastReply ? lastReplyHeight : 0;
  const lastReplySpaceRef = useRef(lastReplySpace);
  lastReplySpaceRef.current = lastReplySpace;
  useEffect(() => {
    portRef.current?.postMessage(boardLastReplySpaceMessage(lastReplySpace));
  }, [lastReplySpace]);

  const handleBoardTodoAction = useCallback((id: string, action: string) => {
    const todos = boardTodosRef.current;
    if (!todos) return;
    const todo = todos.todos.find(
      item =>
        item.id === id && item.worktreePath === targetRef.current.worktreePath
    );
    if (!todo) return;
    switch (action) {
      case "done": {
        const path = boardTodoStartedPath(todo, todos);
        const label = path === null ? null : todos.worktreeLabel(path);
        if (path !== null && label !== null) {
          setTodoFinishTarget({ todo, path, label });
        } else {
          todos.setDone(todo.id, true);
        }
        return;
      }
      case "undone":
        todos.setDone(todo.id, false);
        return;
      case "here":
        todos.startHere(todo);
        return;
      case "new":
        todos.startInNewWorktree(todo);
        return;
      case "open": {
        const path = boardTodoStartedPath(todo, todos);
        if (path !== null) todos.openStarted(path);
        return;
      }
      case "remove":
        todos.remove(todo.id);
        return;
    }
  }, []);

  const load = useCallback(async () => {
    if (!relPath) return;
    // 前のリクエストをキャンセル。タブ切り替え時に古い fetch が
    // 新しいタブの display を上書きするのを防ぐ（HtmlViewerPane と同じ方針）
    abortControllerRef.current?.abort();

    // 新しい controller を作成
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const res = await fetch(buildDiagramUrl(worktreePath, relPath), {
        signal: controller.signal,
      });

      // 中断済みの場合はステート更新をスキップ
      if (controller.signal.aborted) return;

      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        if (controller.signal.aborted) return;
        setError(body?.error ?? m.board.loadFailed(res.status));
        setHtml(null);
        return;
      }
      const text = await res.text();
      if (controller.signal.aborted) return;
      setHtml(text);
      setError(null);
    } catch (e) {
      // AbortError は正常なキャンセルなので無視
      if (e instanceof Error && e.name === "AbortError") return;
      if (controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : String(e));
      setHtml(null);
    }
  }, [worktreePath, relPath]);

  // worktreePath / relPath 変更時は、前タブの内容が一瞬残らないよう
  // 先にリセットしてから再取得する（HtmlViewerPane と同じ方針）。
  // load は worktreePath / relPath の変化のたびに作り直される（useCallback の
  // deps 参照）ため、この effect も同じタイミングで再実行される。cleanup で
  // 古い iframe に紐づく port を閉じる（次の load で新しい iframe → 新しい
  // port が張られる。閉じ忘れると古い port がぶら下がり続ける）。
  useEffect(() => {
    setHtml(null);
    setError(null);
    setZoom(resetDiagramZoom());
    setZoomedImage(null);
    scrollPositionRef.current = null;
    sketchRef.current = EMPTY_SKETCH;
    portGrantedForRef.current = null;
    settleCopy(null);
    if (!relPath) {
      abortControllerRef.current?.abort();
      portRef.current?.close();
      portRef.current = null;
      return;
    }
    void load();
    return () => {
      portRef.current?.close();
      portRef.current = null;
    };
  }, [load, relPath, settleCopy]);

  // mount / reconnect / current 図変更 / 明示 refresh で一覧を再取得する。
  // request generation により、古い worktree の遅延 ACK は state へ反映しない。
  useEffect(() => {
    const request = { worktreePath, relPath, listRefreshKey };
    activeListRequestRef.current = request;
    if (!isConnected || !worktreePath) {
      setListLoading(false);
      return;
    }

    setListLoading(true);
    void listDiagrams(worktreePath)
      .then(items => {
        if (activeListRequestRef.current !== request) return;
        setDiagrams(items);
        setListError(null);
      })
      .catch(reason => {
        if (activeListRequestRef.current !== request) return;
        setListError(
          reason instanceof Error ? reason.message : m.board.listFailed
        );
      })
      .finally(() => {
        if (activeListRequestRef.current === request) {
          setListLoading(false);
        }
      });
    return () => {
      if (activeListRequestRef.current === request) {
        activeListRequestRef.current = null;
      }
    };
  }, [worktreePath, isConnected, relPath, listDiagrams, listRefreshKey]);

  // 図ファイルの更新監視。worktreePath / relPath が変わるたびに
  // 古い購読を解除してから新しい購読を張る。アンマウント時も同様に解除する。
  useEffect(() => {
    if (!socket || !isConnected || !relPath) return;
    // 同じ図を会話の上の地図でも見ているので、購読は数えて張る
    const release = subscribeDiagram(socket, worktreePath, relPath);
    const onUpdated = (data: { worktreePath: string; relPath: string }) => {
      if (data.worktreePath === worktreePath && data.relPath === relPath) {
        void load();
        setListRefreshKey(key => key + 1);
      }
    };
    socket.on("diagram:updated", onUpdated);
    return () => {
      socket.off("diagram:updated", onUpdated);
      release();
    };
  }, [socket, isConnected, worktreePath, relPath, load]);

  useEffect(() => {
    if (!socket) return;
    const onDeleted = (data: { sessionId: string; relPath: string }) => {
      if (shouldRefreshDiagramList(sessionId, data)) {
        setListRefreshKey(key => key + 1);
      }
    };
    socket.on("diagram:deleted", onDeleted);
    return () => {
      socket.off("diagram:deleted", onDeleted);
    };
  }, [socket, sessionId]);

  const handleDelete = useCallback(
    async (
      targetRelPath: string,
      expectedTracked: boolean,
      // まとめて消すときの 2 件目以降。前の図の知らせ (残ったファイルの警告など) を消さない
      options?: { keepMessage?: boolean }
    ): Promise<boolean> => {
      if (deleteInFlightRef.current) return false;
      deleteInFlightRef.current = true;
      setIsDeleting(true);
      const keep = options?.keepMessage === true;
      const report = (message: string | null) =>
        setDeleteMessage(previous =>
          keep ? joinDeleteMessages(previous, message) : message
        );
      if (!keep) setDeleteMessage(null);
      try {
        const response = await deleteDiagram(
          sessionId,
          targetRelPath,
          expectedTracked
        );
        const next = applyDiagramDeleteResponse(response);
        report(next.message);
        if (next.refreshList) setListRefreshKey(key => key + 1);
        return response.ok;
      } catch (reason) {
        report(reason instanceof Error ? reason.message : m.board.deleteFailed);
        return false;
      } finally {
        deleteInFlightRef.current = false;
        setIsDeleting(false);
      }
    },
    [deleteDiagram, sessionId]
  );

  // アンマウント時に進行中の fetch を中止。タブ切り替え直後の
  // アンマウント時に古い fetch が返された結果でステート更新されるのを防ぐ
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  // iframe のロード（初回表示 / worktreePath・relPath 変更 / diagram:updated
  // による再読込のいずれも "load" イベントを起こす）のたびに MessageChannel を
  // 新規に張り直し、port2 を図の中の層へ渡す。層の側も document 再生成のたびに
  // port を失うため、古い port を使い回すと繋がらない。
  //
  // ただし「同じ srcDoc に対する2回目以降の load」には渡さない。srcDoc の
  // 正当な再描画は必ず html state の変更（再fetch）を伴うため、同一 html での
  // 再 load は文書内スクリプトが location.href 等で別ドキュメントへ遷移した
  // ことを意味する。meta CSP はサブリソースを遮断するがナビゲーションは
  // 止められない（spec §4.2.2）ので、ここで port を渡すと遷移先の外部
  // ドキュメントに親へのメッセージ経路を開いてしまう（codex review P1 指摘）。
  // 初回限定にすることでこの経路を塞ぐ。
  const handleIframeLoad = useCallback(
    (e: React.SyntheticEvent<HTMLIFrameElement>) => {
      const iframeWindow = e.currentTarget.contentWindow;
      if (!iframeWindow) return;

      if (html !== null && portGrantedForRef.current === html) {
        // 同一文書での2回目の load = 自己ナビゲーション。port を渡さず遮断する
        portRef.current?.close();
        portRef.current = null;
        setError(m.board.navigationBlocked);
        return;
      }
      portGrantedForRef.current = html;

      // 前回の port が残っていれば閉じてから張り替える。古い port に頼んだコピーは返らない
      portRef.current?.close();
      settleCopy(null);

      const channel = new MessageChannel();
      portRef.current = channel.port1;
      channel.port1.onmessage = (event: MessageEvent) => {
        if (
          handleDiagramPinchMessage(event.data, setZoom, point => {
            zoomAnchorRef.current = point;
          })
        ) {
          return;
        }
        if (
          handleDiagramOpenLinkMessage(event.data, message => {
            // ボード iframe は opaque origin なので、親 (同一オリジン) が代わりに
            // 自分の window へ送る。useViewerTabs が端末リンクと同じ経路で受ける
            window.postMessage(message, window.location.origin);
          })
        ) {
          return;
        }
        const slot = readBoardLastReplySlot(event.data);
        if (slot !== undefined) {
          setLastReplySlot(slot);
          return;
        }
        if (isBoardNextPickMessage(event.data)) {
          const current = getBoardNextActions(targetRef.current.sessionId);
          const action = readBoardNextPick(event.data, current);
          if (action) current?.pick(action);
          return;
        }
        const todoAction = readBoardTodoActionMessage(event.data);
        if (todoAction) {
          handleBoardTodoAction(todoAction.id, todoAction.action);
          return;
        }
        const scroll = readDiagramScrollMessage(event.data);
        if (scroll) {
          scrollPositionRef.current = scroll;
          return;
        }
        const copy = readDiagramCopyMessage(event.data);
        if (copy) {
          // 諦めたあとに届いた、前の頼みへの返事は捨てる
          if (copy.id === pendingCopyRef.current?.id) {
            settleCopy(copy.kind === "picture" ? copy.dataUrl : null);
          }
          return;
        }
        const image = readDiagramImageMessage(event.data);
        if (image) {
          setZoomedImage(image);
          return;
        }
        // 図の上の手書き。画像を保存して会話の入力欄へ添付する (送信は人が押す)。
        // 結果は層へ返す: 添付できたら層は線を消し、できなければ線を残す
        const sketchState = readDiagramSketchStrokesMessage(event.data);
        if (sketchState) {
          sketchRef.current = sketchState;
          return;
        }
        const sketch = readDiagramSketchMessage(event.data);
        if (!sketch) return;
        const reply = (ok: boolean) =>
          channel.port1.postMessage({ type: "ark:diagram-sketch-result", ok });
        const target = targetRef.current;
        if (sketch.kind === "error" || !target.socket || !target.relPath) {
          toast.error(m.board.sketch.failed);
          reply(false);
          return;
        }
        const relPathAtSend = target.relPath;
        uploadSketch(target.socket, target.sessionId, sketch.base64).then(
          imagePath => {
            requestChatDraft(
              target.worktreePath,
              buildSketchDraft(imagePath, relPathAtSend)
            );
            toast.success(m.board.sketch.attached);
            // 送っている間に図が読み直されていても、添付した線を新しい層へ返さない。
            // 別の図へ移っていたら、その図の線には触らない
            if (targetRef.current.relPath === relPathAtSend) {
              sketchRef.current = EMPTY_SKETCH;
              portRef.current?.postMessage({
                type: "ark:diagram-sketch-restore",
                ...EMPTY_SKETCH,
              });
            }
            reply(true);
          },
          (error: unknown) => {
            toast.error(
              m.board.sketch.uploadFailed(
                error instanceof Error ? error.message : String(error)
              )
            );
            reply(false);
          }
        );
      };

      // targetOrigin に "*" を使う理由:
      // この iframe は sandbox="allow-scripts"（allow-same-origin 無し）+
      // srcDoc なので不透明オリジンを持ち、event.origin は常に "null" になる
      // （実測済み）。そのため postMessage 側も具体的な targetOrigin を
      // 指定できない。ただし送信先は `iframeWindow`、つまりこの DiagramPane が
      // 自分で srcDoc に書き込んだ文書そのものであり、宛先は window 参照の
      // 時点で一意に特定できている（他のタブ/フレームに渡る余地が無い）。
      // "*" は「誰でも受け取ってよい」という意味ではなく、
      // 「相手のオリジン文字列を検証できない（検証不要）」という意味に限られる。
      iframeWindow.postMessage({ type: "ark:diagram-init" }, "*", [
        channel.port2,
      ]);
      // 層は init を受けてから port を読み始めるので、init のあとに送ったものは順に届く。
      channel.port1.postMessage({
        type: "ark:diagram-sketch-labels",
        labels: sketchLabels(),
      });
      if (sketchRef.current.strokes.length > 0 || sketchRef.current.drawing) {
        channel.port1.postMessage({
          type: "ark:diagram-sketch-restore",
          ...sketchRef.current,
        });
      }
      // 図に描かれたTODOの状態。新しい port には、前に送ったものも送り直す
      sentTodoStateRef.current = null;
      sendTodoState();
      sendNextActions();
      // 新しい文書の目印はまだ知らない。知らせが届くまで重ねない
      setLastReplySlot(null);
      channel.port1.postMessage(
        boardLastReplySpaceMessage(lastReplySpaceRef.current)
      );
      // 同じ図の読み直しなら、見ていた場所へ戻す
      if (scrollPositionRef.current) {
        channel.port1.postMessage({
          type: "ark:diagram-restore-scroll",
          ...scrollPositionRef.current,
        });
      }
    },
    [html, settleCopy, handleBoardTodoAction, sendTodoState, sendNextActions]
  );

  // await を挟まずにクリップボードへ書き始める (Safari はクリックから切れると拒む)
  const handleCopyImage = useCallback(() => {
    const port = portRef.current;
    if (!port || !relPath || pendingCopyRef.current) return;
    copyIdRef.current += 1;
    const id = copyIdRef.current;
    const picture = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => settleCopy(null), COPY_IMAGE_TIMEOUT_MS);
      pendingCopyRef.current = { id, resolve, reject, timer };
    }).then(pngDataUrlToBlob);
    port.postMessage({ type: "ark:diagram-copy-request", id });
    setCopyingImage(true);
    void copyImageToClipboard(picture, diagramImageFileName(relPath)).then(
      result => {
        setCopyingImage(false);
        if (result === "copied") toast.success(m.board.copyImage.copied);
        else if (result === "downloaded")
          toast.info(m.board.copyImage.downloaded);
        else toast.error(m.board.copyImage.failed);
      }
    );
  }, [relPath, settleCopy]);

  // 図を見せていない間は図の中の層が動かないので、TODOは親が同じボタンで並べる
  const fallbackTodos = boardTodos ? (
    <BoardTodoList
      items={boardTodoMessage(boardTodos, worktreePath).items}
      onAction={handleBoardTodoAction}
    />
  ) : null;

  return (
    <div ref={rootRef} className="relative flex h-full flex-col">
      {zoomedImage && (
        <DiagramImageZoom image={zoomedImage} onClose={closeZoomedImage} />
      )}
      {!embedded && (
        <DiagramSwitcher
          diagrams={diagrams}
          currentRelPath={relPath}
          openKey={openKey}
          onSelect={selectedRelPath =>
            onSelectDiagram(selectedRelPath, worktreePath)
          }
          listLoading={listLoading}
          listError={listError}
          onRetry={() => setListRefreshKey(key => key + 1)}
          onDelete={handleDelete}
          isConnected={isConnected}
          isDeleting={isDeleting}
          notice={deleteMessage}
          onCopyImage={
            relPath && html !== null && !error ? handleCopyImage : undefined
          }
          copyingImage={copyingImage}
        />
      )}
      {!embedded && deleteMessage && (
        <div
          className="shrink-0 whitespace-pre-line border-b border-destructive/20 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          role="status"
        >
          {deleteMessage}
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        {embedded && (!relPath || error || html === null) ? null : !relPath ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 overflow-y-auto p-4 text-sm text-muted-foreground">
            {getDiagramEmptyState(diagrams.length)}
            {fallbackTodos}
          </div>
        ) : error ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 overflow-y-auto p-4 text-sm text-destructive">
            {error}
            {fallbackTodos}
          </div>
        ) : html === null ? (
          <div className="flex h-full items-center justify-center p-4 text-sm text-muted-foreground">
            {m.board.loading}
          </div>
        ) : (
          <div className="flex h-full flex-col">
            <DiagramViewport
              relPath={relPath}
              html={html}
              zoom={zoom}
              zoomAnchor={zoomAnchorRef}
              onIframeLoad={handleIframeLoad}
              overlay={
                lastReply && lastReplySlot ? (
                  <div style={lastReplyOverlayStyle(lastReplySlot, zoom)}>
                    <LastReplyOverlay
                      reply={lastReply}
                      sessionId={sessionId}
                      maxHeight={
                        lastReplySlot.viewportHeight *
                        LAST_REPLY_MAX_HEIGHT_RATIO
                      }
                      onHeightChange={setLastReplyHeight}
                    />
                  </div>
                ) : null
              }
            />
          </div>
        )}
      </div>
      <AlertDialog
        open={todoFinishTarget !== null}
        onOpenChange={open => {
          if (!open) setTodoFinishTarget(null);
        }}
      >
        <AlertDialogContent className="w-[calc(100%-2rem)] max-w-md mx-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {m.todo.finishStartedConfirmTitle}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {todoFinishTarget
                ? m.todo.finishStartedConfirm(todoFinishTarget.label)
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col gap-2 sm:flex-row">
            <AlertDialogCancel className="h-12 md:h-10">
              {m.common.cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90 h-12 md:h-10"
              onClick={() => {
                if (todoFinishTarget) {
                  boardTodosRef.current?.finishStarted(
                    todoFinishTarget.todo,
                    todoFinishTarget.path
                  );
                }
                setTodoFinishTarget(null);
              }}
            >
              {m.todo.finishStartedConfirmAction}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
