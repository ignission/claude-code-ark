import { createCachedMinifier } from "./injected-minify.js";

export const DIAGRAM_NEXT_LAYER_MARKER = "ark-diagram-next-layer";

/**
 * ボードの図の `data-ark-next` を付けた要素に、次の一手 (next_actions) のボタンを並べる層。
 *
 * 会話の地図の「いま」の続きとして、入力欄の上と同じ次の一手を図の中でも押せるようにする。
 * 置き場所は Claude が決め、空の要素に `data-ark-next` を付けて描く。中身は Ark が持つ:
 * 親 (DiagramPane.tsx) が、入力欄がいま出している選択肢を port で送り、この層がボタンにする。
 * 押されたら、どの選択肢を出したときのものか (toolUseId) と番号を返す。送るのは親で、
 * 入力欄のボタンを押したのと同じになる。答えたあとは空の一覧が届き、ボタンは消える。
 *
 * - ボタンは要素の中に足す shadow DOM に描く (図の CSS と混ざらない。図を画像にする層の
 *   写しにも入らない)。作りは TODO の層 (diagram-todo-layer.ts) と同じ
 * - `data-ark-next` を付けた要素が無ければ何もしない (入力欄の上にはいつも出ている)。
 *   SVG の要素には足さない (中に足した HTML は描かれない)
 * - 図のスクリプトが目印の要素を差し替えたり足したりしたら、覚えている選択肢で付け直す
 *
 * port の扱いはリンク層 (diagram-link-layer.ts) と同じ。
 */
export const NEXT_LAYER = `<script id="${DIAGRAM_NEXT_LAYER_MARKER}">
(function(){
  "use strict";
  var port=null;
  var state=null;
  var BAR_ATTR="data-ark-next-bar";
  function clear(){
    var bars=document.querySelectorAll("["+BAR_ATTR+"]");
    for(var i=0;i<bars.length;i++)if(bars[i].parentNode)bars[i].parentNode.removeChild(bars[i]);
  }
  function bar(){
    var wrap=document.createElement("div");
    wrap.setAttribute("style","display:flex;flex-wrap:wrap;gap:6px;margin:6px 0;");
    for(var i=0;i<state.items.length;i++){
      (function(item,index){
        var el=document.createElement("button");
        el.type="button";
        el.setAttribute("data-index",String(index));
        el.setAttribute("style","display:flex;flex-direction:column;align-items:flex-start;gap:2px;flex:1 1 180px;min-width:0;max-width:100%;padding:7px 11px;border:1px solid rgba(16,185,129,.45);border-radius:10px;background:rgba(16,185,129,.08);color:inherit;text-align:left;cursor:pointer;font:500 13px/1.35 system-ui,sans-serif;");
        var label=document.createElement("span");
        label.textContent="\\u21b3 "+item.label;
        el.appendChild(label);
        if(item.reason){
          var reason=document.createElement("span");
          reason.textContent=item.reason;
          reason.setAttribute("style","font-size:11px;opacity:.65;");
          el.appendChild(reason);
        }
        el.addEventListener("click",function(event){
          event.preventDefault();
          event.stopPropagation();
          if(port)port.postMessage({type:"ark:diagram-next-pick",toolUseId:state.toolUseId,index:index});
        });
        wrap.appendChild(el);
      })(state.items[i],i);
    }
    return wrap;
  }
  var observer=null;
  var scheduled=false;
  // The diagram's own script may replace or add the marked element. Our own changes are
  // not seen: render() stops observing while it edits the DOM (as in the TODO layer)
  // Only changes to marked elements count. Other layers (TODO, next actions, sketch)
  // also edit the DOM; reacting to them would make two layers redraw each other forever,
  // replacing the buttons so often that a press never lands on the same element
  function touchesMarks(records){
    for(var i=0;i<records.length;i++){
      var r=records[i];
      if(r.type==="attributes")return true;
      var lists=[r.addedNodes,r.removedNodes];
      for(var l=0;l<2;l++){
        for(var j=0;j<lists[l].length;j++){
          var n=lists[l][j];
          if(n.nodeType!==1)continue;
          if(n.matches("[data-ark-next]")||n.querySelector("[data-ark-next]"))return true;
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
    observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["data-ark-next"]});
  }
  function render(){
    if(observer)observer.disconnect();
    draw();
    if(state&&state.items.length>0)observe();
  }
  function draw(){
    clear();
    if(!state||state.items.length===0)return;
    var targets=document.querySelectorAll("[data-ark-next]");
    for(var i=0;i<targets.length;i++){
      // An HTML child of an SVG element is not rendered: put the mark on an HTML element
      if(targets[i].namespaceURI==="http://www.w3.org/2000/svg")continue;
      var host=document.createElement("div");
      host.setAttribute(BAR_ATTR,"");
      host.setAttribute("style","all:initial;display:block;color:inherit;");
      host.attachShadow({mode:"open"}).appendChild(bar());
      targets[i].appendChild(host);
    }
  }
  function valid(data){
    if(!data||typeof data.toolUseId!=="string"||!Array.isArray(data.items))return false;
    for(var i=0;i<data.items.length;i++){
      var it=data.items[i];
      if(!it||typeof it.label!=="string"||(it.reason!=null&&typeof it.reason!=="string"))return false;
    }
    return true;
  }
  window.addEventListener("message",function(event){
    if(port||!event.data||event.data.type!=="ark:diagram-init"||!event.ports||!event.ports[0])return;
    port=event.ports[0];
    port.addEventListener("message",function(e){
      var data=e.data;
      if(!data||data.type!=="ark:diagram-next"||!valid(data))return;
      state=data;
      render();
    });
    port.start();
  });
})();
</script>`;

const scriptContentStart = NEXT_LAYER.indexOf(">") + 1;
const scriptContentEnd = NEXT_LAYER.lastIndexOf("</script>");
const minifyNextLayerJavaScript = createCachedMinifier(
  NEXT_LAYER.slice(scriptContentStart, scriptContentEnd),
  "js"
);

let minifiedNextLayer: string | undefined;

function getMinifiedNextLayer(): string {
  if (minifiedNextLayer === undefined) {
    minifiedNextLayer = `${NEXT_LAYER.slice(0, scriptContentStart)}${minifyNextLayerJavaScript()}${NEXT_LAYER.slice(scriptContentEnd)}`;
  }
  return minifiedNextLayer;
}

// 本文に marker の語が書かれているだけの板で注入が止まらないよう、実際に注入した
// <script id="..."> の有無で見る (リンク層と同じ)
const INJECTED_SCRIPT_RE = new RegExp(
  `<script[^>]*\\bid=["']${DIAGRAM_NEXT_LAYER_MARKER}["']`,
  "i"
);

/** </body> 直前へ 1 回だけ注入する。注入済みならそのまま返す。 */
export function injectDiagramNextLayer(html: string): string {
  if (INJECTED_SCRIPT_RE.test(html)) return html;
  const layer = getMinifiedNextLayer();
  const bodyClose = html.toLowerCase().lastIndexOf("</body>");
  if (bodyClose < 0) return `${html}${layer}`;
  return `${html.slice(0, bodyClose)}${layer}${html.slice(bodyClose)}`;
}
