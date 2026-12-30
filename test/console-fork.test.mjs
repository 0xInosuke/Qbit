import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createLab } from '../server.mjs';

const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');

function consoleUI() {
  const elements = {};
  const get = id => elements[id] ??= {};
  const context = {
    document: { getElementById: get, addEventListener() {} },
    AbortController, AbortSignal, setTimeout() {}, clearTimeout() {},
    fetch: () => new Promise(() => {}),
  };
  runInNewContext(source, context);
  function select(nodes, name) {
    const local = nodes.find(s => s.name === name);
    const peers = nodes.filter(s => s !== local && s.online && local.online);
    context.showFork(local, peers);
    return elements;
  }
  return select;
}

test('fork guidance follows two tips through a tie, a lead and convergence', () => {
  const lab = createLab(), select = consoleUI();
  const act = (node, action, miner) => lab.act({ node, action, miner }).nodes;
  assert.equal(select(lab.state().nodes, 'A').fork.hidden, true);
  act('B', 'sync');
  act('C', 'sync');
  act('A', 'mine', 'Bob');
  const lag = act('B', 'sync');
  assert.equal(select(lag, 'C').fork.hidden, true);
  const fork = act('C', 'mine', 'Carol');
  const ui = select(fork, 'C');
  assert.equal(ui.fork.hidden, false);
  assert.match(ui.forkRoot.textContent, /#1$/);
  assert.match(ui.branches.innerHTML, /Nodes A and B · #2/);
  assert.match(ui.branches.innerHTML, /Node C · #2/);
  for (const node of fork) assert.ok(ui.branches.innerHTML.includes(node.tip));
  assert.match(ui.forkNext.textContent, /mine one block/);
  assert.match(select(fork, 'B').branches.innerHTML, /Nodes A and B/);
  assert.equal(select(act('C', 'offline'), 'A').fork.hidden, true);
  act('C', 'online');
  const lead = act('C', 'mine', 'Carol');
  assert.match(select(lead, 'A').forkNext.textContent, /Sync from C/);
  assert.match(select(lead, 'C').forkNext.textContent, /Switch to A and B/);
  act('A', 'sync');
  assert.equal(select(act('B', 'sync'), 'C').fork.hidden, true);
});

test('a lagging ancestor is excluded and work outranks height', () => {
  const nodes = [
    { name:'A', height:0, tip:'g', blocks:[{hash:'g',height:0}], work:'0' },
    { name:'B', height:1, tip:'b', blocks:[{hash:'b',height:1},{hash:'g',height:0}], work:'10' },
    { name:'C', height:2, tip:'c', blocks:[{hash:'c',height:2},{hash:'d',height:1},{hash:'g',height:0}], work:'9' },
  ].map(s => ({ ...s, online:true }));
  const ui = consoleUI()(nodes,'A');
  assert.doesNotMatch(ui.branches.innerHTML, /Node A/);
  assert.match(ui.forkNext.textContent, /Sync from B/);
  assert.match(ui.forkRoot.textContent, /#0$/);
});

test('three competing tips offer only the tied leaders as mining choices', () => {
  const nodes = ['A','B','C'].map(name => ({
    name, online:true, height:1, tip:name, work:name === 'B' ? '8' : '10',
    blocks:[{hash:name,height:1},{hash:'g',height:0}],
  }));
  const ui = consoleUI()(nodes,'B');
  assert.match(ui.forkNext.textContent, /Select node A or node C and mine/);
  assert.equal(ui.branches.innerHTML.match(/<li>/g).length, 3);
});
