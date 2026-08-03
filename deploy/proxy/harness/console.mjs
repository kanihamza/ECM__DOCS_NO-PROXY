#!/usr/bin/env node
/**
 * Harness — control console.
 *
 * A browser UI for driving the proxy and watching what happens: mint a token as any of the
 * six roles or as any of the fifteen deliberately-broken variants, fire any route, inject a
 * backend fault, and watch the audit stream, the stored registry records and the document
 * library update live.
 *
 * REQUESTS ARE MADE SERVER-SIDE, not from the page. Two reasons, and the second is the one
 * that matters: the proxy sends no CORS headers (correctly — it is not a public API), so a
 * browser could not call it directly; and routing every call through here means the console
 * sees the true request and response, including headers a fetch in the page would not be
 * allowed to read.
 */

import http from 'node:http';
import { VARIANTS, ROLE_CLAIMS } from './idp.mjs';

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const readBody = req => new Promise(resolve => {
  const c = []; req.on('data', d => c.push(d));
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')); } catch { resolve({}); } });
});

export function startConsole({ port = 0, host = '127.0.0.1', ctx }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');

    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(PAGE);
    }

    if (url.pathname === '/_api/state') {
      let backend = {};
      try { backend = await (await fetch(`${ctx.backend.url}/_control/state`)).json(); } catch { /* offline */ }
      let idp = {};
      try { idp = await (await fetch(`${ctx.idp.url}/_state`)).json(); } catch { /* offline */ }
      return json(res, 200, {
        services: {
          proxy: ctx.proxy.url, idp: ctx.idp.url, backend: ctx.backend.url,
          console: `http://${host}:${server.address().port}`,
          proxyAlive: ctx.proxy.alive(),
        },
        audit: ctx.auditEvents.slice(-300),
        backend, idp,
        roles: Object.keys(ROLE_CLAIMS), variants: VARIANTS,
        contracts: ctx.contractKeys,
        transcript: ctx.transcript.slice(-100),
      });
    }

    if (url.pathname === '/_api/token' && req.method === 'POST') {
      const b = await readBody(req);
      try {
        const r = await fetch(`${ctx.idp.url}/token`, { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
        return json(res, 200, await r.json());
      } catch (e) { return json(res, 502, { error: String(e.message) }); }
    }

    if (url.pathname === '/_api/request' && req.method === 'POST') {
      const b = await readBody(req);
      const started = Date.now();
      try {
        const headers = { ...(b.headers || {}) };
        if (b.token) headers.Authorization = `Bearer ${b.token}`;
        let payload;
        if (b.rawBody !== undefined) payload = Buffer.from(b.rawBody, 'utf8');
        else if (b.body !== undefined && b.body !== null && b.body !== '') {
          payload = typeof b.body === 'string' ? b.body : JSON.stringify(b.body);
          headers['Content-Type'] = headers['Content-Type'] || 'application/json';
        }
        const r = await fetch(`${ctx.proxy.url}${b.path || '/healthz'}`, {
          method: b.method || 'GET', headers, body: payload,
        });
        const text = await r.text();
        const out = {
          status: r.status, ms: Date.now() - started,
          headers: Object.fromEntries(r.headers), body: text,
          request: { method: b.method || 'GET', path: b.path, authenticated: !!b.token },
        };
        ctx.transcript.push({ at: new Date().toISOString(), ...out.request, status: r.status });
        if (ctx.transcript.length > 300) ctx.transcript.shift();
        return json(res, 200, out);
      } catch (e) {
        return json(res, 200, { status: 0, error: String(e.message), ms: Date.now() - started });
      }
    }

    if (url.pathname === '/_api/fault' && req.method === 'POST') {
      const b = await readBody(req);
      try {
        const r = await fetch(`${ctx.backend.url}/_control/fault`, { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
        return json(res, 200, await r.json());
      } catch (e) { return json(res, 502, { error: String(e.message) }); }
    }

    if (url.pathname === '/_api/reset' && req.method === 'POST') {
      try { await fetch(`${ctx.backend.url}/_control/reset`, { method: 'POST' }); } catch { /* offline */ }
      ctx.auditEvents.length = 0; ctx.transcript.length = 0;
      return json(res, 200, { ok: true });
    }

    if (url.pathname === '/_api/rotate' && req.method === 'POST') {
      try {
        const r = await fetch(`${ctx.idp.url}/rotate`, { method: 'POST' });
        return json(res, 200, await r.json());
      } catch (e) { return json(res, 502, { error: String(e.message) }); }
    }

    json(res, 404, { error: 'not_found' });
  });

  return new Promise(resolve => {
    server.listen(port, host, () => resolve({
      port: server.address().port, url: `http://${host}:${server.address().port}`,
      close: () => new Promise(r => server.close(r)),
    }));
  });
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DGO proxy — harness console</title><style>
*{box-sizing:border-box}
:root{--bg:#0f1115;--panel:#171a21;--line:#2a2f3a;--fg:#e6e9ef;--dim:#98a1b3;--acc:#5b9dff;--ok:#3fb950;--warn:#d29922;--bad:#f85149}
@media(prefers-color-scheme:light){:root{--bg:#f6f7f9;--panel:#fff;--line:#dfe3ea;--fg:#1b1f27;--dim:#5b6472;--acc:#0b62d6}}
body{margin:0;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--bg);color:var(--fg)}
header{padding:14px 20px;border-bottom:1px solid var(--line);display:flex;gap:16px;align-items:baseline;flex-wrap:wrap}
h1{font-size:15px;margin:0;font-weight:600}
.svc{color:var(--dim);font-size:12px}
.svc b{color:var(--fg);font-weight:500}
main{display:grid;grid-template-columns:340px 1fr;gap:0;min-height:calc(100vh - 52px)}
@media(max-width:900px){main{grid-template-columns:1fr}}
aside{border-right:1px solid var(--line);padding:16px;overflow:auto}
section{padding:16px;overflow:auto}
.card{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:12px;margin-bottom:12px}
.card h2{font-size:12px;margin:0 0 10px;text-transform:uppercase;letter-spacing:.08em;color:var(--dim)}
label{display:block;font-size:11px;color:var(--dim);margin:8px 0 3px}
select,input,textarea,button{width:100%;background:var(--bg);color:var(--fg);border:1px solid var(--line);
 border-radius:4px;padding:6px 8px;font:inherit;font-size:12px}
textarea{min-height:70px;resize:vertical}
button{cursor:pointer;background:var(--acc);color:#fff;border-color:transparent;font-weight:600;margin-top:10px}
button.sec{background:transparent;color:var(--fg);border-color:var(--line);font-weight:400}
button:hover{opacity:.9}
.row{display:flex;gap:8px}.row>*{flex:1}
table{width:100%;border-collapse:collapse;font-size:12px}
th{text-align:left;color:var(--dim);font-weight:500;padding:4px 8px 4px 0;border-bottom:1px solid var(--line)}
td{padding:3px 8px 3px 0;border-bottom:1px solid var(--line);vertical-align:top}
pre{background:var(--bg);border:1px solid var(--line);border-radius:4px;padding:10px;overflow:auto;
 font-size:12px;margin:0;max-height:320px;white-space:pre-wrap;word-break:break-all}
.s2{color:var(--ok)}.s4{color:var(--warn)}.s5{color:var(--bad)}.s0{color:var(--bad)}
.tabs{display:flex;gap:4px;margin-bottom:12px;flex-wrap:wrap}
.tabs button{width:auto;padding:5px 12px;background:transparent;border-color:var(--line);color:var(--dim);font-weight:400}
.tabs button.on{background:var(--acc);color:#fff;border-color:transparent;font-weight:600}
.hint{font-size:11px;color:var(--dim);margin-top:6px;line-height:1.45}
.pill{display:inline-block;padding:1px 6px;border-radius:10px;font-size:10px;border:1px solid var(--line);color:var(--dim)}
</style></head><body>
<header><h1>DGO proxy — harness console</h1>
<span class="svc">proxy <b id="s-proxy">…</b></span>
<span class="svc">identity <b id="s-idp">…</b></span>
<span class="svc">systems of record <b id="s-be">…</b></span>
<span class="svc" id="s-live"></span></header>
<main>
<aside>
 <div class="card"><h2>1 · Mint a token</h2>
  <label>Role</label><select id="role"></select>
  <label>Variant</label><select id="variant"></select>
  <div class="hint" id="v-hint"></div>
  <button onclick="mint()">Mint token</button>
  <div class="hint" id="tok-state">no token held</div>
  <button class="sec" onclick="rotate()">Rotate signing key</button>
  <div class="hint">Rotation invalidates every token minted before it — the proxy should
   start refusing the one you hold.</div>
 </div>
 <div class="card"><h2>2 · Send a request</h2>
  <label>Preset</label><select id="preset" onchange="applyPreset()"></select>
  <div class="row"><div><label>Method</label><select id="method">
   <option>GET</option><option selected>POST</option><option>PUT</option></select></div>
   <div><label>Path</label><input id="path" value="/healthz"></div></div>
  <label>Body</label><textarea id="body"></textarea>
  <label><input type="checkbox" id="useTok" checked style="width:auto"> attach the held token</label>
  <button onclick="fire()">Send</button>
 </div>
 <div class="card"><h2>3 · Break something</h2>
  <label>Contract</label><select id="fkey"></select>
  <label>Fault</label><select id="fmode">
   <option value="ok">none — healthy</option><option value="error">500 from the flow</option>
   <option value="notfound">404 from the flow</option><option value="slow">slow (3s)</option>
   <option value="hang">hang (never responds)</option></select>
  <button class="sec" onclick="fault()">Apply fault</button>
  <div class="hint">A 500 should surface as 502 from the proxy; a hang as 504 once the
   upstream timeout elapses.</div>
  <button class="sec" onclick="reset()">Reset all state</button>
 </div>
</aside>
<section>
 <div class="tabs">
  <button class="on" onclick="tab('resp',this)">Last response</button>
  <button onclick="tab('audit',this)">Audit stream</button>
  <button onclick="tab('recs',this)">Registry records</button>
  <button onclick="tab('docs',this)">Document library</button>
  <button onclick="tab('calls',this)">Backend calls</button>
  <button onclick="tab('trans',this)">Transcript</button>
 </div>
 <div id="p-resp"><pre id="resp">Send a request to see the response here.</pre></div>
 <div id="p-audit" hidden><pre id="audit"></pre></div>
 <div id="p-recs" hidden><div id="recs"></div></div>
 <div id="p-docs" hidden><div id="docs"></div></div>
 <div id="p-calls" hidden><div id="calls"></div></div>
 <div id="p-trans" hidden><div id="trans"></div></div>
</section></main>
<script>
let TOKEN='',STATE={},PRESETS=[];
const $=i=>document.getElementById(i);
const esc=s=>String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const cls=s=>'s'+String(s||0)[0];
function tab(n,b){['resp','audit','recs','docs','calls','trans'].forEach(x=>$('p-'+x).hidden=x!==n);
 document.querySelectorAll('.tabs button').forEach(x=>x.classList.remove('on'));b.classList.add('on');}
async function mint(){const r=await(await fetch('/_api/token',{method:'POST',headers:{'Content-Type':'application/json'},
 body:JSON.stringify({role:$('role').value,variant:$('variant').value})})).json();
 if(r.token){TOKEN=r.token;$('tok-state').textContent='holding '+r.role+' / '+r.variant+' — '+r.expected;}
 else $('tok-state').textContent='mint failed: '+(r.error||'?');}
async function rotate(){const r=await(await fetch('/_api/rotate',{method:'POST'})).json();
 $('tok-state').textContent='signing key rotated to '+r.kid+' — the held token should now be refused';}
async function fire(){let b=$('body').value.trim();
 const r=await(await fetch('/_api/request',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({method:$('method').value,path:$('path').value,body:b||undefined,
   token:$('useTok').checked?TOKEN:''})})).json();
 let pretty=r.body;try{pretty=JSON.stringify(JSON.parse(r.body),null,2)}catch(e){}
 $('resp').innerHTML='<span class="'+cls(r.status)+'">HTTP '+(r.status||'connection failed')+'</span>  '+
  r.ms+'ms\\n\\n'+esc(JSON.stringify(r.headers||{},null,2))+'\\n\\n'+esc(pretty||r.error||'');
 tab('resp',document.querySelector('.tabs button'));refresh();}
async function fault(){await fetch('/_api/fault',{method:'POST',headers:{'Content-Type':'application/json'},
 body:JSON.stringify({key:$('fkey').value,mode:$('fmode').value})});refresh();}
async function reset(){await fetch('/_api/reset',{method:'POST'});refresh();}
function applyPreset(){const p=PRESETS[$('preset').value];if(!p)return;
 $('method').value=p.method;$('path').value=p.path;$('body').value=p.body?JSON.stringify(p.body,null,2):'';}
function buildPresets(){
 PRESETS=[{n:'health check',method:'GET',path:'/healthz'},
  {n:'anonymous submission (intake)',method:'POST',path:'/intake/submission',body:{
    correspondenceType:'Incoming',subject:'Request to attend as an observer',
    category:'General Correspondence',sender:{name:'Amina Bello',organisation:'Example NGO',
    organisationType:'NGO'},senderEmail:'amina@example.org',
    description:'Letter requesting observer status.',attachments:[]}},
  {n:'status read-back',method:'POST',path:'/intake/status',
    body:{referenceId:'NITDA-2026-000001',email:'amina@example.org'}},
  {n:'status read-back — WRONG email',method:'POST',path:'/intake/status',
    body:{referenceId:'NITDA-2026-000001',email:'attacker@example.com'}},
  {n:'helpdesk case',method:'POST',path:'/intake/support',
    body:{name:'Amina Bello',email:'amina@example.org',message:'I cannot find my reference.'}},
  {n:'registry scan deposit',method:'PUT',path:'/documents/scan'},
  {n:'unknown contract (fails closed)',method:'POST',path:'/dgo/NOT_A_REAL_CONTRACT',body:{}}];
 (STATE.contracts||[]).forEach(k=>PRESETS.push({n:'contract · '+k,method:'POST',path:'/dgo/'+k,body:{payload:{}}}));
 $('preset').innerHTML=PRESETS.map((p,i)=>'<option value="'+i+'">'+esc(p.n)+'</option>').join('');}
function table(rows,cols){if(!rows.length)return '<p class="hint">nothing yet</p>';
 return '<table><tr>'+cols.map(c=>'<th>'+c[0]+'</th>').join('')+'</tr>'+
  rows.slice().reverse().map(r=>'<tr>'+cols.map(c=>'<td>'+esc(c[1](r)??'')+'</td>').join('')+'</tr>').join('')+'</table>';}
async function refresh(){try{STATE=await(await fetch('/_api/state')).json()}catch(e){return}
 $('s-proxy').textContent=STATE.services.proxy+(STATE.services.proxyAlive?'':' (down)');
 $('s-idp').textContent=STATE.services.idp;$('s-be').textContent=STATE.services.backend;
 $('s-live').textContent=new Date().toLocaleTimeString();
 if(!$('role').options.length){
  $('role').innerHTML=STATE.roles.map(r=>'<option'+(r==='operator'?' selected':'')+'>'+r+'</option>').join('');
  $('variant').innerHTML=Object.keys(STATE.variants).map(v=>'<option>'+v+'</option>').join('');
  $('fkey').innerHTML=(STATE.contracts||[]).map(k=>'<option>'+k+'</option>').join('');
  $('variant').onchange=()=>$('v-hint').textContent=STATE.variants[$('variant').value]||'';
  $('v-hint').textContent=STATE.variants['valid'];buildPresets();applyPreset();}
 $('audit').textContent=(STATE.audit||[]).slice().reverse().map(e=>JSON.stringify(e)).join('\\n')||'no audit lines yet';
 $('recs').innerHTML=table((STATE.backend.submissions)||[],[['reference',r=>r.referenceId],
  ['subject',r=>r.subject],['category',r=>r.category],['sender',r=>r.senderEmail],['channel',r=>r.channel]]);
 $('docs').innerHTML=table((STATE.backend.documents)||[],[['reference',d=>d.reference],['file',d=>d.filename],
  ['bytes',d=>d.size],['sha256',d=>String(d.sha256).slice(0,16)+'…'],['channel',d=>d.channel]]);
 $('calls').innerHTML=table((STATE.backend.calls)||[],[['at',c=>c.at.slice(11,19)],['contract',c=>c.key],
  ['outcome',c=>c.outcome],['identity',c=>c.identity?c.identity.email+' ('+c.identity.role+')':'—']]);
 $('trans').innerHTML=table((STATE.transcript)||[],[['at',t=>t.at.slice(11,19)],['method',t=>t.method],
  ['path',t=>t.path],['auth',t=>t.authenticated?'bearer':'anonymous'],['status',t=>t.status]]);}
refresh();setInterval(refresh,1500);
</script></body></html>`;
