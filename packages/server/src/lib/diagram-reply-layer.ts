import { createCachedMinifier } from "./injected-minify.js";

export const DIAGRAM_REPLY_LAYER_MARKER = "ark-diagram-reply-layer";

/**
 * ボードの図の `data-ark-last-reply` を付けた要素に、Claudeの最後の返答を描く層。
 *
 * 会話の地図は会話の履歴の代わりに出るので、返答を読むのに端末を開かずに済むよう、地図の中
 * (「いま」の下) に最後の返答を出す。置き場所は Claude が決め、空の要素に `data-ark-last-reply` を
 * 付けて描く。中身は Ark が持つ: 親 (DiagramPane.tsx) が、会話ビューが選んだ返答
 * (どれを出すかは web の last-reply.ts) を Markdown から HTML にして port で送り、この層が描く。
 * 作りは次の一手の層 (diagram-next-layer.ts) と同じ。
 *
 * - 返答は要素の中に足す shadow DOM に描く (図の CSS と混ざらない。図を画像にする層の写しにも入らない)。
 *   文字の色と書体は図から受け継ぎ、枠や地の色は半透明の灰にして、図の light / dark のどちらにも合わせる
 * - 高さは図の表示領域の4割までにし、長い返答は枠の中でスクロールさせる (地図の残りを押し出さない)。
 *   返答が替わったら描き直すので、スクロールは先頭に戻る
 * - 送られる HTML は親が Markdown から作ったもので、生の HTML を通さない (スクリプトや外部の画像は無い)
 * - 返答の中のリンクは、shadow DOM の外のリンク層には見えない (クリックの対象が要素の外へは付け替わる)。
 *   この層が拾い (中クリックも)、リンク層と同じ `ark:diagram-open-link` を親へ送る
 * - 返答の枠は見出しと同じ名前の region にする (読み上げでも、途中か最後の返答かが分かる)
 * - 返答の本文は図のスクリプトからも読める。図を書くのは返答を書いたのと同じ Claude なので、
 *   図はもともと返答と同じ中身 (会話の要約、次の一手、TODO の文) を持ち、新しく見せるものは無い。
 *   CSP は図の外への通信を止めるが、図の iframe 自身のページ移動は止めないので、外へ出さない根拠にはしない
 * - `data-ark-last-reply` を付けた要素が無ければ何もしない。地図の外にも出さない (返答を地図と別に
 *   出すと、地図と分かれて見える)。古い地図は Claude が次に描き直すときに目印を置く
 *   (毎ターンの念押しで頼む。board-session-start-hook.ts)。SVG の要素には足さない (中に足した HTML は描かれない)
 * - 図のスクリプトが目印の要素を差し替えたり足したり、中身を空にしたりしたら、覚えている返答で描き直す
 * - 本文を選んでいる最中のクリックではリンクを開かない (リンク層と同じ)
 */
