'use strict';
const $ = id => document.getElementById(id);
const esc = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replaceAll('"','&quot;').replaceAll("'",'&#39;');
const svg = name => '<svg aria-hidden="true"><use href="#i-' + name + '"/></svg>';
const number = n => Number(n).toLocaleString('en-US');
const money = s => {
  const [units, digits] = String(s).split('.');
  return BigInt(units).toLocaleString('en-US') + (digits ? '.' + digits : '') + ' Q';
};
const count = (n,label) => number(n)+' '+label+(n === 1 ? '' : 's');
const short = (s, width=8) => s.slice(0,width)+'…'+s.slice(-5);
const copy = (s,label) => '<button class="copy" type="button" data-copy="'+esc(s)+'" aria-label="Copy '+label+'" title="Copy '+label+'">'+svg('copy')+'</button>';
const href = key => '#/search/'+encodeURIComponent(String(key));
const link = (key, label, cls='') => '<a class="'+cls+'" href="'+esc(href(key))+'" title="'+esc(key)+'">'+esc(label)+'</a>';
const hashLink = (s, size) => link(s,short(s,size),'mono');
const fullId = (s,label,active=false) => '<span class="full-id"><span class="mono">'+(active ? link(s,s) : esc(s))+'</span>'+copy(s,label)+'</span>';
let info, offset = 0, timer, noticeTimer, actionBusy = false, online = false, lastView = '', request;
const now = () => Date.now()+offset;
const label = a => info.labels[a] || short(a,6);
const addressLink = a => link(a,label(a),info.labels[a] ? 'wallet' : 'wallet mono');
const timestamp = t => t ? new Date(t*1000).toISOString().replace('T',' ').replace('.000Z',' UTC') : 'No timestamp recorded';
function age(t) {
  if (!t) return 'Untimed';
  const seconds = Math.max(0,Math.floor(now()/1000)-t);
  if (seconds<2) return 'Just now';
  if (seconds<60) return seconds+'s ago';
  if (seconds<3600) return Math.floor(seconds/60)+'m ago';
  if (seconds<86400) return Math.floor(seconds/3600)+'h ago';
  return Math.floor(seconds/86400)+'d ago';
}
function fitSearch() {
  $('query').placeholder = $('query').clientWidth < 310 ? 'Block, transaction or address' :
    $('query').clientWidth < 410 ? 'Block height, hash, transaction ID or address' :
    'Search by block height, hash, transaction ID or address';
}
new ResizeObserver(fitSearch).observe($('query'));
const ageTag = (t,fallback) => t ? '<time data-ts="'+t+'" title="'+timestamp(t)+'">'+age(t)+'</time>' : fallback;
function tick() {
  if (!info || document.hidden) return;
  if (info.mode === 'demo') {
    const remaining = Math.max(0,(info.nextAt ?? 0)-now());
    const running = online && info.auto && info.nextAt;
    $('next').textContent = !online ? '—' : !running ? 'Paused' : remaining ? Math.ceil(remaining/1000)+'s' : 'Mining…';
    $('dial').toggleAttribute('hidden', !running);
    if (running) $('ring').setAttribute('stroke-dashoffset',100-Math.min(100,remaining/info.intervalMs*100));
  }
  for (const el of document.querySelectorAll('[data-ts]')) {
    const text = age(Number(el.dataset.ts));
    if (el.textContent !== text) el.textContent = text;
  }
}
function blockRow(b) {
  const key = b.hash;
  return '<div class="row" data-open="'+key+'"><span class="icon block">'+svg('cube')+'</span>'+
    '<div class="col title-col">'+link(key,'#'+number(b.height),'bold')+'<small>'+
    ageTag(b.timestamp,b.height ? 'Untimed' : 'Genesis')+'</small></div>'+
    '<div class="col middle">'+(b.miner ? addressLink(b.miner) : 'Genesis')+
    '<small>'+count(b.txCount,'transaction')+'</small></div>'+
    '<div class="col end"><b>'+money(b.reward)+'</b><small>Reward</small></div></div>';
}
function txRow(t) {
  const recipients = [...new Set(t.outputs.map(o=>o.address).filter(a=>a!==t.from))];
  const to = recipients.length>1 ? count(recipients.length,'recipient') : addressLink(recipients[0]??t.from);
  return '<div class="row" data-open="'+t.id+'"><span class="icon payment">'+svg('tx')+'</span>'+
    '<div class="col tx-col"><div class="id-line">'+hashLink(t.id,10)+copy(t.id,'transaction ID')+'</div>'+
    '<small class="route">'+addressLink(t.from)+svg('arrow')+to+'</small></div>'+
    '<div class="col end"><b>'+money(t.amount)+'</b><small>'+ageTag(t.timestamp,link(t.blockHash,'Block #'+t.height))+'</small></div></div>';
}
const rows = (list,render,empty) => list.length ? list.map(render).join('') : '<p class="empty">'+esc(empty)+'</p>';
const panel = (title,content,more='') => '<section class="panel"><div class="panel-heading"><h3>'+title+'</h3>'+
  (more ? '<a href="#/'+more+'">View all '+svg('arrow')+'</a>' : '')+'</div>'+content+'</section>';
