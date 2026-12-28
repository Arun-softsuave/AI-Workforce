// 3.9.3 (G7): the web graph page – one self-contained HTML file, vanilla JS force layout on a canvas, no external CDN.
// Reads ?space=&vt= from its own URL and loads graph.json with the same token. Note text is shown with textContent only.
export const GRAPH_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Team brain graph</title>
<style>
*{box-sizing:border-box}body{margin:0;font:14px system-ui,sans-serif;display:flex;height:100vh;color:#222;background:#fafafa}
#side{width:340px;border-right:1px solid #ddd;padding:12px;overflow:auto;background:#fff}
#main{flex:1;position:relative}canvas{width:100%;height:100%;display:block;cursor:grab}
h1{font-size:16px;margin:0 0 8px}label{display:inline-flex;align-items:center;gap:4px;margin:2px 8px 2px 0;font-size:13px}
input[type=search],select{width:100%;padding:6px;margin:6px 0;border:1px solid #ccc;border-radius:4px}
.dot{width:10px;height:10px;border-radius:50%;display:inline-block}
#note{white-space:pre-wrap;border-top:1px solid #eee;margin-top:10px;padding-top:10px;font-size:13px}
#meta{color:#666;font-size:12px}#err{color:#b00}
</style></head><body>
<div id="side"><h1 id="title">Team brain graph</h1>
<input id="q" type="search" placeholder="Search notes">
<select id="status"><option value="live">Active and open</option><option value="all">All statuses</option><option value="active">Active</option><option value="open">Open</option><option value="replaced">Replaced</option><option value="wrong">Wrong</option></select>
<div id="kinds"></div><div id="count"></div><div id="err"></div>
<div id="note"><span id="meta">Click a node to read the note.</span><div id="ntext"></div></div></div>
<div id="main"><canvas id="c"></canvas></div>
<script>
const COLORS={decision:'#4e79a7',requirement:'#f28e2b',rule:'#e15759',lesson:'#76b7b2',fact:'#59a14f',convention:'#edc948',doc:'#b07aa1',answer:'#ff9da7',open:'#9c755f',owner:'#bab0ac',date:'#86bcb6',hub:'#8cd17d'};
const P=new URLSearchParams(location.search);const space=P.get('space')||'';const vt=P.get('vt')||'';
document.getElementById('title').textContent='Team brain: '+space;
const cv=document.getElementById('c'),ctx=cv.getContext('2d');let W=0,H=0,nodes=[],edges=[],byId={},sel=null,off={x:0,y:0},scale=1;
const kindOn={};
function resize(){const r=cv.getBoundingClientRect();W=cv.width=r.width*devicePixelRatio;H=cv.height=r.height*devicePixelRatio}
addEventListener('resize',resize);
function visible(n){const st=document.getElementById('status').value;const q=document.getElementById('q').value.toLowerCase();
if(!kindOn[n.kind])return false;
if(st==='live'&&!(n.status==='active'||n.status==='open'))return false;if(st!=='live'&&st!=='all'&&n.status!==st)return false;
if(q&&!((n.subject||'')+' '+(n.claim||'')+' '+(n.body||'')).toLowerCase().includes(q))return false;return true}
function step(){const vis=nodes.filter(n=>n.vis);const k=60;
for(let i=0;i<vis.length;i++){const a=vis[i];for(let j=i+1;j<vis.length;j++){const b=vis[j];let dx=a.x-b.x,dy=a.y-b.y,d2=dx*dx+dy*dy+0.01;if(d2>90000)continue;const f=k*k/d2;a.vx+=dx*f*0.02;a.vy+=dy*f*0.02;b.vx-=dx*f*0.02;b.vy-=dy*f*0.02}}
for(const e of edges){const a=byId[e.from],b=byId[e.to];if(!a||!b||!a.vis||!b.vis)continue;const dx=b.x-a.x,dy=b.y-a.y,d=Math.sqrt(dx*dx+dy*dy)+0.01,f=(d-k)*0.01;a.vx+=dx/d*f*d*0.05;a.vy+=dy/d*f*d*0.05;b.vx-=dx/d*f*d*0.05;b.vy-=dy/d*f*d*0.05}
for(const n of vis){n.vx-=n.x*0.002;n.vy-=n.y*0.002;n.vx*=0.85;n.vy*=0.85;if(n!==drag){n.x+=Math.max(-20,Math.min(20,n.vx));n.y+=Math.max(-20,Math.min(20,n.vy))}}}
function draw(){ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,W,H);ctx.setTransform(scale*devicePixelRatio,0,0,scale*devicePixelRatio,W/2+off.x*devicePixelRatio,H/2+off.y*devicePixelRatio);
ctx.strokeStyle='rgba(0,0,0,.15)';ctx.lineWidth=1/scale;for(const e of edges){const a=byId[e.from],b=byId[e.to];if(!a||!b||!a.vis||!b.vis)continue;ctx.beginPath();ctx.moveTo(a.x,a.y);ctx.lineTo(b.x,b.y);ctx.stroke()}
for(const n of nodes){if(!n.vis)continue;const r=n.kind==='hub'?7:4.5;ctx.beginPath();ctx.arc(n.x,n.y,r,0,7);ctx.fillStyle=COLORS[n.kind]||'#999';ctx.globalAlpha=n.status==='replaced'||n.status==='wrong'?0.35:1;ctx.fill();ctx.globalAlpha=1;
if(n===sel){ctx.lineWidth=2/scale;ctx.strokeStyle='#000';ctx.stroke();ctx.strokeStyle='rgba(0,0,0,.15)';ctx.lineWidth=1/scale}
if(n.kind==='hub'||scale>1.6){ctx.fillStyle='#333';ctx.font=(11/scale)+'px system-ui';ctx.fillText((n.subject||n.claim||'').slice(0,40),n.x+r+2,n.y+3)}}}
function loop(){step();draw();requestAnimationFrame(loop)}
function refilter(){let c=0;for(const n of nodes){n.vis=visible(n);if(n.vis)c++}document.getElementById('count').textContent=c+' of '+nodes.length+' notes shown'}
function toWorld(ev){const r=cv.getBoundingClientRect();return{x:(ev.clientX-r.left-r.width/2-off.x)/scale,y:(ev.clientY-r.top-r.height/2-off.y)/scale}}
function hit(p){let best=null,bd=100;for(const n of nodes){if(!n.vis)continue;const d=(n.x-p.x)**2+(n.y-p.y)**2;if(d<bd){bd=d;best=n}}return best}
let drag=null,pan=null;
cv.addEventListener('mousedown',ev=>{const p=toWorld(ev);const n=hit(p);if(n){drag=n;show(n)}else pan={x:ev.clientX-off.x,y:ev.clientY-off.y}});
addEventListener('mousemove',ev=>{if(drag){const p=toWorld(ev);drag.x=p.x;drag.y=p.y}else if(pan){off.x=ev.clientX-pan.x;off.y=ev.clientY-pan.y}});
addEventListener('mouseup',()=>{drag=null;pan=null});
cv.addEventListener('wheel',ev=>{ev.preventDefault();scale=Math.max(0.2,Math.min(5,scale*(ev.deltaY<0?1.1:0.9)))},{passive:false});
function show(n){sel=n;document.getElementById('meta').textContent=n.kind+' · '+n.status+' · '+(n.said_by||'')+' '+String(n.said_at||'').slice(0,10)+(n.source_ref?' · '+n.source_ref:'');
document.getElementById('ntext').textContent=(n.subject?n.subject+'\\n\\n':'')+(n.body||n.claim||'')}
document.getElementById('q').addEventListener('input',refilter);document.getElementById('status').addEventListener('change',refilter);
fetch('graph.json?space='+encodeURIComponent(space)+'&vt='+encodeURIComponent(vt)).then(r=>r.ok?r.json():r.json().then(j=>Promise.reject(new Error(j.error||r.status)))).then(g=>{
nodes=g.nodes.map((n,i)=>({...n,x:Math.cos(i)*200*Math.random(),y:Math.sin(i)*200*Math.random(),vx:0,vy:0,vis:true}));edges=g.edges;byId=Object.fromEntries(nodes.map(n=>[n.id,n]));
const kinds=[...new Set(nodes.map(n=>n.kind))].sort();const box=document.getElementById('kinds');
for(const k of kinds){kindOn[k]=true;const l=document.createElement('label');const c=document.createElement('input');c.type='checkbox';c.checked=true;c.onchange=()=>{kindOn[k]=c.checked;refilter()};
const d=document.createElement('span');d.className='dot';d.style.background=COLORS[k]||'#999';l.append(c,d,document.createTextNode(k+' ('+nodes.filter(n=>n.kind===k).length+')'));box.append(l)}
refilter();resize();loop()}).catch(e=>{document.getElementById('err').textContent='Could not load the graph: '+e.message});
</script></body></html>`;
