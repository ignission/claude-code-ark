import { createCachedMinifier } from "./injected-minify.js";

export const DIAGRAM_TODO_LAYER_MARKER = "ark-diagram-todo-layer";

/**
 * ボードに描かれた分岐TODOに、完了・始めるのボタンを付ける層。
 *
 * TODOはタブで一覧にせず、会話の地図の上で見せる。地図のどこに置くかは Claude が決め、
 * `data-ark-todo="<todo_list の id>"` を付けた要素として描く。状態とボタンは Ark が持つ:
 * 親 (DiagramPane.tsx) が DB の中身から、TODOごとの状態と押せるボタンを port で送り、
 * この層がそれを要素へ付ける。完了を押せば、Claude が図を描き直すのを待たずに印が変わる。
 *
 * - ボタンは要素の中の末尾に足す shadow DOM に描く (図の CSS と混ざらない)。
 *   図を画像にする層は文書を写すので、shadow DOM の中身は写らない
 * - 完了した要素には `data-ark-todo-done` を付け、打ち消し線で薄くする
 * - 図に描かれていない未完了のTODOは、左下の一覧に出す (右下は手書きの層のボタン)。
 *   地図を描いていない図でも、TODOが見えなくならないようにする
 * - SVG の要素に付けたTODOは、打ち消しの印だけ付けて、ボタンは左下の一覧に出す
 *   (SVG の要素の中に足した HTML は描かれない)
 * - 図のスクリプトがTODOの要素を差し替えたり足したりしたら、覚えている状態で付け直す
 *   (親は同じ状態を送り直さないので、層が自分で見張る)
 * - 何を押せるかは親が決める。この層は送られたボタンを並べ、押されたら id と action を
 *   返すだけ。id がこの worktree のTODOかどうかも親が確かめる
 *
 * port の扱いはリンク層 (diagram-link-layer.ts) と同じ。
 */
