/**
 * SplitViewPane - PC用セッションビュー (上部バー + 会話 + 右の作業エリア + 端末の窓)
 *
 * 左のパネルは会話 (SplitChatPane) を出す。いまの会話の地図 (Claude が毎ターン描き直す
 * `conversation-map.diagram.html`) があれば、会話の履歴を隠して地図を出し、その下に入力欄まわり
 * (質問のカード、作業中の表示、端末の帯、入力欄) だけを置く。地図の上にはClaudeの最後の返答だけを
 * 出す (どれを出すかは last-reply.ts)。会話の現在地を地図で見て、ほかの履歴が要るときは端末で読む。
 * 返答には高さの上限を付けて中でスクロールさせ、地図を押し出さない。地図かどうかの決まりは
 * useConversationMap.ts、上部バーの「地図」で隠せる。モバイルは MobileSessionView.tsx の
 * 会話モードで同じ形にする。
 * 端末 (ttyd) は左のパネルの中には置かず、
 * セッションの画面全体に重ねる窓 (FloatingTerminal) の中に置く。
 * - 端末への入口は、会話の入力欄の上の帯 (画面末尾を覗く帯。SplitChatPane が描く)。
 *   帯を押すと窓が開く。窓の枠と閉じ方の決まりは FloatingTerminal.tsx にある
 * - Claudeが質問 (AskUserQuestion) を出したら、窓を自動で開く。質問には端末で答える
 *   (決まりは useOpenTerminalOnAuq.ts)
 * - 窓を左のパネルではなくセッションの画面全体に重ねるのは、左のパネルが360pxまで
 *   縮むため (その中では端末が狭い)
 * - 端末 (TerminalPane) は1つだけを常にマウントし、窓を閉じている間は hidden で残す。
 *   端末 (GhosttyTerminal) はアンマウントすると、ttydへのつなぎ直しになる
 * - 窓の開閉はこの部品の中だけで持ち、保存しない。このセッションが選ばれなくなったら
 *   閉じ、選び直しても閉じたまま
 * - 開いたら端末へ、閉じたら会話の入力欄へフォーカスを移す。窓を開いている間は、
 *   会話の入力欄にフォーカスを残さない (打ったキーが会話に入り、Enterで送られるため)。
 *   端末がまだ無い (セッションの起動中) ときは窓の枠に置き、端末が現れたら
 *   端末へ移す。窓の上端の操作を押したあとも端末へ戻す (続くEnterやSpaceで、
 *   同じボタンをもう一度押さないように)
 * - 端末の画面末尾 (`liveTail`) は1秒ごとに届き、そのたびにこの部品は描画し直す。
 *   画面末尾を使うのは会話の帯だけなので、端末 (メモ化したTerminalPane) には
 *   同一性の変わらないpropsだけを渡し、描画し直させない。親が毎回作り直して渡す関数は
 *   useStableCallback で包んでから渡す
 * - 会話は、窓の開閉に関係なく、選択中のセッションの1枚だけがJSONLを購読する。
 *   端末がwindowで受けるファイルのD&Dとttydの自動の貼り直しは、窓が開いている
 *   選択中の1枚だけに絞る (見えていない端末に効かせない)
 *
 * 上部バーは1本で、左にセッションの主ラベル・ブランチ・状態チップ、右に1タップの操作
 * (メッセージのショートカット)・作業エリアの開閉 (「パネル」) と `…` メニュー
 * (SessionHeaderMenu)。`…` にはセッション全体の操作 (削除) だけを残す。
 * 端末専用の操作 (バッファのコピー / 端末の再読み込み / 入力バーの表示) は、端末の窓の
 * 上端のバーに置き、TerminalPaneHandle経由でTerminalPaneに頼む。
 * ファイルの添付と画像の貼り付けは、会話の入力欄が担う。
 *
 * 右側は作業エリア 1 つで、上端のタブ「図 / ファイル / Git」で中身を切り替える。
 * 並びは 左 | 作業エリア で、リサイザは 1 本。
 * - 「図」の中身は DiagramPane。作業エリアを閉じると外す。
 *   「ファイル」のタブを見ている間は外さずに hidden で残す (iframe を作り直さない)
 * - 「ファイル」の中身は呼び出し側が `filePane` で渡す (SplitViewPane は中身を知らない)。
 *   初めて実際に見せるまでマウントせず、1 度見せたら、タブを替えても作業エリアを
 *   閉じても外さずに hidden で残す (外すと未保存の編集が消える)。
 *   見えているかは `filePane(visible)` で伝える
 * - 「Git」の中身も呼び出し側が `gitPane` で渡す。マウントの扱いは「ファイル」と同じ
 *   (初めて見せるまでマウントせず、見せたあとは hidden で残す)。
 *   自動で「Git」へ替えることは無い
 * - TODOのタブは持たない。分岐TODOは「図」の上で見せ、未完了の件数を「図」のタブに出す
 * - ピーク: 図のコードリンクを踏むと、タブは替えずに「図」の本体を左右に割り、
 *   図の横へコードを出す。中身は呼び出し側が `peek` で渡す。作業エリアを閉じても
 *   外さない (未保存の編集を保つ)
 * - 自動で開く: 図の activation id が変わる / `peekSeq` が増える → 開いて「図」へ。
 *   `fileOpenSeq` が増える → 開いて「ファイル」へ。どれもマウント時の値では開かない
 * - 幅を持つのは左ペインで、作業エリアは残りを埋める (ピークやタブの切り替えで
 *   会話の幅を動かさない)。制約は lib/split-pane-widths.ts (左 360 / 作業エリア 360 の最小幅)
 * - ドラッグ中は左ペインも作業エリアも pointer-events-none にする (図は iframe)
 *
 * - diagram は TerminalPane のタブ機構から外れ、作業エリア専属
 *   （タブ自体は sessionTabs 上には残るが、非表示のまま「開いている印」として使う）
 * - 作業エリアの幅・開閉・タブは localStorage に永続化
 */

