/**
 * 端末の描画を ttyd の iframe に戻すための localStorage のキー。
 * 値が "ttyd" なら iframe、それ以外は ghostty-web (`GhosttyTerminal.tsx`)。
 * ghostty-web 版を本番で試している間の逃げ道
 */
export const TERMINAL_RENDERER_KEY = "ark.terminalRenderer";

/** 端末を ttyd の iframe で描くか */
export function prefersIframeTerminal(): boolean {
  try {
    return window.localStorage.getItem(TERMINAL_RENDERER_KEY) === "ttyd";
  } catch {
    return false;
  }
}