export const REPLY_LAYER = `<script id="${DIAGRAM_REPLY_LAYER_MARKER}">
(function(){
  "use strict";
  var port=null;
  var state=null;
  var HOST_ATTR="data-ark-last-reply-body";
  var STYLE=":host{display:block}"+
    ".label{margin:6px 0 4px;font-size:11px;font-weight:600;opacity:.7}"+
    ".box{max-height:40vh;overflow:auto;margin:0 0 6px;padding:2px 12px;border:1px solid rgba(127,127,127,.35);border-radius:10px;background:rgba(127,127,127,.07);overflow-wrap:anywhere;font-size:13px;line-height:1.6}"+
    "p,ul,ol,pre,blockquote,table{margin:.5em 0}"+
    "ul,ol{padding-left:1.4em}"+
    "h1,h2,h3,h4,h5,h6{font-size:1em;margin:.7em 0 .3em}"+
    "code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em;padding:0 .25em;border-radius:4px;background:rgba(127,127,127,.16)}"+
    "pre{overflow:auto;padding:8px 10px;border-radius:6px;background:rgba(127,127,127,.16)}"+
    "pre code{padding:0;background:none}"+
    "blockquote{padding-left:.8em;border-left:3px solid rgba(127,127,127,.45);opacity:.85}"+
    "table{border-collapse:collapse;display:block;overflow:auto}"+
    "th,td{padding:2px 8px;border:1px solid rgba(127,127,127,.35)}"+
    "a{color:#3b82f6}"+
    "hr{border:0;border-top:1px solid rgba(127,127,127,.35)}";
  function clear(){
    var hosts=document.querySelectorAll("["+HOST_ATTR+"]");
    for(var i=0;i<hosts.length;i++)if(hosts[i].parentNode)hosts[i].parentNode.removeChild(hosts[i]);
  }
  function hasTextSelection(){
    try{
      var sel=window.getSelection?window.getSelection():null;
      return !!(sel&&sel.isCollapsed===false&&String(sel).length>0);
    }catch(e){return false;}
  }
  function onActivate(event){
    var target=event.target&&event.target.closest?event.target.closest("a[href]"):null;
    if(!target)return;
    var href=target.getAttribute("href");
    if(href==null||href.charAt(0)==="#")return;
    event.preventDefault();
    event.stopPropagation();
    // A click that ends a selection on a link must not open it (as in the link layer)
    if(hasTextSelection())return;
    if(port)port.postMessage({type:"ark:diagram-open-link",href:href});
  }
  function content(root){
    var style=document.createElement("style");
    style.textContent=STYLE;
    root.appendChild(style);
    var label=document.createElement("div");
    label.className="label";
    label.textContent=state.label;
    root.appendChild(label);
    var box=document.createElement("div");
    box.className="box";
    box.setAttribute("role","region");
    box.setAttribute("aria-label",state.label);
    box.innerHTML=state.html;
    root.appendChild(box);
    root.addEventListener("click",onActivate);
    // A middle click arrives as auxclick, not click (as in the link layer)
    root.addEventListener("auxclick",function(event){
      if(event.button!==1)return;
      onActivate(event);
    });
  }
  var observer=null;
  var scheduled=false;
  // Only changes to marked elements count. Other layers (TODO, next actions, sketch)
  // also edit the DOM; reacting to them would make two layers redraw each other forever
  function touchesMarks(records){
    for(var i=0;i<records.length;i++){
      var r=records[i];
      if(r.type==="attributes")return true;
      var lists=[r.addedNodes,r.removedNodes];
      for(var l=0;l<2;l++){
        for(var j=0;j<lists[l].length;j++){
          var n=lists[l][j];
          if(n.nodeType!==1)continue;
          // The diagram's script emptied a mark (innerHTML=""), which removes only our host
          if(l===1&&n.hasAttribute(HOST_ATTR))return true;
          if(n.matches("[data-ark-last-reply]")||n.querySelector("[data-ark-last-reply]"))return true;
        }
      }
    }
    return false;
  }
  function observe(){
    if(!observer){
      if(typeof MutationObserver!=="function")return;
      observer=new MutationObserver(function(records){
        if(scheduled||!touchesMarks(records))return;
        scheduled=true;
        setTimeout(function(){scheduled=false;render();},0);
      });
    }
    observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["data-ark-last-reply"]});
  }
  function render(){
    if(observer)observer.disconnect();
    draw();
    if(state&&state.html)observe();
  }
  function draw(){
    clear();
    if(!state||!state.html)return;
    var targets=document.querySelectorAll("[data-ark-last-reply]");
    for(var i=0;i<targets.length;i++){
      // An HTML child of an SVG element is not rendered: put the mark on an HTML element
      if(targets[i].namespaceURI==="http://www.w3.org/2000/svg")continue;
      var host=document.createElement("div");
      host.setAttribute(HOST_ATTR,"");
      host.setAttribute("style","all:initial;display:block;color:inherit;font:inherit;");
      content(host.attachShadow({mode:"open"}));
      targets[i].appendChild(host);
    }
  }
  function valid(data){
    return !!data&&typeof data.id==="string"&&typeof data.label==="string"&&typeof data.html==="string";
  }
  window.addEventListener("message",function(event){
    if(port||!event.data||event.data.type!=="ark:diagram-init"||!event.ports||!event.ports[0])return;
    port=event.ports[0];
    port.addEventListener("message",function(e){
      var data=e.data;
      if(!data||data.type!=="ark:diagram-last-reply"||!valid(data))return;
      // The same reply again (a new port, a reload of the list): keep the scroll position
      if(state&&state.id===data.id&&state.html===data.html&&state.label===data.label)return;
      state=data;
      render();
    });
    port.start();
  });
})();
</script>`;

const scriptContentStart = REPLY_LAYER.indexOf(">") + 1;
const scriptContentEnd = REPLY_LAYER.lastIndexOf("</script>");
const minifyReplyLayerJavaScript = createCachedMinifier(
  REPLY_LAYER.slice(scriptContentStart, scriptContentEnd),
  "js"
);

let minifiedReplyLayer: string | undefined;

function getMinifiedReplyLayer(): string {
  if (minifiedReplyLayer === undefined) {
    minifiedReplyLayer = `${REPLY_LAYER.slice(0, scriptContentStart)}${minifyReplyLayerJavaScript()}${REPLY_LAYER.slice(scriptContentEnd)}`;
  }
  return minifiedReplyLayer;
}

// 本文に marker の語が書かれているだけの板で注入が止まらないよう、実際に注入した
// <script id="..."> の有無で見る (リンク層と同じ)
const INJECTED_SCRIPT_RE = new RegExp(
  `<script[^>]*\\bid=["']${DIAGRAM_REPLY_LAYER_MARKER}["']`,
  "i"
);

/** </body> 直前へ 1 回だけ注入する。注入済みならそのまま返す。 */
export function injectDiagramReplyLayer(html: string): string {
  if (INJECTED_SCRIPT_RE.test(html)) return html;
  const layer = getMinifiedReplyLayer();
  const bodyClose = html.toLowerCase().lastIndexOf("</body>");
  if (bodyClose < 0) return `${html}${layer}`;
  return `${html.slice(0, bodyClose)}${layer}${html.slice(bodyClose)}`;
}
