import { createCachedMinifier } from "./injected-minify.js";

export const DIAGRAM_REPLY_LAYER_MARKER = "ark-diagram-reply-layer";

/**
 * ボードの図の `data-ark-last-reply` を付けた要素の上に、Claudeの最後の返答を出すための層。
 *
 * 会話の地図は会話の履歴の代わりに出るので、返答を読むのに端末を開かずに済むよう、地図の中
 * (「いま」の下) に最後の返答を出す。置き場所は Claude が決め、空の要素に `data-ark-last-reply` を付ける。
 *
 * **返答の本文は図に渡さない。** 本文は親 (DiagramPane.tsx と LastReplyOverlay.tsx) が iframe の外で描き、
 * 目印の位置に重ねる。この層が受け取るのは、空けておく高さの数値だけ。
 * - 図のスクリプトは信頼しない。図はリポジトリにコミットされたファイルでもありうる
 *   (チェックアウトで更新時刻が新しくなり、いまの会話の地図とみなされることがある)
 * - 図の iframe は sandbox と CSP で外への通信を止めているが、iframe 自身のページ移動は止められない。
 *   移動に本文を載せられると、親が移動に気づいて port を閉じる前にリクエストが出てしまう。
 *   本文を図の文書に入れなければ、どう移動されても本文は外へ出ない
 * - 図に分かるのは、空けた高さ (返答の長さのおおよそ) と、返答が替わった時刻だけ
 *
 * 層の仕事:
 * - 最初の (SVG でない) 目印の位置・幅と、図の表示領域の高さを親へ知らせる
 *   (`ark:diagram-last-reply-slot`)。スクロール、大きさの変化、図の書き換えのたびに、変わっていれば知らせ直す。
 *   目印が無ければ `present: false` を知らせ、親は何も重ねない。古い地図はこの形になり、
 *   Claude が次に描き直すときに目印を置く (毎ターンの念押しで頼む。board-session-start-hook.ts)
 * - 親が知らせてくる高さ (`ark:diagram-last-reply-space`) だけ、目印の要素の高さを空ける。
 *   図の残りは、重ねた返答の下へ押し下げられる
 * - 目印は見つけた時点で幅を持たせる (空のインライン要素や、横並びの中の空の要素は幅が0で、重ねられない)
 * - SVG の要素の目印は使わない (高さを空けられない)
 */
export const REPLY_LAYER = `<script id="${DIAGRAM_REPLY_LAYER_MARKER}">
(function(){
  "use strict";
  var port=null;
  var space=0;
  var mark=null;
  var last="";
  var scheduled=false;
  function find(){
    var marks=document.querySelectorAll("[data-ark-last-reply]");
    for(var i=0;i<marks.length;i++){
      if(marks[i].namespaceURI!=="http://www.w3.org/2000/svg")return marks[i];
    }
    return null;
  }
  function reserve(el){
    if(!el)return;
    // The mark must have a width before the parent can lay the reply over it: an empty
    // inline element, or an empty item in a row, is 0 wide. Give it one up front
    if(getComputedStyle(el).display==="inline")el.style.display="block";
    if(el.getBoundingClientRect().width===0&&el.style.width!=="100%")el.style.width="100%";
    var h=space>0?space+"px":"";
    if(el.style.height!==h)el.style.height=h;
  }
  var resizeObserver=null;
  function report(){
    scheduled=false;
    if(!port)return;
    var next=find();
    if(next!==mark){
      if(mark&&mark.isConnected)mark.style.height="";
      mark=next;
      if(resizeObserver&&mark)resizeObserver.observe(mark);
    }
    reserve(mark);
    var msg;
    if(!mark){
      msg={type:"ark:diagram-last-reply-slot",present:false};
    }else{
      var r=mark.getBoundingClientRect();
      msg={type:"ark:diagram-last-reply-slot",present:true,x:r.left,y:r.top,width:r.width,viewportHeight:window.innerHeight};
    }
    var key=JSON.stringify(msg);
    if(key===last)return;
    last=key;
    port.postMessage(msg);
  }
  function schedule(){
    if(scheduled)return;
    scheduled=true;
    if(typeof requestAnimationFrame==="function")requestAnimationFrame(report);
    else setTimeout(report,0);
  }
  function watch(){
    window.addEventListener("scroll",schedule,true);
    window.addEventListener("resize",schedule);
    if(typeof ResizeObserver==="function"){
      resizeObserver=new ResizeObserver(schedule);
      resizeObserver.observe(document.documentElement);
    }
    // Any change can move the mark. Reporting only posts a message (and sets the mark's
    // height to the same value), so it does not feed the other layers' observers
    if(typeof MutationObserver==="function"){
      new MutationObserver(schedule).observe(document.documentElement,{childList:true,subtree:true,attributes:true});
    }
  }
  window.addEventListener("message",function(event){
    if(port||!event.data||event.data.type!=="ark:diagram-init"||!event.ports||!event.ports[0])return;
    port=event.ports[0];
    port.addEventListener("message",function(e){
      var data=e.data;
      if(!data||data.type!=="ark:diagram-last-reply-space")return;
      if(typeof data.height!=="number"||!(data.height>=0)||!isFinite(data.height))return;
      space=Math.round(data.height);
      reserve(mark);
      schedule();
    });
    port.start();
    watch();
    report();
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