import type {
  BridgeSessionStatus,
  ClientToServerEvents,
  DiagramDeleteResponse,
  DiagramListItem,
  ManagedSession,
  MessageShortcut,
  PlanLimits,
  ServerToClientEvents,
  SpecialKey,
  Worktree,
} from "@ark/shared";
import { Copy, Keyboard, Map as MapIcon, RefreshCw, X } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { Socket } from "socket.io-client";
import { useOpenTerminalOnAuq } from "@/hooks/useOpenTerminalOnAuq";
import { m } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  CONVERSATION_MAP_REL_PATH,
  conversationStartOf,
  useConversationMap,
} from "../hooks/useConversationMap";
import { useStableCallback } from "../hooks/useStableCallback";
import { focusInput } from "../lib/focus-input";
import type { JsonlParsedEvent } from "../lib/jsonl-event-parser";
import { type LastReply, lastReplyOf, sameLastReply } from "../lib/last-reply";
import {
  inputBarToggleLabel,
  resolveSessionHeaderLabels,
  type TerminalWindowAction,
  terminalWindowActions,
} from "../lib/session-header";
import { fitLeftWidth, LEFT_DEFAULT_WIDTH } from "../lib/split-pane-widths";
import { resolveStatusKey } from "../lib/status-tone";
import { VIEW_MODE_ICONS } from "../lib/view-mode-icons";
import { DiagramPane } from "./DiagramPane";
import { FloatingTerminal } from "./FloatingTerminal";
import { MessageShortcutManagerDialog } from "./MessageShortcutManagerDialog";
import { MessageShortcutQuickButton } from "./MessageShortcutQuickButton";
import { SessionHeaderMenu } from "./SessionHeaderMenu";
import { LastReplyCard, SplitChatPane } from "./SplitChatPane";
import { StatusChip } from "./StatusChip";
import {
  TerminalPane,
  type TerminalPaneHandle,
  type ViewerTab,
} from "./TerminalPane";

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

// 左ペイン (会話) の幅。作業エリアは残りを埋める
const STORAGE_KEY_LEFT_WIDTH = "ark-split-left-width";
// 作業エリアの開閉。キーの名前は、右ペインが図だけだった頃のものを引き継ぐ
const STORAGE_KEY_SHOW_WORK_AREA = "ark-split-show-board";
const STORAGE_KEY_RIGHT_TAB = "ark-split-right-tab";

type RightTab = "board" | "files" | "git";

const RIGHT_TABS: readonly {
  value: RightTab;
  label: string;
  icon: (typeof VIEW_MODE_ICONS)[keyof typeof VIEW_MODE_ICONS];
}[] = [
  { value: "board", label: m.chat.panel.tabBoard, icon: VIEW_MODE_ICONS.board },
  { value: "files", label: m.chat.panel.tabFiles, icon: VIEW_MODE_ICONS.files },
  { value: "git", label: "Git", icon: VIEW_MODE_ICONS.git },
];

/** 上部バーの1タップ操作と `…`、端末の窓の操作に共通の見た目 (32px・角丸・押すと紙色) */
const HEADER_ICON_BUTTON =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground";

interface SplitViewPaneProps {
  socket: TypedSocket | null;
  isConnected: boolean;
  listDiagrams: (worktreePath: string) => Promise<DiagramListItem[]>;
  deleteDiagram: (
    sessionId: string,
    relPath: string,
    expectedTracked: boolean
  ) => Promise<DiagramDeleteResponse>;
  session: ManagedSession;
  /**
   * このセッションが現在選択中か。SplitViewPane は Dashboard で全セッション
   * ぶんが常時マウントされる（非選択は `hidden`）ため、会話ビューの JSONL
   * 購読と、端末の窓まわりの処理をこれで絞る。偽になったら端末の窓を閉じる
   */
  isActive: boolean;
  /** session:previews 由来のセッション状態（会話ビューの busy / AWAITING 表示） */
  bridgeStatus?: BridgeSessionStatus;
  /** AWAITING 時の確認 UI 生テキスト（会話ビューのバナー表示） */
  awaitingText?: string;
  /** 端末の画面末尾（会話の入力欄の上の帯に出す） */
  liveTail?: string;
  /** プランの使用量（入力欄の横に出す） */
  planLimits?: PlanLimits;
  worktree: Worktree | undefined;
  /** 所属リポジトリの名前。表示名が無いときの主ラベル */
  repoName?: string;
  /** サイドバーで設定したworktreeの表示名。未設定はnull */
  displayName?: string | null;
  tabs: ViewerTab[];
  activeTabIndex: number;
  onTabSelect: (index: number) => void;
  onTabClose: (index: number) => void;
  onSelectDiagram: (relPath: string, worktreePath: string) => void;
  onSendMessage: (message: string) => void;
  onSendKey: (key: SpecialKey) => void;
  onDeleteSession: () => void;
  onUploadFile?: (data: {
    base64Data: string;
    mimeType: string;
    originalFilename?: string;
  }) => Promise<{ path: string; filename: string; originalFilename?: string }>;
  onCopyBuffer?: () => Promise<string | null>;
  messageShortcuts: MessageShortcut[];
  onCreateShortcut: (message: string) => void;
  onUpdateShortcut: (id: string, patch: { message?: string }) => void;
  onDeleteShortcut: (id: string) => void;
  /**
   * 「ファイル」のタブの中身。Dashboard が FilePane を渡す (SplitViewPane は中身を知らない)。
   * 渡さなければ「ファイル」のタブを出さない。
   * visible は「作業エリアが開いていて、ファイルのタブで、このセッションが選択中」。
   * 見えていない間もマウントしたままなので、中身はこれを見て購読などを絞る
   */
  filePane?: (visible: boolean) => ReactNode;
  /**
   * 「Git」のタブの中身。Dashboard が GitPane を渡す。渡さなければ「Git」のタブを出さない。
   * visible は「作業エリアが開いていて、Git のタブで、このセッションが選択中」。
   * 「ファイル」と同じく、1 度見せたら見えていない間もマウントしたまま
   */
  gitPane?: (visible: boolean) => ReactNode;
  /**
   * 未完了の分岐TODOの件数。「図」のタブの横に出す (0 なら出さない)。
   * TODOはタブで一覧にせず、図の上で見せる (board-todo.ts)
   */
  todoOpenCount?: number;
  /** live なファイルオープンのたびに増える数。増えたら作業エリアを開いて「ファイル」へ替える */
  fileOpenSeq?: number;
  /**
   * ピーク (図の横に出すコード) の中身。null / 未指定なら出さない。
   * visible は「作業エリアが開いていて、図のタブで、このセッションが選択中」
   */
  peek?: ((visible: boolean) => ReactNode) | null;
  /** ピークを開くたびに増える数。増えたら作業エリアを開いて「図」へ替える */
  peekSeq?: number;
}

