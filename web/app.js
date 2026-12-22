'use strict';
const $ = id => document.getElementById(id);
const icon = id => '<svg aria-hidden="true"><use href="#' + id + '"/></svg>';
const escapeText = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const quantity = value => {
  const [whole, fraction] = String(value).split('.');
  const decimals = fraction?.replace(/0+$/, '');
  return Number(whole).toLocaleString('en-US') + (decimals ? '.' + decimals : '');
};
const hash = (value, short = false) => {
  const label = short ? value.slice(0, 9) + '…' + value.slice(-6) : value;
  return '<button class="hash" title="复制 ' + escapeText(value) + '" data-copy="' + escapeText(value) + '">' + escapeText(label) + icon('copy') + '</button>';
};
const transferRow = t => '<div class="tx"><b>' + escapeText(t.from) + ' → ' + escapeText(t.to) + '</b>' +
  hash(t.txid,true) + '<strong>' + quantity(t.amount) + ' Q</strong></div>';
let state, active = 'A', selected = 0, mode = 'send', busy = false, timer;
const node = () => state.nodes.find(n => n.name === active);
const peers = () => node().online ? state.nodes.filter(n => n.name !== active && n.online) : [];
const names = list => list.map(n => n.name).join('、');
const work = n => BigInt(n.work);
// Keep the server's source order when candidate branches have equal work.
const bestPeer = list => list.reduce((top, next) => !top || work(next) > work(top) ? next : top, null);
const formatWork = n => work(n).toLocaleString('en-US');
const actionForForm = () => mode === 'send' && $('queue').checked ? 'queue' : mode;
const available = () => (node().availableBalances ?? node().balances)[$('from').selectedIndex];
function updateAvailable() {
  const hasPending = node().pending.length > 0;
  $('availableBalance').hidden = !hasPending;
  $('availableBalance').textContent = '可用 ' + quantity(available()) + ' Q';
  $('max').disabled = Number(available()) === 0;
}
function notice(message) {
  clearTimeout(timer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  timer = setTimeout(() => { $('toast').hidden = true; }, 3600);
}
function showBlock(index) {
  const blocks = node().blocks;
  selected = Math.min(blocks.length - 1, Math.max(index, 0));
  const b = blocks[selected];
  $('previous').disabled = selected === 0;
  $('next').disabled = selected === blocks.length - 1;
  $('latest').disabled = selected === 0;
  const start = Math.max(0, Math.min(selected - 2, blocks.length - 7));
  $('track').innerHTML = blocks.slice(start, start + 7).map((block, i) =>
    '<button data-index="' + (start + i) + '" aria-pressed="' + (block === b) + '">' +
    icon('cube') + '<span>#' + block.height + '<small>' +
    (block.height === 0 ? '创世区块' : block.txCount + ' 笔交易') + '</small></span></button>'
  ).join('');
  const track = $('track');
  const current = track.querySelector('[aria-pressed=true]');
  track.scrollLeft = current.offsetLeft - (track.clientWidth - current.offsetWidth) / 2;
  const facts = [
    ['矿工', escapeText(b.miner || '—')], ['区块奖励', quantity(b.reward) + ' Q'],
    ['难度位数', '<span id="bits">' + escapeText(b.bits) + '</span> bits'], ['区块大小', quantity(b.bytes) + ' B']
  ];
  $('detail').innerHTML = '<div class="block-id"><b>#' + b.height + '</b> 区块哈希</div>' + hash(b.hash) +
    '<div class="facts">' + facts.map(([k,v]) => '<div>' + k + '<b>' + v + '</b></div>').join('') + '</div>' +
    '<h3>转账记录</h3>' + (b.transfers.length === 0 ? '<p class="empty">此区块没有转账记录</p>' :
    b.transfers.map(transferRow).join(''));
}
function setMode(next) {
  mode = next;
  const send = mode === 'send';
  $('formError').hidden = true;
  $('tabSend').setAttribute('aria-pressed', send);
  $('tabMine').setAttribute('aria-pressed', !send);
  $('fields').hidden = !send;
  $('amount').disabled = !send;
  const action = actionForForm();
  const pending = node().pending.length;
  const hints = {
    send: 'ML-DSA-65 签名 · 手续费 0 Q · 仅自动确认本笔转账',
    queue: 'ML-DSA-65 签名 · 手续费 0 Q · 在「挖矿」中打包确认',
    mine: '下一区块难度 ' + node().nextBits + ' bits。' +
      (pending ? '待确认 ' + pending + ' 笔，将按区块容量打包。' : '交易池为空，仅产生区块奖励。')
  };
  const labels = {send:'签名并转账', queue:'签名并加入交易池', mine:'挖一个区块'};
  $('rewardLabel').hidden = action === 'queue';
  $('hint').textContent = hints[action];
  $('submit').textContent = labels[action] + ' · 节点 ' + active;
}
function showNetwork(n, others) {
  $('nodes').innerHTML = state.nodes.map(s =>
    '<button data-node="' + s.name + '" aria-pressed="' + (s.name === active) + '">' +
      '<b>节点 ' + s.name + '</b><span class="node-height">#' + s.height + '</span>' +
      '<small class="' + (s.online ? 'online' : 'offline') + '">' + (s.online ? '在线' : '离线') +
      ' · ' + s.pending.length + ' 笔待确认</small></button>').join('');
  $('networkStatus').textContent = !n.online ? active + ' 已离线，仍可挖矿和签名' :
    others.length ? active + ' 已连接 ' + names(others) : '其他节点均已离线';
  $('networkStatus').classList.toggle('isolated', !n.online || !others.length);
  $('connectBtn').querySelector('span').textContent = n.online ? '模拟断网' : '恢复连接';
  $('connectBtn').classList.toggle('reconnect', !n.online);
  $('connectBtn').title = '节点 ' + active + (n.online ?
    ' 将暂停同步区块和接收交易，保留账本及交易池。' : ' 将重新联网。需要手动同步区块和交易。');
  const best = bestPeer(others);
  const tiedFork = others.some(s => work(n) === work(s) && s.tip !== n.tip);
  const better = best && work(best) > work(n);
  $('syncBtn').disabled = !better;
  $('syncBtn').querySelector('span').textContent = !best ? '同步区块' :
    better ? '从 ' + best.name + ' 同步' : tiedFork ? '分叉持平' :
    others.every(s => s.tip === n.tip) ? '已同步' : '本地领先';
  $('syncBtn').title = !best ? '至少需要两个在线节点。' :
    others.map(s => '节点 ' + s.name + ' 累计工作量 ' + formatWork(s)).join('，') +
    '。仅采用累计工作量更高的有效链。持平时保留本地链。';
}
function showRelay(n, others) {
  const matched = others.filter(s => s.tip === n.tip);
  const localIds = new Set(n.pending.map(tx => tx.txid));
  const missing = new Set(matched.flatMap(s => s.pending.map(tx => tx.txid)).filter(id => !localIds.has(id)));
  $('peerPool').textContent = !n.online ? '恢复连接后可接收其他节点的交易' :
    !others.length ? '等待其他节点上线' : !matched.length ? '需先让两个节点的末块一致' :
    '与 ' + names(matched) + ' 同链 · ' + (missing.size ? '本地缺少 ' + missing.size + ' 笔' : '暂无新交易');
  $('relayBtn').disabled = !missing.size;
  $('relayBtn').querySelector('span').textContent = matched.length ? '从 ' + names(matched) + ' 接收' : '接收交易';
  $('relayBtn').title = '接收末块一致的在线节点的交易，核对签名后入池。跳过重复或冲突的交易。';
}
function render() {
  const n = node(), others = peers();
  $('export').href = '/api/export/' + active;
  $('work').hidden = false;
  showNetwork(n, others);
  $('height').textContent = quantity(n.height);
  $('chainWork').textContent = formatWork(n);
  $('supply').textContent = quantity(n.supply);
  $('tip').innerHTML = hash(n.tip, true);
  $('pendingCount').textContent = n.pending.length;
  $('pending').innerHTML = n.pending.map(transferRow).join('');
  $('poolHint').hidden = !n.pending.length;
  showRelay(n, others);
  updateAvailable();
  $('balanceLabel').textContent = '节点 ' + active + ' 已确认余额';
  $('balances').innerHTML = state.wallets.map((wallet, i) =>
    '<div class="account"><span class="avatar">' + escapeText(wallet.name.charAt(0)) + '</span><div><b>' +
    escapeText(wallet.name) + '</b>' + hash(wallet.address,true) + '</div><strong>' +
    quantity(n.balances[i]) + ' <small>Q</small></strong></div>').join('');
  setMode(mode);
  showBlock(0);
}
async function request(action, fields = {}) {
  if (busy) return;
  busy = true;
  $('work').inert = true;
  $('status').textContent = '连接中';
  $('status').className = '';
  $('error').hidden = $('formError').hidden = true;
  let connected = false;
  try {
    const response = await fetch(action ? '/api/action' : '/api/state', action ? {
      method:'POST', headers:{'Content-Type':'application/json','X-Qbit':'1'},
      body: JSON.stringify({action, node:active, ...fields})
    } : {cache:'no-store'});
    const data = await response.json();
    connected = true;
    if (!response.ok) throw new Error(data.error || '操作失败，请刷新后重试。');
    if (!state) {
      for (const [id,i] of [['from',0],['to',1],['miner',2]]) {
        for (const w of data.wallets) $(id).add(new Option(w.name, w.name));
        $(id).selectedIndex = i;
      }
    }
    state = data;
    render();
    if (action) {
      const result = {offline:'已模拟断网', online:'连接已恢复', send:'转账已确认', queue:'已加入本地交易池', mine:'区块已生成', verify:'全链验证通过'};
      if (action === 'sync') {
        result.sync = '从 ' + data.receipt.remote + ' 同步完成 · 收到 ' + data.receipt.receivedBlocks + ' 个区块' +
          (data.receipt.added ? ' · ' + data.receipt.added + ' 笔交易重新入池' : '') +
          (data.receipt.removed ? ' · 移除 ' + data.receipt.removed + ' 笔交易' : '');
      }
      if (action === 'relay') {
        result.relay = '从 ' + data.receipt.remote + ' 收到 ' + data.receipt.added + ' 笔交易 · 跳过 ' + data.receipt.skipped + ' 笔重复或冲突交易';
      }
      notice(result[action] + ' · 节点 ' + active + ' · 高度 ' + node().height);
    }
  } catch (err) {
    const destination = $(['send','queue','mine'].includes(action) ? 'formError' : 'error');
    destination.hidden = false;
    destination.textContent = connected ? err.message : '无法连接本地服务，请检查服务状态后点击右上角刷新。';
  } finally {
    $('work').inert = false;
    $('status').textContent = connected ? '本地已连接' : '连接中断';
    $('status').className = connected ? 'online' : '';
    busy = false;
  }
}
$('nodes').onclick = e => {
  const button = e.target.closest('[data-node]');
  if (button) {
    active = button.dataset.node;
    $('toast').hidden = true;
    $('error').hidden = true;
    render();
  }
};
$('track').onclick = e => {
  const button = e.target.closest('[data-index]');
  if (button) showBlock(Number(button.dataset.index));
};
$('next').onclick = () => showBlock(selected + 1);
$('previous').onclick = () => showBlock(selected - 1);
$('latest').onclick = () => showBlock(0);
$('tabSend').onclick = () => setMode('send');
$('tabMine').onclick = () => setMode('mine');
$('queue').onchange = () => setMode('send');
$('from').onchange = updateAvailable;
$('max').onclick = () => { $('amount').value = available(); };
$('refreshBtn').onclick = () => request();
$('verifyBtn').onclick = () => request('verify');
$('connectBtn').onclick = () => request(node().online ? 'offline' : 'online');
$('relayBtn').onclick = () => request('relay');
$('syncBtn').onclick = () => {
  const n = node(), other = bestPeer(peers());
  if (!other || work(other) <= work(n)) return;
  if (!other.blocks.some(b => b.hash === n.tip)) {
    const warning = '节点 ' + other.name + ' 的累计工作量更高（' + formatWork(other) + ' 对 ' + formatWork(n) +
      '）。同步将替换当前分叉，高度从 ' + n.height + ' 变为 ' + other.height +
      '。原分叉上的转账和奖励可能失效，交易池将重新核对。确认继续？';
    if (!confirm(warning)) return;
  }
  request('sync');
};
$('transfer').onsubmit = e => {
  e.preventDefault();
  const fields = { miner:$('miner').value };
  if (mode === 'send') {
    Object.assign(fields, {from:$('from').value, to:$('to').value, amount:$('amount').value.trim()});
    if (fields.from === fields.to || Number(fields.amount) <= 0) {
      $('formError').hidden = false;
      $('formError').textContent = fields.from === fields.to ? '请选择不同的收付款方。' : '转账金额必须大于 0。';
      return;
    }
  }
  request(actionForForm(),fields);
};
document.addEventListener('click', async e => {
  const button = e.target.closest('[data-copy]');
  if (!button) return;
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    notice('已复制到剪贴板');
  } catch {
    window.prompt('请手动复制', button.dataset.copy);
  }
});
request();
