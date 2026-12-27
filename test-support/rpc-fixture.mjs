// A disposable loopback endpoint for the native and wallet read-only clients.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function rpcFixture(t, resultFor = ({ method }) => ({ method })) {
  const root = mkdtempSync(join(tmpdir(), 'qbit-rpc-'));
  const datadir = join(root, 'node');
  const chain = join(datadir, 'regtest');
  const file = join(chain, '.cookie');
  const state = { requests: [], badAuth: false };

  function rotateCookie(ending = '') {
    state.cookie = '__cookie__:' + randomBytes(32).toString('hex');
    writeFileSync(file + '.new', state.cookie + ending, { mode: 0o600 });
    renameSync(file + '.new', file);
  }

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks));
    // Never store the authorization header in the request log.
    const expected = 'Basic ' + Buffer.from(state.cookie).toString('base64');
    if (req.headers.authorization !== expected) state.badAuth = true;
    state.requests.push({ method: req.method, path: req.url, host: req.headers.host, body });
    if (state.respond) return state.respond(res, body.id, body);
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: resultFor(body) }));
  });

  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { force: true, recursive: true });
    assert.equal(state.badAuth, false);
  });

  mkdirSync(chain, { recursive: true, mode: 0o700 });
  rotateCookie();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { state, datadir, chain, file, port: server.address().port, rotateCookie };
}

export async function checkCookieRefusals({ state, datadir, chain, file }, refused) {
  for (const value of ['', state.cookie + ' ', state.cookie.toUpperCase(), 'x'.repeat(4096)]) {
    writeFileSync(file, value);
    await refused();
  }
  writeFileSync(file, state.cookie);

  for (const entry of [file, chain, datadir]) {
    for (const mode of entry === file ? [0o640] : [0o770, 0o777]) {
      chmodSync(entry, mode);
      await refused();
      chmodSync(entry, entry === file ? 0o600 : 0o700);
    }
  }
  linkSync(file, file + '.copy');
  await refused();
  rmSync(file + '.copy');
  for (const entry of [file, chain, datadir]) {
    renameSync(entry, entry + '.real');
    symlinkSync(entry + '.real', entry);
    await refused();
    rmSync(entry);
    renameSync(entry + '.real', entry);
  }
  rmSync(file);
  await refused();
  assert.deepEqual(state.requests, []);
}

export async function checkInvalidReplies(state, issue, { label, limit, code, redirect }) {
  const cases = [
    res => res.writeHead(302, { Location: redirect }).end(),
    res => res.writeHead(401).end(state.cookie),
    res => res.end(state.cookie),
    (res, id) => res.end(JSON.stringify({ jsonrpc: '2.0', id: id + 1, result: true })),
    (res, id) => res.end(JSON.stringify({ jsonrpc: '1.0', id, result: true })),
    (res, id) => res.end(JSON.stringify({ jsonrpc: '2.0', id, result: true, error: { code } })),
    (res, id) => res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: state.cookie } })),
    (res, id) => res.end(JSON.stringify({ jsonrpc: '2.0', id })),
    (res, id) => res.writeHead(200, { 'Content-Encoding': 'gzip' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: true })),
    (res, id) => res.end(Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","id":' + id + ',"result":"'), Buffer.from([0xff]), Buffer.from('"}'),
    ])),
    res => res.writeHead(200, { 'Content-Length': limit + 1 }).end(),
    (res, id) => {
      res.write('{"jsonrpc":"2.0","id":' + id + ',"result":"');
      res.write(Buffer.alloc(limit, 65));
      res.end('"}');
    },
  ];

  const safeMessages = [label + ' unavailable', label + ' validation failed'];
  for (const respond of cases) {
    state.respond = respond;
    await assert.rejects(issue(), err => safeMessages.includes(err.message) && !err.cause);
  }
  state.respond = (res, id) => res.end(JSON.stringify({
    jsonrpc: '2.0', id, error: { code, message: state.cookie },
  }));
  await assert.rejects(issue(), { message: label + ' rejected the read', code });
  assert.equal(state.requests.length, cases.length + 1);
}