function readSavedWidth(key: string): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function readSavedFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function readSavedRightTab(): RightTab {
  try {
    const saved = localStorage.getItem(STORAGE_KEY_RIGHT_TAB);
    // 以前の「TODO」のタブの保存値は、TODOを見せる「図」として読む
    return saved === "files" || saved === "git" ? saved : "board";
  } catch {
    return "board";
  }
}

function writeSaved(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 保存できなくても動作には影響しない
  }
}

/**
 * 親が渡す通し番号が前回より増えたときだけ onIncrease を呼ぶ。初回マウントの値では
 * 呼ばない (保存された開閉状態に従う)。
 * effect ではなく描画中に呼ぶ: 作業エリアの中身は hidden で残っているので、effect で
 * 開くと 1 コミットだけ display:none のままエディタが行へスクロールしようとし、
 * 行指定のスクロールが効かない。onIncrease には setState だけを書くこと
 */
function useSeqIncrease(seq: number | undefined, onIncrease: () => void): void {
  const [seen, setSeen] = useState(seq);
  if (seq !== seen) {
    setSeen(seq);
    if (seq !== undefined && seen !== undefined && seq > seen) onIncrease();
  }
}

/** useSeqIncrease と同じ条件で、描画のあとに副作用 (localStorage への保存) を流す */
function useSeqIncreaseEffect(
  seq: number | undefined,
  onIncrease: () => void
): void {
  const prevRef = useRef(seq);
  const onIncreaseRef = useRef(onIncrease);
  onIncreaseRef.current = onIncrease;
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = seq;
    if (seq !== undefined && prev !== undefined && seq > prev) {
      onIncreaseRef.current();
    }
  }, [seq]);
}

