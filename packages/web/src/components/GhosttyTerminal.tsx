/**
 * GhosttyTerminal - ghostty-web (libghostty の WASM 版) で ttyd の WebSocket に
 * 直接つなぐ端末
 *
 * サーバー側の ttyd (`tmux attach-session`) が持つのは WebSocket の口だけで、
 * ttyd の HTML (xterm.js) は使わない。プロトコルは `@/lib/ttyd-protocol` にある。
 *
 * ## 決まり
 *
 * - 再接続: WebSocket を自分で持ち、close を受けたら待ってから張り直す。張り直しでは
 *   端末を作り直す (ttyd も再接続時に `terminal.reset()` する。tmux が画面を
 *   描き直すので失うものは無い)。tmux には 1 バイトも送らない (画面に何が出ていても
 *   安全なように)。続けての失敗は上限で止め、再読み込みのボタンか復帰の合図
 *   (visibilitychange など) を待つ
 * - リンク: ファイルパスは公開 API (`registerLinkProvider`) で `ark:open-file` を
 *   投げる。URL は ghostty-web の既定 (Ctrl / Cmd + クリックで新しいタブ) のまま
 * - フォーカス: 端末の要素自体が tabindex を持つので、`focus-input.ts` は
 *   要素の `focus()` を呼ぶだけでよい。張り直しでは `open()` にフォーカスを取らせず、
 *   元が端末にあったときだけ新しい端末へ移す
 * - ホイール: tmux がマウスの報告を求めている間は、ホイールを報告に変えて送る
 *   (`terminal-wheel.ts`。ghostty-web のままだと ↑ / ↓ キーになる)
 * - モバイル (`touch`): スワイプをホイールと同じ道でスクロールにし、タップでリンクを開く。
 *   タップで端末にフォーカスを移さない (ソフトキーボードを出さない。入力は下の入力欄で行う)
 *
 * ## まだ持たないもの
 *
 * - localhost の URL を Ark の中のブラウザで開く (`ark:open-url`)
 * - 折り返しで 2 行以上にまたがるパスと URL の検出 (ファイルパスは、またいでいるかも
 *   しれないものをリンクにしない。`mayCrossLineWrap`)
 *
 * ## 開いたままの端末
 *
 * 1 度見えた端末は、隠れても接続と描画のループ (requestAnimationFrame) を持ち続ける。
 * 見えたことの無いセッションでは何も作らない
 */