const blocks = items => rows(items,blockRow,'No block rewards yet.');
const payments = items => rows(items,txRow,'No confirmed transactions yet.');
const back = '<a class="back" href="#/">'+svg('back')+'Overview</a>';
const field = (name, value) => '<div class="field"><dt>'+name+'</dt><dd>'+value+'</dd></div>';
const details = (name, content, badge='') => '<section class="panel detail"><div class="panel-heading"><h2>'+name+
  '</h2>'+(badge ? '<span class="badge">'+badge+'</span>' : '')+'</div><dl>'+content+'</dl></section>';
const confirmCount = item => count(info.height-item.height+1,'confirmation');
function blockView(b, transactions) {
  const next = b.height < info.height ? link(b.height+1,'Next block →') : '';
  const prev = b.height ? link(b.previous,'← Previous block') : '';
  return '<div class="pager">'+back+'<div>'+prev+next+'</div></div>'+
    details('Block #'+number(b.height),
      field('Block hash',fullId(b.hash,'block hash'))+
      field('Time',b.height===0 ? 'Genesis' : timestamp(b.timestamp))+
      field('Miner',b.miner ? fullId(b.miner,'miner address',true) : 'None')+
      field('Block reward',money(b.reward))+
      field('Transactions',number(b.txCount))+
      field('Difficulty',b.height ? b.bits+' bits' : 'None')+
      field('Nonce',number(b.nonce))+
      field('Block size',number(b.bytes)+' bytes')+
      (b.height ? field('Previous hash',fullId(b.previous,'previous hash',true)) : '')+
      field('Transaction commitment',fullId(b.commitment,'commitment')),confirmCount(b))+
    panel('Transactions',payments(transactions));
}
function txView(t) {
  return '<div class="pager">'+back+'</div>'+details('Transaction',
    field('Transaction ID',fullId(t.id,'transaction ID'))+
    field('Block',link(t.blockHash,'#'+number(t.height)))+
    field('Time',timestamp(t.timestamp))+
    field('Amount transferred',money(t.amount))+
    field('From',fullId(t.from,'sender address',true))+
    t.outputs.map((o,i)=>field(o.address===t.from?'Change / self':'Recipient '+(i+1),
      '<b>'+money(o.value)+'</b>'+fullId(o.address,'output address',true))).join('')+
    field('Fee','0 Q')+field('Size',number(t.bytes)+' bytes')+
    field('Signature','ML-DSA-65 · Verified')+
    field('Inputs',t.inputs.map(input=>fullId(input,'input')).join('')),confirmCount(t));
}
function paymentFlow(t) {
  const inputs=t.inputs.map(input=>'<div class="mono">'+esc(input)+'</div>').join('');
  const outputs=t.outputs.map((o,i)=>'<div>#'+i+' · '+(o.address===t.from?'Change / self':'Recipient')+
    ' · <b>'+money(o.value)+'</b><br>'+addressLink(o.address)+'</div>').join('');
  return '<div class="flow"><div><strong>Inputs</strong>'+inputs+'</div>'+
    '<span aria-hidden="true">→</span><div><strong>Outputs</strong>'+outputs+'</div></div>';
}
function encodedField(name,base64,hex) {
  const bytes=atob(base64);
  const value=hex ? Array.from(bytes,c=>c.charCodeAt(0).toString(16).padStart(2,'0')).join('') : base64;
  return '<div class="record-title">'+name+' · '+count(bytes.length,'byte')+copy(value,name.toLowerCase())+
    '</div><pre tabindex="0">'+esc(value)+'</pre>';
}
function showRecord(container,record,id) {
  const json=JSON.stringify(record,null,2);
  container.innerHTML=(record.signature ?
    '<label>ML-DSA-65 · Verified <select aria-label="Display encoding"><option>Base64</option><option>Hex</option></select></label>'+
    '<div class="encoded"></div>' : '')+
    '<div class="record-title">Raw JSON <button type="button" class="download">Download JSON</button></div>'+
    '<pre class="raw" tabindex="0"></pre>';
  if (record.signature) {
    const select=container.querySelector('select');
    select.onchange=()=>{
      const hex=select.value==='Hex';
      container.querySelector('.encoded').innerHTML=encodedField('Public key',record.publicKey,hex)+
        encodedField('Signature',record.signature,hex);
    };
    select.onchange();
  }
  container.querySelector('.raw').textContent=json;
  container.querySelector('.download').onclick=()=>{
    const url=URL.createObjectURL(new Blob([json],{type:'application/json'}));
    const a=document.createElement('a');
    a.download='qbit-'+id+'.json';
    a.href=url;
    a.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
}
function inspect(v) {
  const host=$('inspector');
  const tx=v.type==='transaction', item=v.item;
  const path=tx ? item.blockHash+'/'+item.id : v.type==='block' ? item.hash : '';
  // Polling refreshes confirmations. Keep the reader and its scroll position intact.
  if (host.dataset.path===path) return;
  host.dataset.path=path;
  host.replaceChildren();
  if (!path) return;
  host.innerHTML='<details class="panel"><summary>'+(tx?'Transaction inspector':'Raw block JSON')+
    '</summary>'+(tx?paymentFlow(item):'')+'<div class="record"></div></details>';
  const details=host.firstElementChild, container=details.querySelector('.record');
  let loading=false;
  details.ontoggle=async()=>{
    if (!details.open || loading) return;
    loading=true;
    container.textContent='Loading verified record…';
    try {
      const response=await fetch('/api/raw/'+path,{signal:AbortSignal.timeout(8000)});
      if (!response.ok) throw new Error();
      const record=await response.json();
      if (details.isConnected) showRecord(container,record,tx?item.id:item.hash);
    } catch {
      loading=false;
      container.textContent='Record unavailable. Close and reopen to retry.';
    }
  };
}
function accountView(a) {
  const owner = info.labels[a.address];
  return '<div class="pager">'+back+'</div>'+
    details('Address'+(owner?' · '+esc(owner):''),
      field('Address',fullId(a.address,'address'))+
      field('Confirmed balance','<strong id="balance">'+money(a.balance)+'</strong>')+
      field('Received',money(a.received))+field('Sent',money(a.sent))+
      field('Mining rewards',money(a.mined))+field('Transactions',number(a.txCount)))+
    '<div class="pair">'+panel(a.txCount>25?'Last 25 transactions':'Transactions',payments(a.transactions))+
    panel(a.rewardCount>25?'Last 25 block rewards':'Block rewards',blocks(a.rewards))+'</div>';
}
function listView(v) {
  const pageLink = (i, text) => '<a href="#/'+v.type+'/'+i+'">'+text+'</a>';
  const isBlocks = v.type==='blocks';
  return '<div class="pager">'+back+'<div>'+(v.page>1?pageLink(v.page-1,'← Newer'):'')+
    '<span>Page '+number(v.page)+' of '+number(v.pages)+'</span>'+(v.page<v.pages?pageLink(v.page+1,'Older →'):'')+'</div></div>'+
    panel((isBlocks?'Blocks':'Transactions')+' <span class="total">'+number(v.total)+'</span>',isBlocks?blocks(v.rows):payments(v.rows));
}
function body(v) {
  switch(v.type) {
    case 'overview': return '<div class="pair">'+panel('Latest blocks',blocks(v.blocks),'blocks')+
      panel('Latest transactions',payments(v.transactions),'transactions')+'</div>';
    case 'blocks': case 'transactions': return listView(v);
    case 'block': return blockView(v.item,v.transactions);
    case 'transaction': return txView(v.item);
    case 'address': return accountView(v.item);
    default: return '<div class="pager">'+back+'</div><div class="panel empty"><h2>No match found</h2>'+
      '<p>Try a block height, a full 64-character hash or transaction ID, or a valid qdev1 address.</p></div>';
  }
}
function route() {
  const [,kind,value] = location.hash.split('/');
  if (kind==='blocks'||kind==='transactions') return {list:kind, page:value||'1'};
  if (kind==='search') {
    try { return {q:decodeURIComponent(value||'').slice(0,128)}; } catch { return {q:''}; }
  }
  return {};
}
function message(text) {
  clearTimeout(noticeTimer);
  $('toast').hidden = false;
  $('toast').textContent = text;
  noticeTimer = setTimeout(()=>$('toast').hidden=true,3000);
}
function status(ok,warning) {
  online=ok;
  const flag=$('status');
  const text=ok ? warning ? 'Warning' : 'Live' : 'Reconnecting';
  if (flag.textContent!==text) flag.textContent=text;
  flag.classList.toggle('live',ok&&!warning);
  $('warning').hidden=!warning;
  if ($('warning').textContent!==(warning||'')) $('warning').textContent=warning||'';
  $('auto').disabled=$('mine').disabled=!ok||actionBusy||info?.locked;
}
function render(v) {
  const previous=info;
  info=v.info;
  offset=info.now-Date.now();
  const demo=info.mode==='demo', home=v.type==='overview';
  $('overview').hidden=!home;
  document.querySelector('.hero').classList.toggle('compact',!home);
  for (const a of document.querySelectorAll('[data-route]')) {
    const active=(v.type==='block'?'blocks':v.type==='transaction'?'transactions':v.type);
    if(a.dataset.route===active)a.setAttribute('aria-current','page');
    else a.removeAttribute('aria-current');
  }
  $('height').textContent=number(info.height);
  $('txCount').textContent=number(info.txCount);
  $('supply').textContent=money(info.supply).slice(0,-2);
  $('auto').setAttribute('aria-checked',String(info.auto));
  $('auto').title=info.auto ? 'Pause automatic mining' : 'Start automatic mining';
  $('mining').hidden=!demo;
  $('readonly').hidden=demo;
  $('footnote').textContent=demo ? 'Private demo · Automatically generated test payments · Q has no monetary value.'
    : 'Read-only ledger · Balances include confirmed transactions only.';
  if(!demo){
    $('timeLabel').textContent='Next difficulty';
    $('next').textContent=info.bits+' bits';
    $('dial').setAttribute('hidden','');
  }
  status(true,info.warning);
  const key=[location.hash,info.tip,info.mode,Object.keys(info.labels).join(),v.type].join('|');
  if(key!==lastView) {
    const content=$('content');
    const focus=content.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
    content.innerHTML=body(v);
    inspect(v);
    if (home) {
      const tx=v.transactions[0], miner=v.blocks[0]?.miner;
      $('examples').innerHTML='<span>Try</span>'+link(info.tip,'Block #'+number(info.height))+
        (tx?link(tx.id,'Latest transaction'):'')+(miner?link(miner,'Miner address'):'');
    }
    if (focus) Array.from(content.querySelectorAll('a')).find(a=>a.getAttribute('href')===focus)?.focus({preventScroll:true});
    if(previous && previous.height<info.height && home) {
      const items=content.querySelectorAll('.row:first-of-type, .panel-heading + .row');
      for (const el of items) if (el.dataset.open===info.tip || el.dataset.open===v.transactions[0]?.id) el.classList.add('fresh');
    }
    lastView=key;
    const title={block:'Block #'+v.item?.height,transaction:'Transaction',address:'Address',blocks:'Blocks',transactions:'Transactions',missing:'No match'};
    document.title=(title[v.type]?title[v.type]+' · ':'')+'QBIT Explorer';
  }
  $('content').setAttribute('aria-busy','false');
  tick();
}
async function refresh() {
  clearTimeout(timer);
  request?.abort();
  const current=request=new AbortController();
  const hash=location.hash;
  try {
    const params=new URLSearchParams(route()).toString();
    const result=await fetch('/api/view'+(params?'?'+params:''),{
      signal:AbortSignal.any([current.signal,AbortSignal.timeout(8000)]),cache:'no-store'});
    if(!result.ok) throw new Error();
    const data=await result.json();
    if(current===request && hash===location.hash) render(data);
  } catch {
    if(current.signal.aborted) return;
    status(false,'Connection interrupted. Retrying automatically. Displayed data may be out of date.');
    if(!info||!lastView.startsWith(location.hash+'|')){
      $('content').textContent='Waiting for the explorer service…';
      lastView='';
    }
  } finally {
    if(request===current && !document.hidden)timer=setTimeout(refresh,online?1500:3000);
  }
}
async function control(action) {
  if(actionBusy||!online||info?.locked)return;
  actionBusy=true;
  $('mine').disabled=$('auto').disabled=true;
  try {
    const r=await fetch('/api/mining',{method:'POST',headers:{'Content-Type':'application/json','X-Qbit':'1'},
      body:JSON.stringify({action}),signal:AbortSignal.timeout(10000)});
    const data=await r.json();
    if(!r.ok) message(data.error || 'Action failed. Check the latest block.');
    else message(action==='mine'?'Mined block #'+number(data.info.height):data.info.auto?'Automatic mining started':'Automatic mining paused');
  } catch {message('Could not confirm the action. Checking the ledger.');}
  finally { actionBusy=false; refresh(); }
}
$('auto').onclick=()=>control(info.auto?'pause':'resume');
$('mine').onclick=()=>control('mine');
function searchHint(value){
  if(!value) return 'Enter a block height, hash, transaction ID or address.';
  if(/^#?\d{1,16}$/.test(value)) return '';
  if(/^[\da-f]{1,63}$/i.test(value)) return 'Enter all 64 hexadecimal characters of the hash or transaction ID.';
  if(value.startsWith('qdev1') && value.length<77) return 'Enter the full qdev1 address, including all 72 characters after the prefix.';
  return '';
}
function clearSearchHint(){
  $('search-hint').textContent='';
  $('query').removeAttribute('aria-invalid');
}
$('query').oninput=clearSearchHint;
$('search').onsubmit=e=>{
  e.preventDefault();
  const value=$('query').value.trim();
  const hint=searchHint(value);
  if(hint){
    $('search-hint').textContent=hint;
    $('query').setAttribute('aria-invalid','true');
    $('query').focus();
    return;
  }
  clearSearchHint();
  const path=href(value);
  if(path===location.hash) refresh();
  else location.hash=path;
};
document.addEventListener('keydown',e=>{
  if(e.key==='/' && document.activeElement!==$('query') && !e.ctrlKey && !e.metaKey && !e.altKey){
    e.preventDefault(); $('query').focus(); $('query').select();
  }
});
document.addEventListener('click',async e=>{
  const button=e.target.closest('[data-copy]');
  if(button) {
    try {await navigator.clipboard.writeText(button.dataset.copy); message('Copied to clipboard');}
    catch { window.prompt('Copy this value',button.dataset.copy); }
    return;
  }
  if(e.target.closest('a,button')||window.getSelection()?.toString())return;
  const row=e.target.closest('[data-open]');
  if(row)location.hash=href(row.dataset.open);
});
function navigate(){
  if ($('inspector')) inspect({type:'overview'});
  clearSearchHint();
  clearTimeout(noticeTimer);
  $('toast').hidden=true;
  $('query').value=route().q??'';
  $('content').setAttribute('aria-busy','true');
  window.scrollTo(0,0);
  refresh();
}
window.addEventListener('hashchange',navigate);
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)clearTimeout(timer);
  else refresh();
});
window.addEventListener('online',refresh);
setInterval(tick,250);
navigate();
