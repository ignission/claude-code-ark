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
 * - ボタンは要素の中に足す shadow DOM に描く (図の CSS と混ざらない)。
 *   図を画像にする層は文書を写すので、shadow DOM の中身は写らない
 * - 図の文字を主役にし、ボタンは控えめにする。完了と戻すは行頭の丸いチェック、
 *   消すは末尾の「×」、ほかの操作 (始める・開く) は末尾の小さな文字のボタンにする
 *   (枠付きのボタンを並べると、狭い列で折り返して図の文字より目立った)
 * - 完了した要素には `data-ark-todo-done` を付け、打ち消し線で薄くする
 * - 状態に無い id の要素 (消したTODO) は隠す。消したあと Claude が図を描き直すまで、
 *   ボタンの無い行が残って消えていないように見えたため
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
  var GONE_ATTR="data-ark-todo-gone";
  var CHECK_ACTIONS={done:true,undone:true};
  // Buttons drawn in the diagram take the row's text color, so they read on a light or a dark
  // diagram alike. The tray is Ark's own box, so it follows the system theme as Ark does
  var DARK=!!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);
  var TRAY=DARK?{fg:"#e6edf3",bg:"#161b22",line:"#30363d",head:"#21262d",muted:"#8d96a0"}:{fg:"#1f2328",bg:"#fff",line:"#d0d7de",head:"#f6f8fa",muted:"#59636e"};
  var BASE="all:initial;font:500 12px/1.4 system-ui,sans-serif;cursor:pointer;-webkit-tap-highlight-color:transparent;";
  var style=document.createElement("style");
  style.textContent="["+DONE_ATTR+"]{text-decoration:line-through;opacity:.55;}["+GONE_ATTR+"]{display:none!important;}";
  (document.head||document.documentElement).appendChild(style);
  function send(id,action){
    if(port)port.postMessage({type:"ark:diagram-todo-action",id:id,action:action});
  }
  function press(el,item,spec){
    el.type="button";
    el.setAttribute("data-action",spec.action);
    el.setAttribute("aria-label",spec.label);
    el.title=spec.label;
    el.addEventListener("click",function(event){
      event.preventDefault();
      event.stopPropagation();
      send(item.id,spec.action);
    });
    return el;
  }
  // The round check at the head of the row: done when empty, undone when checked
  function check(item){
    for(var i=0;i<item.buttons.length;i++){
      var spec=item.buttons[i];
      if(!CHECK_ACTIONS[spec.action])continue;
      var el=press(document.createElement("button"),item,spec);
      var on=spec.action==="undone";
      // The circle is 16px, but the button around it is 30px to be pressable by a finger.
      // Negative margins keep the row's layout as if only the circle were there
      el.setAttribute("style",BASE+"display:inline-block;box-sizing:border-box;padding:7px;margin:-7px -1px -7px -7px;vertical-align:-2px;color:inherit;");
      var dot=document.createElement("span");
      dot.textContent=on?"\u2713":"";
      dot.setAttribute("style","display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:16px;height:16px;border-radius:50%;font:700 11px/1 system-ui,sans-serif;"+(on?"background:#1a7f37;color:#fff;border:1.5px solid #1a7f37;":"background:transparent;border:1.5px solid currentColor;opacity:.5;"));
      el.appendChild(dot);
      return el;
    }
    return null;
  }
  // The other actions, after the text: small text buttons, and a muted × for remove
  function actions(item){
    var wrap=document.createElement("span");
    wrap.setAttribute("style","display:inline;margin-left:6px;white-space:normal;");
    for(var i=0;i<item.buttons.length;i++){
      var spec=item.buttons[i];
      if(CHECK_ACTIONS[spec.action])continue;
      var el=press(document.createElement("button"),item,spec);
      if(spec.action==="remove"){
        el.textContent="\u00d7";
        el.setAttribute("style",BASE+"display:inline-block;padding:7px 8px;margin:-7px -4px -7px 0;color:inherit;opacity:.45;font-size:15px;line-height:1;vertical-align:-1px;");
      }else{
        el.textContent=spec.label;
        el.setAttribute("style",BASE+"display:inline-block;padding:6px 4px;margin:-6px 0;color:inherit;opacity:.7;text-decoration:underline;text-underline-offset:2px;white-space:nowrap;");
      }
      wrap.appendChild(el);
    }
    return wrap;
  }
  function host(child){
    var h=document.createElement("span");
    h.setAttribute(BAR_ATTR,"");
    h.setAttribute("style","all:initial;display:inline;color:inherit;");
    h.attachShadow({mode:"open"}).appendChild(child);
    return h;
  }
  function clearBars(){
    var bars=document.querySelectorAll("["+BAR_ATTR+"]");
    for(var i=0;i<bars.length;i++)if(bars[i].parentNode)bars[i].parentNode.removeChild(bars[i]);
    var marked=document.querySelectorAll("["+DONE_ATTR+"],["+GONE_ATTR+"]");
    for(var j=0;j<marked.length;j++){marked[j].removeAttribute(DONE_ATTR);marked[j].removeAttribute(GONE_ATTR);}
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
    box.setAttribute("style","font:13px/1.45 system-ui,sans-serif;color:"+TRAY.fg+";background:"+TRAY.bg+";border:1px solid "+TRAY.line+";border-radius:10px;box-shadow:0 4px 14px rgba(0,0,0,.12);overflow:hidden;");
    var head=document.createElement("button");
    head.type="button";
    head.setAttribute("data-key","tray");
    head.textContent=state.trayTitle+" ("+items.length+")";
    head.setAttribute("style","display:block;width:100%;text-align:left;padding:7px 11px;border:0;background:"+TRAY.head+";font:600 12px/1.2 system-ui,sans-serif;color:"+TRAY.muted+";cursor:pointer;");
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
        li.setAttribute("style","padding:5px 0;border-top:1px solid "+TRAY.line+";");
        var mark=check(items[i]);
        if(mark)li.appendChild(mark);
        var text=document.createElement("span");
        text.textContent=items[i].text;
        li.appendChild(text);
        li.appendChild(actions(items[i]));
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
      // Not in the state: the TODO was removed (or never existed). Hide the row until
      // Claude redraws the diagram, so a removed TODO does not look left behind
      if(!item){targets[i].setAttribute(GONE_ATTR,"");continue;}
      if(item.done)targets[i].setAttribute(DONE_ATTR,"");
      // An HTML child of an SVG element is not rendered, so the buttons could not be
      // pressed there. Leave the TODO to the tray instead
      if(targets[i].namespaceURI==="http://www.w3.org/2000/svg")continue;
      drawn[id]=true;
      var mark=check(item);
      if(mark)targets[i].insertBefore(host(mark),targets[i].firstChild);
      targets[i].appendChild(host(actions(item)));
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
