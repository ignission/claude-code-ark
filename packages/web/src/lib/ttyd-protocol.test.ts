import { describe, expect, it } from "vitest";
import {
  buildTtydWebSocketUrl,
  decodeTtydMessage,
  encodeTtydHandshake,
  encodeTtydInput,
  encodeTtydResize,
  TTYD_RECONNECT_MAX_DELAY_MS,
  ttydReconnectDelay,
} from "./ttyd-protocol";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("ttyd-protocol", () => {
  it("最初の1通は空のAuthTokenと端末の大きさのJSON", () => {
    expect(JSON.parse(decode(encodeTtydHandshake(120, 40)))).toEqual({
      AuthToken: "",
      columns: 120,
      rows: 40,
    });
  });

  it("入力は先頭に0を付け、マルチバイト文字もUTF-8で送る", () => {
    expect(decode(encodeTtydInput("あa\r"))).toBe("0あa\r");
  });

  it("リサイズは先頭に1を付けたJSON", () => {
    expect(decode(encodeTtydResize(80, 24))).toBe('1{"columns":80,"rows":24}');
  });

  it("サーバーの1通を種別ごとに読む", () => {
    const enc = (s: string) => new TextEncoder().encode(s).buffer;
    const output = decodeTtydMessage(enc("0hello"));
    expect(output.type).toBe("output");
    expect(output.type === "output" && decode(output.data)).toBe("hello");
    expect(decodeTtydMessage(enc("1bash"))).toEqual({
      type: "title",
      title: "bash",
    });
    expect(decodeTtydMessage(enc("2{ }"))).toEqual({ type: "preferences" });
    expect(decodeTtydMessage(enc("9x"))).toEqual({ type: "unknown" });
    expect(decodeTtydMessage(new ArrayBuffer(0))).toEqual({ type: "unknown" });
  });

  it("URLはページのスキームに合わせ、tokenがあれば付ける", () => {
    expect(
      buildTtydWebSocketUrl(
        { protocol: "http:", host: "localhost:3001" },
        "abc",
        null
      )
    ).toBe("ws://localhost:3001/ttyd/abc/ws");
    expect(
      buildTtydWebSocketUrl(
        { protocol: "https:", host: "x.example" },
        "abc",
        "t/k"
      )
    ).toBe("wss://x.example/ttyd/abc/ws?token=t%2Fk");
  });

  it("再接続の待ちは倍々に伸び、上限で止まる", () => {
    expect(ttydReconnectDelay(0)).toBe(500);
    expect(ttydReconnectDelay(1)).toBe(1000);
    expect(ttydReconnectDelay(20)).toBe(TTYD_RECONNECT_MAX_DELAY_MS);
  });
});