export function SplitViewPane(props: SplitViewPaneProps) {
  // セッションの画面全体。端末の窓を重ねる基準で、フォーカスの移し先もこの中から探す
  const rootRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // 利用者が選んだ左ペインの幅。コンテナが狭くて収まらない間も、この値は変えない
  // (ウィンドウを広げ直したら元の幅に戻す)
  const [leftWidth, setLeftWidth] = useState<number>(
    () => readSavedWidth(STORAGE_KEY_LEFT_WIDTH) ?? LEFT_DEFAULT_WIDTH
  );
  // ドラッグ中は左ペインも作業エリアも pointer-events-none にする
  const [isDragging, setIsDragging] = useState(false);
  const [showWorkArea, setShowWorkArea] = useState<boolean>(() =>
    readSavedFlag(STORAGE_KEY_SHOW_WORK_AREA)
  );
  const [savedRightTab, setRightTab] = useState<RightTab>(readSavedRightTab);
  // 左ペインの幅をコンテナに収めるために持つ。0 は未計測
  const [containerWidth, setContainerWidth] = useState(0);
  const renderedLeftWidth = fitLeftWidth(containerWidth, leftWidth);
  // mouseup から最新の幅を読むため（購読を張り直さずに済ませる）
  const leftWidthRef = useRef(leftWidth);
  leftWidthRef.current = leftWidth;

  const hasFilePane = props.filePane !== undefined;
  const hasGitPane = props.gitPane !== undefined;
  // 中身を渡されていないタブは出さず、選べない
  const rightTabs = RIGHT_TABS.filter(
    tab =>
      tab.value === "board" ||
      (tab.value === "files" && hasFilePane) ||
      (tab.value === "git" && hasGitPane)
  );
  const rightTab: RightTab = rightTabs.some(t => t.value === savedRightTab)
    ? savedRightTab
    : "board";
  const boardTabActive = rightTab === "board";
  // 「ファイル」の中身が実際に見えているか (非選択のセッションは Dashboard が hidden にする)
  const filePaneVisible =
    showWorkArea && rightTab === "files" && props.isActive;
  // 1 度見せた「ファイル」は、タブを替えても閉じても外さない (未保存の編集と undo 履歴を保つ)。
  // 見せたことの無いセッションではマウントしない (開いてもいないファイルを読まない)
  const [fileEverShown, setFileEverShown] = useState(filePaneVisible);
  if (filePaneVisible && !fileEverShown) setFileEverShown(true);
  // 「Git」も同じ扱い。見せたことの無いセッションでは git を呼ばず、1 度見せたら
  // 読み込んだ一覧と選択を保つ
  const gitPaneVisible = showWorkArea && rightTab === "git" && props.isActive;
  const [gitEverShown, setGitEverShown] = useState(gitPaneVisible);
  if (gitPaneVisible && !gitEverShown) setGitEverShown(true);
  // 図は、作業エリアを開いてから「図」のタブを 1 度見せるまでマウントしない
  // (隠れたまま iframe を読み込ませない)。見せたあとはタブを替えても hidden で残し、
  // 作業エリアを閉じたら外す (右ペインが図だけだった頃と同じ)
  const [boardShown, setBoardShown] = useState(showWorkArea && boardTabActive);
  if (!showWorkArea && boardShown) setBoardShown(false);
  else if (showWorkArea && boardTabActive && !boardShown) setBoardShown(true);

  const peek = props.peek ?? null;
  const peekVisible = showWorkArea && boardTabActive && props.isActive;
  // 端末の窓の開閉。保存せず、このセッションが選ばれなくなったら閉じる
  // (選び直したときに、開いたままの窓が残っていないように描画中に戻す)
  const [terminalOpen, setTerminalOpen] = useState(false);
  if (!props.isActive && terminalOpen) setTerminalOpen(false);
  const openTerminal = useCallback(() => setTerminalOpen(true), []);
  const closeTerminal = useCallback(() => setTerminalOpen(false), []);
  const openTerminalOnAuq = useOpenTerminalOnAuq(props.isActive, openTerminal);

  // 開いたら端末へ、閉じたら会話の入力欄へフォーカスを移す。focusInput は、窓が開いて
  // いれば端末 (フォーカスを受けられなければ窓の枠) を、閉じていれば会話の入力欄を選ぶ
  // 選択が外れて閉じたときは、見えていないペインなのでフォーカスに触らない
  const isActiveRef = useRef(props.isActive);
  isActiveRef.current = props.isActive;
  const moveFocusAfterToggle = useCallback(() => {
    if (!isActiveRef.current || !rootRef.current) return;
    focusInput(rootRef.current);
  }, []);

  // 窓を開いている間に端末が現れたら (セッションの起動が済んだら)、窓の枠に
  // 置いてあったフォーカスを端末へ移す。利用者がほかへ移したフォーカスは奪わない
  const hasTerminalFrame = Boolean(
    props.session.ttydUrl || props.session.ttydPort
  );
  useEffect(() => {
    if (!terminalOpen || !hasTerminalFrame) return;
    const root = rootRef.current;
    const focused = document.activeElement;
    if (
      root &&
      isActiveRef.current &&
      focused instanceof HTMLElement &&
      root.contains(focused) &&
      focused.getAttribute("data-focus-target") === "terminal-window"
    ) {
      focusInput(root);
    }
  }, [terminalOpen, hasTerminalFrame]);

  // 窓の上端の操作を押したあと、フォーカスを端末へ戻す。描画のあとに移すのは、
  // 押したボタンの処理 (入力バーの出し入れなど) が描画に出たあとで移し先を選ぶため
  const [terminalFocusSeq, setTerminalFocusSeq] = useState(0);
  const refocusTerminal = useCallback(
    () => setTerminalFocusSeq(seq => seq + 1),
    []
  );
  useEffect(() => {
    if (terminalFocusSeq > 0) moveFocusAfterToggle();
  }, [terminalFocusSeq, moveFocusAfterToggle]);

  // 端末 (TerminalPane) へ渡す関数。親は描画のたびに作り直して渡してくるので、
  // 同一性の変わらない関数で包む (冒頭のコメントを参照)
  const terminalOnTabSelect = useStableCallback(props.onTabSelect);
  const terminalOnTabClose = useStableCallback(props.onTabClose);
  const terminalOnSendMessage = useStableCallback(props.onSendMessage);
  const terminalOnSendKey = useStableCallback(props.onSendKey);
  const terminalOnUploadFile = useStableCallback(props.onUploadFile);
  const terminalOnCopyBuffer = useStableCallback(props.onCopyBuffer);

  // 端末専用の操作は、窓の上端のボタンからTerminalPaneに頼む。入力バーの表示は、
  // ボタンの文言と押下状態 (aria-pressed) のためにTerminalPaneから知らせてもらう
  const terminalRef = useRef<TerminalPaneHandle>(null);
  const [terminalInputBarVisible, setTerminalInputBarVisible] = useState(false);
  // ショートカットの管理ダイアログは1タップのボタンから開く。ボタン側に持たせると
  // メニューが閉じた時点でダイアログごと消えるので、ここ (バーの外) に置く
  const [showShortcutManager, setShowShortcutManager] = useState(false);

  // 端末の窓の上端に並べる操作。どれを出すかの判断はlib/session-header.tsに寄せる
  const windowActions = terminalWindowActions({
    canCopyBuffer: props.onCopyBuffer !== undefined,
  });
  const inputBarLabel = inputBarToggleLabel(terminalInputBarVisible);
  // Recordにして、TerminalWindowActionを足したときの描き忘れを型で拾う
  const windowActionItems: Record<TerminalWindowAction, ReactNode> = {
    "copy-buffer": (
      <button
        key="copy-buffer"
        type="button"
        aria-label={m.chat.terminal.copyBuffer}
        title={m.chat.terminal.copyBuffer}
        onClick={() => {
          terminalRef.current?.copyBuffer();
          refocusTerminal();
        }}
        className={HEADER_ICON_BUTTON}
      >
        <Copy className="size-5" aria-hidden="true" />
      </button>
    ),
    "reload-terminal": (
      <button
        key="reload-terminal"
        type="button"
        aria-label={m.chat.terminal.reload}
        title={m.chat.terminal.reload}
        onClick={() => {
          terminalRef.current?.reload();
          refocusTerminal();
        }}
        className={HEADER_ICON_BUTTON}
      >
        <RefreshCw className="size-5" aria-hidden="true" />
      </button>
    ),
    // 出したままにできる操作なので、今の状態を押下状態 (aria-pressed) で示す
    "toggle-input-bar": (
      <button
        key="toggle-input-bar"
        type="button"
        aria-label={inputBarLabel}
        aria-pressed={terminalInputBarVisible}
        title={inputBarLabel}
        onClick={() => {
          terminalRef.current?.toggleInputBar();
          // 出すときは、入力バーが自分の入力欄へフォーカスを移す (TerminalPane)。
          // 隠すときは行き場が無くなるので、端末へ戻す
          if (terminalInputBarVisible) refocusTerminal();
        }}
        // text-muted-foreground と競合するので、cn (tailwind-merge) で解決させる
        className={cn(
          HEADER_ICON_BUTTON,
          terminalInputBarVisible && "bg-muted text-foreground"
        )}
      >
        <Keyboard className="size-5" aria-hidden="true" />
      </button>
    ),
  };

  // 会話の地図。読み込んだ会話の最初の行の時刻より後に書かれた地図だけを出す
  const [conversationStartMs, setConversationStartMs] = useState<number | null>(
    null
  );
  // 地図の上に出す最後の返答。同じ返答なら state を替えない (イベント列が届くたびに描画し直させない)
  const [lastReply, setLastReply] = useState<LastReply | null>(null);
  const handleChatEvents = useCallback((events: JsonlParsedEvent[]) => {
    setConversationStartMs(conversationStartOf(events));
    const next = lastReplyOf(events);
    setLastReply(prev => (sameLastReply(prev, next) ? prev : next));
  }, []);
  const conversationMap = useConversationMap({
    socket: props.socket,
    isConnected: props.isConnected,
    worktreePath: props.session.worktreePath,
    listDiagrams: props.listDiagrams,
    conversationStartMs,
  });
  const [mapHidden, setMapHidden] = useState(false);
  const showConversationMap = conversationMap && !mapHidden;

  const labels = resolveSessionHeaderLabels({
    displayName: props.displayName,
    repoName: props.repoName,
    branch: props.worktree?.branch,
    worktreePath: props.session.worktreePath,
  });

  // 現在図は session ごとに最大1件。diagram タブは左タブバーから除外され、
  // ここでのみ参照する。
  const diagramTab = props.tabs.find(t => t.type === "diagram");

  // current diagram の activation id が変わったら作業エリアを開いて「図」のタブへ替える。
  // tabs は session 単位でスコープされているため、他セッションの変化には反応しない。
  // 同じ relPath の board_open でも id は新しくなるため再表示できる。
  //
  // 「lastDiagramPath からの復元」除外について:
  // このコンポーネントは Dashboard.tsx で全セッション分が session.id をキーに
  // 常時マウントされている（selectedSessionId でなくても hidden で存在し続ける）。
  // ページロード直後、対象セッションが sessions に現れた最初のレンダーでは
  // props.tabs はまだ [terminal] のみ（sessionTabs の復元用 setState は
  // Dashboard 側の別 effect で非同期に行われるため、同一コミットには乗らない）。
  // そのため「マウント時点で図タブが既にあれば増加とみなさない」という直感的な
  // 前提は成り立たない ― prevBoardCountRef は常にマウント直後は 0 から始まり、
  // 直後に復元 openDiagramTab が発火すると 0→1 の「増加」として観測されてしまう。
  // ここでは live な board_open / user switch だけを自動表示したいので、
  // restoredOnLoad タグの付いた復元タブは除外する
  // （タグは openDiagramTab の呼び出し元 = Dashboard.tsx の復元 effect が付与する）。
  const prevDiagramIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const currentId = diagramTab?.id;
    if (
      currentId !== undefined &&
      currentId !== prevDiagramIdRef.current &&
      diagramTab?.restoredOnLoad !== true
    ) {
      setShowWorkArea(true);
      setRightTab("board");
    }
    prevDiagramIdRef.current = currentId;
  }, [diagramTab]);

  // fileOpenSeq が増えたら（live なファイルオープン・ピークの昇格）「ファイル」を、
  // peekSeq が増えたら（図のコードリンク）「図」を、作業エリアごと開いて見せる
  useSeqIncrease(props.fileOpenSeq, () => {
    setShowWorkArea(true);
    setRightTab("files");
  });
  useSeqIncreaseEffect(props.fileOpenSeq, () => {
    writeSaved(STORAGE_KEY_SHOW_WORK_AREA, "1");
    writeSaved(STORAGE_KEY_RIGHT_TAB, "files");
  });
  useSeqIncrease(props.peekSeq, () => {
    setShowWorkArea(true);
    setRightTab("board");
  });
  useSeqIncreaseEffect(props.peekSeq, () => {
    writeSaved(STORAGE_KEY_SHOW_WORK_AREA, "1");
    writeSaved(STORAGE_KEY_RIGHT_TAB, "board");
  });

  // コンテナ幅を追い、左ペインの幅を最小幅の制約内に収める（作業エリアの表示中のみ意味あり）
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !showWorkArea) return;
    const observer = new ResizeObserver(() => {
      const total = el.clientWidth;
      if (total > 0) setContainerWidth(total);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [showWorkArea]);

  const handleResizerMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: MouseEvent) => {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      // 左ペインの幅 = コンテナ左端からカーソルまでの距離
      setLeftWidth(fitLeftWidth(rect.width, e.clientX - rect.left));
    };
    const onUp = () => {
      setIsDragging(false);
      writeSaved(STORAGE_KEY_LEFT_WIDTH, String(leftWidthRef.current));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [isDragging]);

  const handleToggleWorkArea = useCallback(() => {
    setShowWorkArea(prev => {
      const next = !prev;
      writeSaved(STORAGE_KEY_SHOW_WORK_AREA, next ? "1" : "0");
      return next;
    });
  }, []);

  const handleCloseWorkArea = useCallback(() => {
    setShowWorkArea(false);
    writeSaved(STORAGE_KEY_SHOW_WORK_AREA, "0");
  }, []);

  const selectRightTab = useCallback((tab: RightTab) => {
    setRightTab(tab);
    writeSaved(STORAGE_KEY_RIGHT_TAB, tab);
  }, []);

  // タブとパネルを結ぶ id。SplitViewPane はセッションごとに並んでマウントされるので、
  // useId で分ける
  const domId = useId();
  const rightTabDomId = (tab: RightTab) => `${domId}-tab-${tab}`;
  const rightPanelDomId = (tab: RightTab) => `${domId}-panel-${tab}`;

  /** ←/→ で隣のタブへ移る (選択とフォーカスを一緒に動かす) */
  const handleRightTabKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    const count = rightTabs.length;
    const nextIndex =
      e.key === "ArrowRight"
        ? (index + 1) % count
        : e.key === "ArrowLeft"
          ? (index - 1 + count) % count
          : null;
    if (nextIndex === null) return;
    e.preventDefault();
    if (nextIndex === index) return;
    const next = rightTabs[nextIndex].value;
    selectRightTab(next);
    document.getElementById(rightTabDomId(next))?.focus();
  };

  return (
    <div ref={rootRef} className="relative h-full flex flex-col">
      {/* 左のパネル (上部バー + 会話) と作業エリアのパネルを、すき間で離して
          並べる。区切りの線は引かない。すき間がそのままリサイザになる */}
      <div
        ref={containerRef}
        data-testid="split-view-body"
        className="flex-1 min-h-0 flex relative"
      >
        {/* 作業エリアを開いている間は左ペインが幅を持ち、作業エリアが残りを埋める。
            閉じている間は左ペインが全幅を使う */}
        <div
          data-testid="split-view-left"
          style={
            showWorkArea
              ? { width: renderedLeftWidth, flexShrink: 0 }
              : undefined
          }
          className={cn(
            "panel h-full min-w-0 flex flex-col overflow-hidden",
            !showWorkArea && "flex-1",
            isDragging && "pointer-events-none"
          )}
        >
          {/* 上部バー: 左 = 主ラベル・ブランチ・状態チップ、
          右 = 1タップの操作・作業エリアの開閉と `…` メニュー */}
          {/* 右側は中身の幅に縮め、残りを主ラベルに回す。

          狭いとき (コンテナ42rem未満) は「装飾から削る」順で畳む。
          1タップの操作は最後まで消さない:
          1. 文言を読み上げだけに残してアイコンにする (ブランチ・状態チップ・
             パネル)。`sr-only` は position:absolute なので、
             文字だけでなく flex の gap も消える
          2. それでも足りない分は左の箱が引き受ける。主ラベルが縮み、
             最後は `overflow-hidden` で箱の中に収める (上部バーは横に溢れない) */}
          {/* 上部バーは左のパネルの中にあるので、作業エリアを広げると幅が足りなくなる。
              そのときは右側の操作を2段目へ折り返す (切れて押せなくなるのを防ぐ)。
              左の箱は basis-0 なので、折り返すのは操作が収まらないときだけ。
              操作の並びだけでパネルの幅を超えるとき (860px のウィンドウで左が 168px に
              なる) は、並びの中でも折り返す */}
          <header className="@container min-h-12 shrink-0 flex flex-wrap items-center justify-end gap-x-3 gap-y-1 border-b border-border py-1.5 pl-4 pr-2">
            <div className="flex flex-1 basis-0 min-w-0 items-center gap-2.5 overflow-hidden">
              {/* 主ラベルを先に守り、ブランチから省略する。縮み率をブランチ側に
              大きく振ることで、ブランチが尽きるまで主ラベルは縮まない。
              主ラベルも縮めるのは、右側 (1タップの操作) が増えて左が
              狭まったとき、状態チップを押し出して上部バーからはみ出さないため */}
              <span
                className="min-w-0 max-w-[60%] truncate text-[15px] font-semibold tracking-[-0.01em]"
                title={labels.primary}
              >
                {labels.primary}
              </span>
              <span
                className="min-w-0 shrink-[999] truncate font-mono text-[12px] text-muted-foreground @max-2xl:sr-only"
                title={labels.branch}
              >
                {labels.branch}
              </span>
              <StatusChip
                statusKey={resolveStatusKey(true, props.bridgeStatus)}
                className="shrink-0"
                labelClassName="@max-2xl:sr-only"
              />
            </div>
            <div className="flex max-w-full flex-none flex-wrap min-w-0 items-center justify-end gap-1">
              {conversationMap && (
                <button
                  type="button"
                  onClick={() => setMapHidden(hidden => !hidden)}
                  aria-label={m.chat.panel.map}
                  aria-pressed={showConversationMap}
                  title={
                    showConversationMap
                      ? m.chat.panel.mapHide
                      : m.chat.panel.mapShow
                  }
                  className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors ${
                    showConversationMap
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  <MapIcon className="size-4.5" aria-hidden="true" />
                  <span className="@max-2xl:sr-only">{m.chat.panel.map}</span>
                </button>
              )}
              <MessageShortcutQuickButton
                shortcuts={props.messageShortcuts}
                onSendMessage={props.onSendMessage}
                onManage={() => setShowShortcutManager(true)}
                className={HEADER_ICON_BUTTON}
              />
              <button
                type="button"
                onClick={handleToggleWorkArea}
                aria-label={m.chat.panel.label}
                aria-pressed={showWorkArea}
                title={showWorkArea ? m.chat.panel.close : m.chat.panel.open}
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors ${
                  showWorkArea
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                <VIEW_MODE_ICONS.panel
                  className="size-4.5"
                  aria-hidden="true"
                />
                <span className="@max-2xl:sr-only">{m.chat.panel.label}</span>
              </button>
              <SessionHeaderMenu
                worktree={props.worktree}
                onDeleteSession={props.onDeleteSession}
              />
            </div>
          </header>

          {/* 最後の返答。地図の上に置き、長ければ中でスクロールする。地図の高さ (min-h-40) を
              残すため、窓が狭ければ返答のほうから縮める */}
          {showConversationMap && lastReply && (
            <LastReplyCard
              reply={lastReply}
              sessionId={props.session.id}
              className="min-h-16 max-h-[30%] shrink border-b border-border bg-background"
            />
          )}
          {/* 会話の地図。チャットの上に置き、チャットはその下に縮める */}
          {showConversationMap && (
            <div
              data-testid="conversation-map"
              className="flex min-h-40 flex-1 flex-col border-b border-border"
            >
              <DiagramPane
                embedded
                socket={props.socket}
                isConnected={props.isConnected}
                listDiagrams={props.listDiagrams}
                deleteDiagram={props.deleteDiagram}
                sessionId={props.session.id}
                worktreePath={props.session.worktreePath}
                relPath={CONVERSATION_MAP_REL_PATH}
                onSelectDiagram={props.onSelectDiagram}
              />
            </div>
          )}
          {/* 会話: JSONL tail のチャットビュー。入力欄 / 端末の帯 / AUQ カード /
              slash 補完 / ファイルアップロード / busy・AWAITING 表示を内包する。
              地図を出している間は履歴を隠し、入力欄まわりだけを地図の下に置く */}
          <div
            className={
              showConversationMap
                ? "flex max-h-[70%] min-h-0 shrink-0 flex-col overflow-hidden"
                : "min-h-0 flex-1 overflow-hidden"
            }
          >
            <SplitChatPane
              hideLog={showConversationMap}
              onEventsChange={handleChatEvents}
              socket={props.socket}
              session={props.session}
              isActive={props.isActive}
              bridgeStatus={props.bridgeStatus}
              awaitingText={props.awaitingText}
              liveTail={props.liveTail}
              planLimits={props.planLimits}
              onOpenTerminal={openTerminal}
              onActiveAuqChange={openTerminalOnAuq}
              onSendMessage={props.onSendMessage}
              onSendKey={props.onSendKey}
              onUploadFile={props.onUploadFile}
            />
          </div>
        </div>

        {/* リサイザ・作業エリア。閉じている間も、外せない中身 (1 度見せた「ファイル」・
            「Git」とピーク) があればリサイザごと hidden で残す */}
        {(showWorkArea || fileEverShown || gitEverShown || peek !== null) && (
          <>
            <button
              type="button"
              aria-label={m.chat.panel.resize}
              onMouseDown={handleResizerMouseDown}
              className={cn(
                // 見える線は 1px (bg-border)。掴める幅は before で左右へ 3px ずつ広げる
                "group relative z-10 w-px shrink-0 cursor-col-resize bg-border before:absolute before:inset-y-0 before:-inset-x-[3px] before:content-['']",
                !showWorkArea && "hidden"
              )}
            >
              <span
                className={cn(
                  "absolute inset-y-0 -inset-x-px transition-colors group-hover:bg-ring/70",
                  isDragging && "bg-ring/70"
                )}
              />
            </button>
            <div
              className={cn(
                "panel flex h-full min-w-0 flex-1 flex-col overflow-hidden",
                isDragging && "pointer-events-none",
                !showWorkArea && "hidden"
              )}
            >
              {/* タブ列: 図 / ファイル / Git と、作業エリアを閉じる × */}
              <div className="flex h-12 shrink-0 items-stretch gap-2 border-b border-border pr-2 pl-3 text-[13px]">
                <div
                  role="tablist"
                  aria-label={m.chat.panel.views}
                  className="inline-flex min-w-0 items-stretch gap-4"
                >
                  {rightTabs.map((tab, index) => {
                    const selected = tab.value === rightTab;
                    return (
                      <button
                        key={tab.value}
                        type="button"
                        role="tab"
                        id={rightTabDomId(tab.value)}
                        aria-selected={selected}
                        aria-controls={rightPanelDomId(tab.value)}
                        tabIndex={selected ? 0 : -1}
                        onClick={() => selectRightTab(tab.value)}
                        onKeyDown={e => handleRightTabKeyDown(e, index)}
                        // 選択中は下線で示す (タブ列の下の線に重ねる)
                        className={cn(
                          "-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 font-medium transition-colors",
                          selected
                            ? "border-foreground text-foreground"
                            : "border-transparent text-muted-foreground hover:text-foreground"
                        )}
                      >
                        <tab.icon className="size-4" aria-hidden="true" />
                        <span>{tab.label}</span>
                        {tab.value === "board" &&
                          (props.todoOpenCount ?? 0) > 0 && (
                            <span className="rounded-sm bg-muted px-1.5 font-mono text-[11px] leading-4 text-muted-foreground tabular-nums">
                              {props.todoOpenCount}
                            </span>
                          )}
                      </button>
                    );
                  })}
                </div>
                <div className="flex-1" />
                <button
                  type="button"
                  aria-label={m.chat.panel.close}
                  title={m.chat.panel.close}
                  onClick={handleCloseWorkArea}
                  className="inline-flex size-8 shrink-0 items-center justify-center self-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </div>

              {/* 図。ピークがあれば左右に割って、図の横へコードを出す (3 本目のリサイザは無い)。
                  作業エリアが 700px より狭いと並べても両方読めないので、ピークだけを出す
                  (図は隠すだけで外さない。ピークを閉じれば戻る) */}
              <div
                role="tabpanel"
                id={rightPanelDomId("board")}
                aria-labelledby={rightTabDomId("board")}
                className={cn(
                  "@container flex min-h-0 flex-1",
                  !boardTabActive && "hidden"
                )}
              >
                <div
                  className={cn(
                    "h-full min-w-0 flex-1 overflow-hidden",
                    peek !== null && "@max-[700px]:hidden"
                  )}
                >
                  {boardShown && (
                    <DiagramPane
                      socket={props.socket}
                      isConnected={props.isConnected}
                      listDiagrams={props.listDiagrams}
                      deleteDiagram={props.deleteDiagram}
                      sessionId={props.session.id}
                      worktreePath={
                        diagramTab?.worktreePath ?? props.session.worktreePath
                      }
                      openKey={diagramTab?.id}
                      relPath={diagramTab?.relPath}
                      onSelectDiagram={props.onSelectDiagram}
                    />
                  )}
                </div>
                {peek !== null && (
                  <div
                    data-testid="split-view-peek"
                    className="w-1/2 min-w-[320px] shrink-0 overflow-hidden border-l border-border bg-well @max-[700px]:w-auto @max-[700px]:min-w-0 @max-[700px]:flex-1 @max-[700px]:border-l-0"
                  >
                    {peek(peekVisible)}
                  </div>
                )}
              </div>

              {/* ファイル。初めて見せるまでマウントしない */}
              {props.filePane && (fileEverShown || filePaneVisible) && (
                <div
                  role="tabpanel"
                  id={rightPanelDomId("files")}
                  aria-labelledby={rightTabDomId("files")}
                  className={cn(
                    "min-h-0 flex-1 overflow-hidden",
                    rightTab !== "files" && "hidden"
                  )}
                >
                  {props.filePane(filePaneVisible)}
                </div>
              )}

              {/* Git。初めて見せるまでマウントしない */}
              {props.gitPane && (gitEverShown || gitPaneVisible) && (
                <div
                  role="tabpanel"
                  id={rightPanelDomId("git")}
                  aria-labelledby={rightTabDomId("git")}
                  className={cn(
                    "min-h-0 flex-1 overflow-hidden",
                    rightTab !== "git" && "hidden"
                  )}
                >
                  {props.gitPane(gitPaneVisible)}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* 端末の窓。セッションの画面全体 (このルート) を基準に重ねる。
          TerminalPane は常にここへマウントしたままで、閉じている間は窓ごと隠れる。
          TerminalPane へ渡すpropsは、画面末尾が届いても同一性が変わらないものだけにする */}
      <FloatingTerminal
        open={terminalOpen}
        onClose={closeTerminal}
        onOpened={moveFocusAfterToggle}
        onClosed={moveFocusAfterToggle}
        actions={windowActions.map(action => windowActionItems[action])}
      >
        <TerminalPane
          ref={terminalRef}
          session={props.session}
          isVisible={props.isActive && terminalOpen}
          tabs={props.tabs}
          activeTabIndex={props.activeTabIndex}
          onTabSelect={terminalOnTabSelect}
          onTabClose={terminalOnTabClose}
          onSendMessage={terminalOnSendMessage}
          onSendKey={terminalOnSendKey}
          onUploadFile={terminalOnUploadFile}
          onCopyBuffer={terminalOnCopyBuffer}
          onInputBarVisibleChange={setTerminalInputBarVisible}
        />
      </FloatingTerminal>

      <MessageShortcutManagerDialog
        open={showShortcutManager}
        onOpenChange={setShowShortcutManager}
        shortcuts={props.messageShortcuts}
        onCreate={props.onCreateShortcut}
        onUpdate={props.onUpdateShortcut}
        onDelete={props.onDeleteShortcut}
      />
    </div>
  );
}
