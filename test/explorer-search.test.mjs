import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../explorer/public/app.js', import.meta.url), 'utf8');

// Exercise the browser handlers without starting polling or a network service.
function explorer() {
  const handlers = {}, requests = [];
  const location = { hash: '' };
  const query = {
    focus() { document.activeElement = this; },
    select() { this.selected = true; },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
  };
  const hint = {}, search = {};
  const elements = { query, search, 'search-hint': hint, auto: {}, mine: {}, toast: {},
    content: { setAttribute() {} } };
  const document = {
    getElementById: id => elements[id],
    addEventListener(name, handler) { handlers[name] = handler; },
  };
  runInNewContext(source, {
    document, location, URLSearchParams, AbortController, AbortSignal,
    window: { addEventListener: document.addEventListener, scrollTo() {} },
    ResizeObserver: class { observe() {} }, clearTimeout, setInterval() {},
    fetch(url) { requests.push(url); return new Promise(() => {}); },
  });
  function submit(value) {
    query.value = value;
    search.onsubmit({ preventDefault() {} });
  }
  return { query, hint, location, handlers, document, requests, submit };
}

test('incomplete searches keep focus and text without changing the route or fetching', () => {
  const { query, hint, location, document, requests, submit } = explorer();
  for (const [value, message] of [
    ['   ', /block height/], [' AbC123 ', /64 hexadecimal/], ['1'.repeat(17), /64 hexadecimal/],
    ['a'.repeat(63), /64 hexadecimal/], ['qdev1', /full qdev1/], ['qdev1'+'a'.repeat(71), /full qdev1/],
  ]) {
    document.activeElement = null;
    submit(value);
    assert.equal(document.activeElement, query);
    assert.equal(query.value, value);
    assert.equal(query['aria-invalid'], 'true');
    assert.match(hint.textContent, message);
    query.oninput();
    assert.equal(hint.textContent, '');
    assert.equal(query['aria-invalid'], undefined);
  }
  assert.equal(location.hash, '');
  assert.deepEqual(requests, ['/api/view']);
});

test('heights, complete IDs and addresses reach the server even on a repeated search', () => {
  const { submit, location, handlers, requests, hint } = explorer();
  for (const value of ['0', '#2', '1'.repeat(16), 'aB'.repeat(32), 'qdev1'+'0'.repeat(72)]) {
    submit(' '+value+' ');
    assert.equal(location.hash, '#/search/'+encodeURIComponent(value));
    handlers.hashchange();
    const url = '/api/view?q='+encodeURIComponent(value);
    assert.equal(requests.at(-1), url);
    const count = requests.length;
    submit(value);
    assert.equal(requests.length, count+1);
    assert.equal(requests.at(-1), url);
    assert.equal(hint.textContent, '');
  }
});

test('history navigation clears hints and slash focuses and selects the restored query', () => {
  const { submit, query, location, hint, handlers, document } = explorer();
  submit('abc');
  location.hash = '#/search/%232';
  handlers.hashchange();
  assert.equal(hint.textContent, '');
  assert.equal(query['aria-invalid'], undefined);
  assert.equal(query.value, '#2');
  document.activeElement = null;
  handlers.keydown({ key: '/', preventDefault() {} });
  assert.equal(document.activeElement, query);
  assert.equal(query.selected, true);
});