import { TERMINAL_BG, TERMINAL_FG } from "@ark/shared";
import type { FitAddon, ILink, Terminal } from "ghostty-web";
import {
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { m } from "@/lib/i18n";
import { findTerminalFileLinks } from "@/lib/terminal-file-links";
import {
  mayCrossLineWrap,
  readTerminalLine,
  toCellRange,
} from "@/lib/terminal-line-text";
import {
  createWheelAccumulator,
  encodeSgrWheel,
  SWIPE_PIXELS_PER_REPORT,
  wheelDeltaPixels,
} from "@/lib/terminal-wheel";
import {
  buildTtydWebSocketUrl,
  decodeTtydMessage,
  encodeTtydHandshake,
  encodeTtydInput,
  encodeTtydResize,
  TTYD_SUBPROTOCOL,
  ttydReconnectDelay,
} from "@/lib/ttyd-protocol";

/** 続けて張り直す回数の上限。超えたら、再読み込みのボタンか復帰の合図を待つ */
const MAX_RECONNECT_ATTEMPTS = 6;

/**
 * つながっていたとみなす長さ (ms)。これより早く切れたら続けての失敗に数える。
 * ttyd はセッションが無くても接続を受け、`tmux attach` がすぐ終わって切れるので、
 * 「つながった」だけでは数え直さない
 */
const STABLE_CONNECTION_MS = 10_000;

type GhosttyModule = typeof import("ghostty-web");

/**
 * ghostty-web の読み込みと WASM の初期化は、ページで 1 回だけ (全セッションの端末で共有される)。
 * WASM (約 400KB) を JS に埋め込んで配るので、端末を開くまで読まないよう別のチャンクに分ける
 */
let ghosttyReady: Promise<GhosttyModule> | null = null;
function loadGhostty(): Promise<GhosttyModule> {
  if (!ghosttyReady) {
    ghosttyReady = import("ghostty-web")
      .then(async mod => {
        await mod.init();
        return mod;
      })
      .catch(err => {
        ghosttyReady = null;
        throw err;
      });
  }
  return ghosttyReady;
}

export interface GhosttyTerminalHandle {
  /** 接続を切って端末を作り直す */
  reconnect: () => void;
  focus: () => void;
}

interface GhosttyTerminalProps {
  ref?: Ref<GhosttyTerminalHandle>;
  sessionId: string;
  /**
   * 画面に出ているか。出ていない間 (display:none) は大きさが 0 になるので、
   * 大きさの合わせ直しを止め、出たときに合わせ直す
   */
  isVisible: boolean;
  /** モバイル。スワイプでスクロールし、タップでリンクを開き、タップでフォーカスを取らない */
  touch?: boolean;
}

/** タップとみなす指の移動の上限 (px) */
const TAP_SLOP_PX = 10;

export function GhosttyTerminal({
  ref,
  sessionId,
  isVisible,
  touch = false,
}: GhosttyTerminalProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  /** 端末を作り直す。effect の中で差し替える */
  const restartRef = useRef<() => void>(() => {});
  // 全セッションぶんが display:none で常にマウントされるので、1 度見えるまでは
  // WASM も接続も作らない
  const [activated, setActivated] = useState(isVisible);
  if (isVisible && !activated) setActivated(true);

  useImperativeHandle(ref, () => ({
    reconnect: () => restartRef.current(),
    focus: () => termRef.current?.focus(),
  }));

  useEffect(() => {
    const host = containerRef.current;
    if (!host || !activated) return;

    let disposed = false;
    let socket: WebSocket | null = null;
    let term: Terminal | null = null;
    let element: HTMLDivElement | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let ghostty: GhosttyModule | null = null;

    const token = new URLSearchParams(window.location.search).get("token");
    const wsUrl = buildTtydWebSocketUrl(window.location, sessionId, token);

    const send = (payload: Uint8Array<ArrayBuffer>) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(payload);
    };

    const teardown = () => {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      resizeObserver?.disconnect();
      resizeObserver = null;
      if (socket) {
        socket.onopen = socket.onmessage = socket.onclose = null;
        socket.close();
        socket = null;
      }
      term?.dispose();
      term = null;
      termRef.current = null;
      fitRef.current = null;
      element?.remove();
      element = null;
    };

    const scheduleRetry = () => {
      if (disposed || retryTimer) return;
      // バックグラウンドの間は張り直しても落ちるだけなので、戻ってから張る
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      if (attempt >= MAX_RECONNECT_ATTEMPTS) {
        term?.write(
          `\r\n\x1b[2m[Ark] ${m.chat.terminal.connectionLost}\x1b[0m\r\n`
        );
        return;
      }
      retryTimer = setTimeout(() => {
        retryTimer = null;
        start();
      }, ttydReconnectDelay(attempt));
      attempt++;
    };

    /** 最後に合わせた端末の大きさ。隠れたまま作り直すとき、既定の 80x24 を tmux に送らない */
    let lastSize: { cols: number; rows: number } | null = null;

    /**
     * ghostty-web の読み込みが済んでいなければ読み込んでから、端末を作る。
     * 読み込みに失敗していても、再読み込みのボタンと復帰の合図でやり直せる
     */
    const boot = () => {
      if (ghostty) {
        start();
        return;
      }
      loadGhostty()
        .then(mod => {
          ghostty = mod;
          if (!disposed) start();
        })
        .catch(err => {
          console.error("[ark] Failed to load ghostty-web", err);
        });
    };

    const wheel = createWheelAccumulator();
    const swipe = createWheelAccumulator(SWIPE_PIXELS_PER_REPORT);
    let lineRemainder = 0;
    /**
     * スクロールする (px、下へ = 新しい方へが正)。tmux がマウスの報告を求めていれば
     * 報告として送り、通常の画面なら端末自身の履歴を動かす
     */
    const scrollBy = (
      deltaY: number,
      clientX: number,
      clientY: number,
      accumulator = wheel
    ) => {
      const t = term;
      if (!t || !element) return;
      const metrics = t.renderer?.getMetrics();
      const cellWidth = metrics?.width || 8;
      const lineHeight = metrics?.height || 17;
      if (t.hasMouseTracking()) {
        const report = accumulator.add(deltaY);
        if (!report) return;
        const rect = element.getBoundingClientRect();
        const column = Math.floor((clientX - rect.left) / cellWidth) + 1;
        const row = Math.floor((clientY - rect.top) / lineHeight) + 1;
        send(
          encodeTtydInput(
            encodeSgrWheel(report.direction, column, row).repeat(report.count)
          )
        );
        return;
      }
      if (t.wasmTerm?.isAlternateScreen()) return;
      lineRemainder += deltaY / lineHeight;
      const lines = Math.trunc(lineRemainder);
      if (lines !== 0) {
        lineRemainder -= lines;
        t.scrollLines(lines);
      }
    };

    const start = () => {
      // 作り直す前に見る (古い端末を外すと、フォーカスは body へ移ってしまう)。
      // 端末自身か、端末の現れるのを待っていた窓の枠にあったなら、新しい端末に置く
      const previousFocus = document.activeElement;
      const keepTerminalFocus =
        previousFocus instanceof HTMLElement &&
        (host.contains(previousFocus) ||
          previousFocus.dataset.focusTarget === "terminal-window");
      teardown();
      if (disposed || !ghostty) return;

      // ghostty-web は open() した要素に contenteditable などを書き込むので、
      // React が持たない子要素を作って渡す
      element = document.createElement("div");
      element.className = "h-full w-full";
      element.dataset.focusTarget = "terminal";
      host.appendChild(element);

      const t = new ghostty.Terminal({
        fontSize: 14,
        fontFamily: "JetBrains Mono, Menlo, Monaco, monospace",
        theme: { background: TERMINAL_BG, foreground: TERMINAL_FG },
        ...lastSize,
      });
      const fit = new ghostty.FitAddon();
      t.loadAddon(fit);
      // `open()` は最後に自分へフォーカスを移す (0 ms 後にもう 1 度)。張り直しのたびに
      // 入力バーなどから奪わないよう、open の間だけ止める。あとで呼び出し側や
      // focus-input.ts が移すフォーカスは止めない
      const focusTerminal = t.focus;
      t.focus = () => {};
      try {
        t.open(element);
      } finally {
        t.focus = focusTerminal;
      }
      if (keepTerminalFocus) t.focus();
      // 隠れている (大きさ 0) 間は合わない。lastSize の大きさのまま送る
      fit.fit();
      term = t;
      termRef.current = t;
      fitRef.current = fit;

      t.registerLinkProvider({
        provideLinks(y, callback) {
          const bufferLine = t.buffer.active.getLine(y);
          if (!bufferLine) return callback(undefined);
          const previousLine =
            y > 0 ? t.buffer.active.getLine(y - 1) : undefined;
          const lineText = readTerminalLine(bufferLine);
          const links: ILink[] = findTerminalFileLinks(lineText.text).flatMap(
            link => {
              const range = toCellRange(lineText, link.start, link.end);
              // 折り返した長いパスの一部を、別のファイルとして開かない
              if (mayCrossLineWrap(range, bufferLine, previousLine)) return [];
              const { startX, endX } = range;
              return {
                text: link.path,
                range: { start: { x: startX, y }, end: { x: endX, y } },
                activate: () => {
                  // 選択のドラッグを終えたクリックでは開かない
                  if (t.hasSelection()) return;
                  window.postMessage(
                    { type: "ark:open-file", path: link.path, line: link.line },
                    window.location.origin
                  );
                },
              };
            }
          );
          callback(links.length > 0 ? links : undefined);
        },
      });

      t.attachCustomWheelEventHandler(event => {
        if (!t.hasMouseTracking()) return false;
        const lineHeight = t.renderer?.getMetrics().height ?? 17;
        scrollBy(
          wheelDeltaPixels(event, lineHeight, t.rows),
          event.clientX,
          event.clientY
        );
        return true;
      });

      t.onData(data => send(encodeTtydInput(data)));
      lastSize = { cols: t.cols, rows: t.rows };
      t.onResize(({ cols, rows }) => {
        lastSize = { cols, rows };
        send(encodeTtydResize(cols, rows));
      });

      resizeObserver = new ResizeObserver(() => {
        // display:none の間は 0x0 になり、そのまま合わせると端末が潰れる
        if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
      });
      resizeObserver.observe(host);

      const ws = new WebSocket(wsUrl, [TTYD_SUBPROTOCOL]);
      ws.binaryType = "arraybuffer";
      let openedAt = 0;
      ws.onopen = () => {
        openedAt = Date.now();
        ws.send(encodeTtydHandshake(t.cols, t.rows));
      };
      ws.onmessage = event => {
        const message = decodeTtydMessage(event.data as ArrayBuffer);
        if (message.type === "output") t.write(message.data);
      };
      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        if (openedAt > 0 && Date.now() - openedAt >= STABLE_CONNECTION_MS) {
          attempt = 0;
        }
        scheduleRetry();
      };
      socket = ws;
    };

    // 復帰の合図。切れたまま待っていたら、すぐに張り直す
    const handleWake = () => {
      if (disposed || socket || retryTimer) return;
      if (document.visibilityState !== "visible") return;
      attempt = 0;
      boot();
    };
    // モバイルのスワイプとタップ。ghostty-web の canvas は touchend で入力用の textarea に
    // フォーカスを移す (ソフトキーボードが出る) ので、host の capture で先に受けて止める
    let touchStart: {
      x: number;
      y: number;
      lastY: number;
      moved: boolean;
    } | null = null;
    const handleTouchStart = (event: TouchEvent) => {
      const point = event.touches[0];
      if (event.touches.length !== 1 || !point) {
        touchStart = null;
        return;
      }
      touchStart = {
        x: point.clientX,
        y: point.clientY,
        lastY: point.clientY,
        moved: false,
      };
    };
    const handleTouchMove = (event: TouchEvent) => {
      const point = event.touches[0];
      if (!touchStart || !point) return;
      event.preventDefault();
      if (
        Math.hypot(point.clientX - touchStart.x, point.clientY - touchStart.y) >
        TAP_SLOP_PX
      ) {
        touchStart.moved = true;
      }
      // 指を上へ動かしたら新しい方へ (内容が指についてくる向き)
      scrollBy(
        touchStart.lastY - point.clientY,
        point.clientX,
        point.clientY,
        swipe
      );
      touchStart.lastY = point.clientY;
    };
    const handleTouchEnd = (event: TouchEvent) => {
      event.stopPropagation();
      // 合成のマウスイベント (mousedown でのフォーカス) も出させない
      event.preventDefault();
      const began = touchStart;
      touchStart = null;
      const point = event.changedTouches[0];
      const canvas = element?.querySelector("canvas");
      if (!began || began.moved || !point || !canvas) return;
      // タップはクリックとして ghostty-web に渡し、その位置のリンクを開かせる。
      // URL の既定のリンクは Ctrl / Cmd が要るので付ける
      canvas.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          clientX: point.clientX,
          clientY: point.clientY,
          ctrlKey: true,
        })
      );
    };
    if (touch) {
      host.addEventListener("touchstart", handleTouchStart, {
        capture: true,
        passive: true,
      });
      host.addEventListener("touchmove", handleTouchMove, {
        capture: true,
        passive: false,
      });
      host.addEventListener("touchend", handleTouchEnd, {
        capture: true,
        passive: false,
      });
    }

    document.addEventListener("visibilitychange", handleWake);
    window.addEventListener("pageshow", handleWake);
    window.addEventListener("online", handleWake);

    restartRef.current = () => {
      attempt = 0;
      boot();
    };

    boot();

    return () => {
      disposed = true;
      host.removeEventListener("touchstart", handleTouchStart, true);
      host.removeEventListener("touchmove", handleTouchMove, true);
      host.removeEventListener("touchend", handleTouchEnd, true);
      document.removeEventListener("visibilitychange", handleWake);
      window.removeEventListener("pageshow", handleWake);
      window.removeEventListener("online", handleWake);
      restartRef.current = () => {};
      teardown();
    };
  }, [sessionId, activated, touch]);

  // 隠れていた間に窓の大きさが変わっていたら、出たときに合わせ直す
  useEffect(() => {
    if (isVisible) fitRef.current?.fit();
  }, [isVisible]);

  return (
    <div
      ref={containerRef}
      className="h-full w-full"
      // モバイルではスワイプを自分でスクロールに変えるので、ブラウザのパンとズームを止める
      style={touch ? { touchAction: "none" } : undefined}
    />
  );
}
