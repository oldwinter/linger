import { createHash } from "node:crypto";
import type { StoredWikiGraph } from "./build.js";
import { pairTies, type TieKind } from "./pair-strength.js";

export interface TimelineEvent {
  id: string;
  day: string;
  title: string;
}

const TYPE_COLORS: Record<string, string> = {
  session: "#3b82f6",
  client: "#f59e0b",
  contact: "#ec4899",
  project: "#10b981",
  topic: "#8b5cf6",
  adr: "#0ea5e9",
  runbook: "#ef4444",
  idea: "#eab308",
};

/**
 * Render the graph on demand; do not persist a second graph or HTML cache.
 * Native link edges come first; an inferred edge is drawn only for a pair of
 * pages no earlier edge already joins, so each pair shows its strongest tie.
 */
export function renderGraphVisualization(
  graph: StoredWikiGraph,
  options: { embedded?: boolean; events?: TimelineEvent[] } = {},
): string {
  const nodes = graph.nodes
    .filter((node) => node.id !== "index" && !node.id.endsWith("/index"))
    .map((node) => ({ ...node, category: nodeCategory(node.id) }));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const types = [...new Set(nodes.map((node) => node.category))].sort();
  const data = JSON.stringify({
    root: options.embedded ? "Knowledge Graph" : graph.root,
    generatedAt: graph.generatedAt,
    types,
    nodes,
    timelineEvents: options.events ?? [],
    edges: visibleEdges(graph, nodeIds),
    typeColors: Object.fromEntries(
      types.map((type) => [
        type,
        TYPE_COLORS[type.toLocaleLowerCase("en-US")] ?? "#64748b",
      ]),
    ),
  })
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  const script = `const graph=${data};
const input=document.querySelector('#search'),typeOptions=document.querySelector('#type-options'),details=document.querySelector('#details'),status=document.querySelector('#status');
const color=new Map(Object.entries(graph.typeColors));
const byId=new Map(graph.nodes.map(node=>[node.id,node]));
function text(parent,tag,value){const el=document.createElement(tag);el.textContent=value;parent.append(el);return el;}
function selectedTypes(){return new Set([...typeOptions.querySelectorAll('input[type=checkbox]:checked')].map(input=>input.value));}
function setAllTypes(checked){typeOptions.querySelectorAll('input[type=checkbox]').forEach(input=>{input.checked=checked});draw();}
let draw=()=>{};
for(const name of graph.types){const label=document.createElement('label');label.className='type-option';const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.value=name;checkbox.checked=true;checkbox.setAttribute('aria-label','Show '+name);checkbox.addEventListener('change',()=>draw());const dot=document.createElement('span');dot.className='type-dot';dot.style.setProperty('--color',color.get(name)||'#64748b');label.append(checkbox,dot,document.createTextNode(name));typeOptions.append(label);}
function show(node){details.replaceChildren();const close=text(details,'button','Close');close.onclick=()=>{details.hidden=true};text(details,'h2',node.title);text(details,'p',node.category+' · '+node.tags.join(', ')).className='tag';text(details,'p',node.description);text(details,'h3','Linked pages');const linked=[...new Set([...node.links,...node.backlinks])].map(id=>byId.get(id)).filter(Boolean);for(const page of linked){const button=text(details,'button',page.title);button.style.float='none';button.onclick=()=>show(page);}text(details,'h3','Page content');text(details,'pre',node.body);details.hidden=false;}
const svg=document.querySelector('svg');
function element(parent,tag,attributes={}) {
  const item=document.createElementNS(svg.namespaceURI,tag);
  for(const [key,value] of Object.entries(attributes)) item.setAttribute(key,value);
  parent.append(item);
  return item;
}
const layer=element(svg,'g');
let zoom=1, panX=0, panY=0, drag, frame;
function transform() {
  layer.setAttribute('transform','translate('+panX+' '+panY+') scale('+zoom+')');
}
svg.addEventListener('wheel',event=>{
  event.preventDefault();
  const bounds=svg.getBoundingClientRect();
  const x=event.clientX-bounds.left, y=event.clientY-bounds.top;
  const next=Math.max(.15,Math.min(4,zoom*Math.exp(-event.deltaY*.001)));
  panX=x-(x-panX)*next/zoom;
  panY=y-(y-panY)*next/zoom;
  zoom=next;
  transform();
},{passive:false});
svg.addEventListener('pointerdown',event=>{
  if(event.button!==0 || drag) return;
  event.target.setPointerCapture(event.pointerId);
  drag={id:event.pointerId,node:event.target.point,x:event.clientX,y:event.clientY};
});
svg.addEventListener('pointermove',event=>{
  if(!drag || drag.id!==event.pointerId) return;
  const dx=event.clientX-drag.x, dy=event.clientY-drag.y;
  drag.x=event.clientX;
  drag.y=event.clientY;
  if(drag.node) {
    drag.node.x+=dx/zoom;
    drag.node.y+=dy/zoom;
    drag.node.paint();
  } else {
    panX+=dx;
    panY+=dy;
    transform();
  }
});
svg.addEventListener('lostpointercapture',()=>{drag=null});

// Spring links and short-range repulsion. Only compare neighboring grid
// cells, and stop scheduling frames once the layout cools.
function relax(nodes,edges,cx,cy,alpha) {
  function spring(a,b,distance,strength) {
    const dx=b.x-a.x, dy=b.y-a.y;
    const length=Math.hypot(dx,dy) || 1;
    const force=(length-distance)*strength/length;
    a.dx+=dx*force; a.dy+=dy*force;
    b.dx-=dx*force; b.dy-=dy*force;
  }
  const grid=new Map();
  for(const node of nodes) {
    node.dx=(cx-node.x)*.012;
    node.dy=(cy-node.y)*.012;
    const col=Math.floor(node.x/72), row=Math.floor(node.y/72);
    for(let x=col-1;x<=col+1;x++) for(let y=row-1;y<=row+1;y++) {
      for(const other of grid.get(x+','+y) || []) {
        if(Math.hypot(node.x-other.x,node.y-other.y)<72) spring(node,other,72,.25);
      }
    }
    const key=col+','+row;
    if(!grid.has(key)) grid.set(key,[]);
    grid.get(key).push(node);
  }
  for(const edge of edges) spring(edge.source,edge.target,100,.08);
  for(const node of nodes) {
    if(drag?.node===node) continue;
    const step=alpha*Math.min(1,12/(Math.hypot(node.dx,node.dy)||1));
    node.x+=node.dx*step; node.y+=node.dy*step;
  }
}
draw=()=>{
  cancelAnimationFrame(frame);
  layer.replaceChildren();
  const query=input.value.trim().toLowerCase(), types=selectedTypes();
  const cx=svg.clientWidth/2, cy=svg.clientHeight/2;
  const nodes=graph.nodes.filter(node=>types.has(node.category)&&
    (!query||[node.title,node.description,node.body,...node.tags].join(' ').toLowerCase().includes(query))
  ).map((node,i)=>{
    const angle=i*2.39996, radius=32*Math.sqrt(i);
    return {...node,x:cx+radius*Math.cos(angle),y:cy+radius*Math.sin(angle)};
  });
  const points=new Map(nodes.map(node=>[node.id,node]));
  const edges=[];
  for(const edge of graph.edges) {
    const source=points.get(edge.source),target=points.get(edge.target);
    if(source && target) edges.push({source,target,line:element(layer,'line',{class:'link'})});
  }
  document.querySelector('#stats').textContent=nodes.length+' pages · '+edges.length+' links';
  status.textContent=nodes.length?'':'No matching pages.';
  function paint() {
    for(const {source,target,line} of edges) {
      line.setAttribute('x1',source.x); line.setAttribute('y1',source.y);
      line.setAttribute('x2',target.x); line.setAttribute('y2',target.y);
    }
    for(const node of nodes) node.group.setAttribute('transform','translate('+node.x+' '+node.y+')');
  }
  for(const node of nodes) {
    node.paint=paint;
    node.group=element(layer,'g');
    const circle=element(node.group,'circle',{
      class:'node',r:Math.min(15,5+Math.sqrt(node.size)/22),fill:color.get(node.category)||'#64748b',
      tabindex:0,role:'button','aria-label':node.title
    });
    circle.point=node;
    circle.onclick=()=>show(node);
    circle.onkeydown=event=>{if(event.key==='Enter'||event.key===' ') show(node)};
    element(circle,'title').textContent=node.title;
    element(node.group,'text',{class:'label',x:12,y:4}).textContent=
      node.title.length>32?node.title.slice(0,29)+'…':node.title;
  }
  let ticks=60;
  function tick() {
    relax(nodes,edges,cx,cy,ticks/60);
    paint();
    if(--ticks>0 && nodes.length>1) frame=requestAnimationFrame(tick);
  }
  tick();
};
input.addEventListener('input',draw);
document.querySelector('#select-all').onclick=()=>setAllTypes(true);
document.querySelector('#select-none').onclick=()=>setAllTypes(false);
window.addEventListener('resize',draw);
draw();`;
  const digest = createHash("sha256").update(script).digest("base64");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; connect-src 'none'; img-src data:; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>Knowledge Graph</title>
<style>
*{box-sizing:border-box}body{margin:0;font:14px system-ui,sans-serif;color:#1d2622;background:#f5f6f2}header{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid #d9ded9;background:white}h1{font-size:16px;margin:0}input,button{font:inherit}input[type=search],button{padding:7px 10px;border:1px solid #c7cec9;border-radius:4px;background:white}input[type=search]{min-width:180px}#stats{color:#68736d;margin-left:auto}main{position:relative;height:calc(100vh - 61px);min-height:320px}svg{width:100%;height:100%;display:block;touch-action:none;user-select:none}.link{stroke:#879ba0;stroke-opacity:.5}.node{cursor:pointer;stroke:white;stroke-width:1.5}.node:focus{stroke:#17201c;stroke-width:3}.label{font-size:11px;pointer-events:none;fill:#344741}.type-filters{position:absolute;z-index:3;top:12px;left:12px;min-width:170px;max-width:240px;border:1px solid #d9ded9;border-radius:7px;background:#fffffff2;padding:10px 12px;box-shadow:0 3px 14px #17201c12}.type-filters h2{font-size:12px;margin:0 0 8px}.type-actions{display:flex;gap:6px;margin-bottom:7px}.type-actions button{padding:3px 7px;font-size:11px}.type-options{display:grid;gap:6px}.type-option{display:flex;align-items:center;gap:7px;cursor:pointer;font-size:12px}.type-option input{margin:0}.type-dot{width:9px;height:9px;border-radius:999px;background:var(--color);flex:none}aside{position:absolute;z-index:4;right:12px;top:12px;bottom:12px;width:min(360px,calc(100% - 24px));overflow:auto;background:#fff;border:1px solid #d9ded9;border-radius:6px;padding:16px;box-shadow:0 4px 24px #17201c15}aside[hidden]{display:none}aside h2{font-size:18px}aside p,aside pre{white-space:pre-wrap;overflow-wrap:anywhere}aside pre{font:13px/1.6 system-ui}aside button{float:right}#status{position:absolute;left:16px;bottom:12px;color:#68736d}.tag{color:#68736d}
</style></head><body><header><h1>Knowledge Graph</h1><input id="search" type="search" aria-label="Search graph" placeholder="Search pages"><span id="stats"></span></header><main><section class="type-filters" aria-label="Node type filters"><h2>Node types</h2><div class="type-actions"><button id="select-all" type="button">All</button><button id="select-none" type="button">None</button></div><div id="type-options" class="type-options"></div></section><svg aria-label="Knowledge graph" role="img"></svg><p id="status" role="status">Loading graph…</p><aside id="details" hidden aria-label="Page details"></aside></main>
<script>${script}</script></body></html>`;
}

function nodeCategory(id: string): string {
  const root = id.split("/", 1)[0]?.toLocaleLowerCase("en-US");
  if (root === "sessions") return "Session";
  if (root === "clients") return "Client";
  if (root === "contacts") return "Contact";
  if (root === "projects") return "Project";
  if (root === "topics") return "Topic";
  if (root === "adrs") return "ADR";
  if (root === "runbooks") return "Runbook";
  if (root === "ideas") return "Idea";
  return "Other";
}

/**
 * One edge per pair of pages, carrying every tie between them: native links
 * keep their direction and draw solid, a pair tied only by inference draws
 * as its strongest inferred kind, and `strength` is the pair strength.
 */
function visibleEdges(graph: StoredWikiGraph, nodeIds: ReadonlySet<string>) {
  const ties = pairTies(graph);
  const seen = new Set<string>();
  const edges: Array<{
    source: string;
    target: string;
    kind?: "mention";
    strength: number;
    kinds: TieKind[];
    weights: Partial<Record<TieKind, number>>;
  }> = [];
  for (const { source, target } of [
    ...graph.edges,
    ...(graph.inferredEdges ?? []),
  ]) {
    if (!nodeIds.has(source) || !nodeIds.has(target)) continue;
    const pair = [source, target].sort().join("\n");
    if (seen.has(pair)) continue;
    seen.add(pair);
    const tie = ties.get(source)?.get(target);
    if (!tie) continue;
    edges.push({
      source,
      target,
      ...(tie.kinds.includes("link") ? {} : { kind: "mention" as const }),
      strength: tie.strength,
      kinds: tie.kinds,
      weights: tie.weights,
    });
  }
  return edges;
}