export const TODO_LAYER = `<script id="${DIAGRAM_TODO_LAYER_MARKER}">
(function(){
  "use strict";
  var port=null;
  var state=null;
  var trayOpen=false;
  var BAR_ATTR="data-ark-todo-bar";
  var DONE_ATTR="data-ark-todo-done";
  var TONES={
    plain:"background:#fff;color:#1f2328;border-color:#d0d7de;",
    done:"background:#dafbe1;color:#1a7f37;border-color:#4ac26b;",
    open:"background:#fff8c5;color:#9a6700;border-color:#d4a72c;"
  };
  var BUTTON_STYLE="display:inline-flex;align-items:center;min-height:26px;padding:0 9px;border:1px solid;border-radius:6px;font:600 12px/1 system-ui,sans-serif;cursor:pointer;white-space:nowrap;";
  var style=document.createElement("style");
  style.textContent="["+DONE_ATTR+"]{text-decoration:line-through;opacity:.55;}";
  (document.head||document.documentElement).appendChild(style);
  function send(id,action){
    if(port)port.postMessage({type:"ark:diagram-todo-action",id:id,action:action});
  }
  function buttons(item){
    var wrap=document.createElement("span");
    wrap.setAttribute("style","display:inline-flex;flex-wrap:wrap;gap:4px;margin-left:6px;vertical-align:middle;text-decoration:none;");
    for(var i=0;i<item.buttons.length;i++){
      (function(spec){
        var el=document.createElement("button");
        el.type="button";
        el.textContent=spec.label;
        el.setAttribute("data-action",spec.action);
        el.setAttribute("style",BUTTON_STYLE+(TONES[spec.tone]||TONES.plain));
        el.addEventListener("click",function(event){
          event.preventDefault();
          event.stopPropagation();
          send(item.id,spec.action);
        });
        wrap.appendChild(el);
      })(item.buttons[i]);
    }
    return wrap;
  }
  function clearBars(){
    var bars=document.querySelectorAll("["+BAR_ATTR+"]");
    for(var i=0;i<bars.length;i++)if(bars[i].parentNode)bars[i].parentNode.removeChild(bars[i]);
    var done=document.querySelectorAll("["+DONE_ATTR+"]");
    for(var j=0;j<done.length;j++)done[j].removeAttribute(DONE_ATTR);
  }
  var trayHost=null;
  function renderTray(items){
    if(trayHost&&trayHost.parentNode)trayHost.parentNode.removeChild(trayHost);
    trayHost=null;
    if(items.length===0)return;
    trayHost=document.createElement("ark-todo-tray");
    trayHost.setAttribute(BAR_ATTR,"");
    trayHost.setAttribute("style","all:initial!important;position:fixed!important;left:12px!important;bottom:12px!important;z-index:2147483645!important;display:block!important;max-width:calc(100% - 140px)!important;");
    var root=trayHost.attachShadow({mode:"open"});
    var box=document.createElement("div");
    box.setAttribute("style","font:13px/1.45 system-ui,sans-serif;color:#1f2328;background:#fff;border:1px solid #d0d7de;border-radius:10px;box-shadow:0 4px 14px rgba(0,0,0,.12);overflow:hidden;");
    var head=document.createElement("button");
    head.type="button";
    head.setAttribute("data-key","tray");
    head.textContent=state.trayTitle+" ("+items.length+")";
    head.setAttribute("style","display:block;width:100%;text-align:left;padding:7px 11px;border:0;background:#f6f8fa;font:600 12px/1.2 system-ui,sans-serif;color:#59636e;cursor:pointer;");
    head.addEventListener("click",function(event){
      event.preventDefault();
      event.stopPropagation();
      trayOpen=!trayOpen;
      render();
    });
    box.appendChild(head);
    if(trayOpen){
      var list=document.createElement("ul");
      list.setAttribute("style","list-style:none;margin:0;padding:4px 11px 8px;max-height:40vh;overflow:auto;");
      for(var i=0;i<items.length;i++){
        var li=document.createElement("li");
        li.setAttribute("data-ark-tray-todo",items[i].id);
        li.setAttribute("style","padding:5px 0;border-top:1px solid #eaeef2;");
        var text=document.createElement("span");
        text.textContent=items[i].text;
        li.appendChild(text);
        li.appendChild(buttons(items[i]));
        list.appendChild(li);
      }
      box.appendChild(list);
    }
    root.appendChild(box);
    document.body.appendChild(trayHost);
  }
  var observer=null;
  var scheduled=false;
  // The diagram's own script may replace or add TODO elements after we decorated them.
  // Our own changes are not seen: render() stops observing while it edits the DOM
  // (disconnect also drops the records already queued)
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
          if(n.matches("[data-ark-todo]")||n.querySelector("[data-ark-todo]"))return true;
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
    observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["data-ark-todo"]});
  }
  function render(){
    if(observer)observer.disconnect();
    draw();
    if(state)observe();
  }
  function draw(){
    clearBars();
    if(!state)return;
    // No prototype: an id such as "constructor" must not find an inherited value
    var drawn=Object.create(null);
    var targets=document.querySelectorAll("[data-ark-todo]");
    var byId=Object.create(null);
    for(var k=0;k<state.items.length;k++)byId[state.items[k].id]=state.items[k];
    for(var i=0;i<targets.length;i++){
      var id=targets[i].getAttribute("data-ark-todo");
      var item=byId[id];
      if(!item)continue;
      if(item.done)targets[i].setAttribute(DONE_ATTR,"");
      // An HTML child of an SVG element is not rendered, so the buttons could not be
      // pressed there. Leave the TODO to the tray instead
      if(targets[i].namespaceURI==="http://www.w3.org/2000/svg")continue;
      drawn[id]=true;
      var host=document.createElement("span");
      host.setAttribute(BAR_ATTR,"");
      host.setAttribute("style","all:initial;display:inline;");
      host.attachShadow({mode:"open"}).appendChild(buttons(item));
      targets[i].appendChild(host);
    }
    var rest=[];
    for(var j=0;j<state.items.length;j++){
      var it=state.items[j];
      if(!it.done&&!drawn[it.id])rest.push(it);
    }
    renderTray(rest);
  }
  function valid(data){
    if(!data||!Array.isArray(data.items)||typeof data.trayTitle!=="string")return false;
    for(var i=0;i<data.items.length;i++){
      var it=data.items[i];
      if(!it||typeof it.id!=="string"||typeof it.text!=="string"||!Array.isArray(it.buttons))return false;
    }
    return true;
  }
  window.addEventListener("message",function(event){
    if(port||!event.data||event.data.type!=="ark:diagram-init"||!event.ports||!event.ports[0])return;
    port=event.ports[0];
    port.addEventListener("message",function(e){
      var data=e.data;
      if(!data||data.type!=="ark:diagram-todos"||!valid(data))return;
      state=data;
      render();
    });
    port.start();
  });
})();
</script>`;

const scriptContentStart = TODO_LAYER.indexOf(">") + 1;
const scriptContentEnd = TODO_LAYER.lastIndexOf("</script>");
const minifyTodoLayerJavaScript = createCachedMinifier(
  TODO_LAYER.slice(scriptContentStart, scriptContentEnd),
  "js"
);

let minifiedTodoLayer: string | undefined;

function getMinifiedTodoLayer(): string {
  if (minifiedTodoLayer === undefined) {
    minifiedTodoLayer = `${TODO_LAYER.slice(0, scriptContentStart)}${minifyTodoLayerJavaScript()}${TODO_LAYER.slice(scriptContentEnd)}`;
  }
  return minifiedTodoLayer;
}

// 本文に marker の語が書かれているだけの板で注入が止まらないよう、実際に注入した
// <script id="..."> の有無で見る (リンク層と同じ)
const INJECTED_SCRIPT_RE = new RegExp(
  `<script[^>]*\\bid=["']${DIAGRAM_TODO_LAYER_MARKER}["']`,
  "i"
);

/** </body> 直前へ 1 回だけ注入する。注入済みならそのまま返す。 */
export function injectDiagramTodoLayer(html: string): string {
  if (INJECTED_SCRIPT_RE.test(html)) return html;
  const layer = getMinifiedTodoLayer();
  const bodyClose = html.toLowerCase().lastIndexOf("</body>");
  if (bodyClose < 0) return `${html}${layer}`;
  return `${html.slice(0, bodyClose)}${layer}${html.slice(bodyClose)}`;
}
