/**
 * GhosttyTerminal - ttyd の iframe を使わず、ghostty-web (libghostty の WASM 版) で
 * ttyd の WebSocket に直接つなぐ端末
 *
 * サーバー側の ttyd (`tmux attach-session`) はそのまま使い、ブラウザ側の
 * 描画と接続だけを持ち替える。プロトコルは `@/lib/ttyd-protocol` にある。
 *
 * ## iframe 版から持ち替えたもの
 *
 * - 再接続: iframe 版は ttyd の画面の文言 ("Press ⏎ to Reconnect") を読んで
 *   iframe を貼り直していた (`ttyd-reconnect.ts`)。ここでは WebSocket を自分で
 *   持つので、close を受けたら待ってから張り直すだけでよい。張り直しでは
 *   端末を作り直す (ttyd も再接続時に `terminal.reset()` する。tmux が画面を
 *   描き直すので失うものは無い)。tmux に 1 バイトも送らない点は iframe 版と同じ
 * - リンク: ファイルパスは公開 API (`registerLinkProvider`) で `ark:open-file` を
 *   投げる。URL は ghostty-web の既定 (Ctrl / Cmd + クリックで新しいタブ) のまま
 * - フォーカス: 端末の要素自体が tabindex を持つので、`focus-input.ts` は
 *   要素の `focus()` を呼ぶだけでよい
 *
 * ## まだ持たないもの (iframe 版との差)
 *
 * - localhost の URL を Ark の中のブラウザで開く (`ark:open-url`)
 * - 折り返しで 2 行以上にまたがるパスと URL の検出
 * - モバイルのスワイプとタップ (この部品は PC の TerminalPane だけで使う)
 */

import { TERMINAL_BG, TERMINAL_FG } from "@ark/shared";
import type { FitAddon, ILink, Terminal } from "ghostty-web";
import { type Ref, useEffect, useImperativeHandle, useRef } from "react";
import { findTerminalFileLinks } from "@/lib/terminal-file-links";
import {
  buildTtydWebSocketUrl,
  decodeTtydMessage,
  encodeTtydHandshake,
  encodeTtydInput,
  encodeTtydResize,
  TTYD_SUBPROTOCOL,
  ttydReconnectDelay,
} from "@/lib/ttyd-protocol";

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
}

export function GhosttyTerminal({
  ref,
  sessionId,
  isVisible,
}: GhosttyTerminalProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  /** 端末を作り直す。effect の中で差し替える */
  const restartRef = useRef<() => void>(() => {});

  useImperativeHandle(ref, () => ({
    reconnect: () => restartRef.current(),
    focus: () => termRef.current?.focus(),
  }));

  useEffect(() => {
    const host = containerRef.current;
    if (!host) return;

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
      retryTimer = setTimeout(() => {
        retryTimer = null;
        start();
      }, ttydReconnectDelay(attempt));
      attempt++;
    };

    const start = () => {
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
        scrollback: 10_000,
      });
      const fit = new ghostty.FitAddon();
      t.loadAddon(fit);
      t.open(element);
      fit.fit();
      term = t;
      termRef.current = t;
      fitRef.current = fit;

      t.registerLinkProvider({
        provideLinks(y, callback) {
          const text = t.buffer.active.getLine(y)?.translateToString(true);
          if (!text) return callback(undefined);
          const links: ILink[] = findTerminalFileLinks(text).map(link => ({
            text: link.path,
            range: {
              start: { x: link.start, y },
              end: { x: link.end - 1, y },
            },
            activate: () => {
              window.postMessage(
                { type: "ark:open-file", path: link.path, line: link.line },
                window.location.origin
              );
            },
          }));
          callback(links.length > 0 ? links : undefined);
        },
      });

      t.onData(data => send(encodeTtydInput(data)));
      t.onResize(({ cols, rows }) => send(encodeTtydResize(cols, rows)));

      resizeObserver = new ResizeObserver(() => {
        // display:none の間は 0x0 になり、そのまま合わせると端末が潰れる
        if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
      });
      resizeObserver.observe(host);

      const ws = new WebSocket(wsUrl, [TTYD_SUBPROTOCOL]);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        attempt = 0;
        ws.send(encodeTtydHandshake(t.cols, t.rows));
      };
      ws.onmessage = event => {
        const message = decodeTtydMessage(event.data as ArrayBuffer);
        if (message.type === "output") t.write(message.data);
      };
      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        scheduleRetry();
      };
      socket = ws;
    };

    // 復帰の合図。切れたまま待っていたら、すぐに張り直す
    const handleWake = () => {
      if (disposed || socket || retryTimer) return;
      if (document.visibilityState !== "visible") return;
      attempt = 0;
      start();
    };
    document.addEventListener("visibilitychange", handleWake);
    window.addEventListener("pageshow", handleWake);
    window.addEventListener("online", handleWake);

    restartRef.current = () => {
      attempt = 0;
      start();
    };

    loadGhostty()
      .then(mod => {
        ghostty = mod;
        if (!disposed) start();
      })
      .catch(err => {
        console.error("[ark] Failed to load ghostty-web", err);
      });

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", handleWake);
      window.removeEventListener("pageshow", handleWake);
      window.removeEventListener("online", handleWake);
      restartRef.current = () => {};
      teardown();
    };
  }, [sessionId]);

  // 隠れていた間に窓の大きさが変わっていたら、出たときに合わせ直す
  useEffect(() => {
    if (isVisible) fitRef.current?.fit();
  }, [isVisible]);

  return <div ref={containerRef} className="h-full w-full" />;
}
