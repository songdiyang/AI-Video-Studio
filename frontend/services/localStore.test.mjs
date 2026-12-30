/** localStore 写入缓存/落盘队列回归：node --test services/localStore.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(fileURLToPath(new URL('./localStore.ts', import.meta.url)), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function createHarness() {
  const writes = [];
  const reads = [];
  const timers = new Map();
  let timerId = 0;
  let failNext = 0;
  let isTauri = true;
  let saveImpl = null;
  const localStorageData = new Map();
  const exports = {};
  const module = { exports };
  const require = (name) => {
    if (name === './localApi') {
      return {
        loadProjectData: async (projectPath, fileName) => { reads.push([projectPath, fileName]); return null; },
        saveProjectData: async (projectPath, fileName, content) => {
          writes.push({ projectPath, fileName, data: JSON.parse(content) });
          if (saveImpl) return saveImpl(projectPath, fileName, content);
          if (failNext > 0) { failNext -= 1; throw new Error('disk busy'); }
        },
        isTauri: () => isTauri,
      };
    }
    if (name === './projects') {
      return { fetchLocalProjects: async () => [], isLocalProjectId: () => true };
    }
    throw new Error(`Unexpected import: ${name}`);
  };
  vm.runInNewContext(js, {
    module, exports, require, console: { log() {}, warn() {}, error() {} }, Promise, Map, Set, Object, JSON, Number, String, Error,
    setTimeout: (fn) => { const id = ++timerId; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    localStorage: {
      getItem: (k) => (localStorageData.has(k) ? localStorageData.get(k) : null),
      setItem: (k, v) => { localStorageData.set(k, String(v)); },
    },
  });
  return {
    api: exports,
    writes, reads, timers, localStorageData,
    setSaveImpl(fn) { saveImpl = fn; },
    failNext(n = 1) { failNext = n; },
    setTauri(v) { isTauri = v; },
    runTimer() { const first = [...timers.entries()][0]; if (first) { timers.delete(first[0]); first[1](); } },
  };
}
const doc = (items, nextId) => ({ nextId, items });

test('写缓存即时可读；防抖窗口内同文档多次写合并为一次落盘（仅写最新值）', async () => {
  const h = createHarness();
  const path = 'D:/proj/a';
  h.api.writeDoc(path, 'characters', doc([{ id: 1, name: '一稿' }], 2));
  h.api.writeDoc(path, 'characters', doc([{ id: 1, name: '二稿' }], 2));
  h.api.writeDoc(path, 'characters', doc([{ id: 1, name: '终稿' }], 2));
  assert.equal(h.api.getPendingWriteCount(path), 1);
  assert.equal(h.api.hasPendingWrites(path), true);
  // 只取消并替换了防抖定时器，没有提前落盘
  assert.equal(h.writes.length, 0);
  const read = await h.api.readDoc(path, 'characters', {});
  assert.equal(read.items[0].name, '终稿');
  assert.equal(h.reads.length, 0, '命中缓存时不得重复读盘');
  const result = await h.api.flushAll();
  assert.equal(result.ok, true);
  assert.equal(result.written, 1);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].data.items[0].name, '终稿');
  assert.equal(h.api.hasPendingWrites(path), false);
  assert.equal(h.timers.size, 0, '显式 flush 后不应残留防抖定时器');
});

test('防抖到期自动落盘；多条文档各自合并', async () => {
  const h = createHarness();
  h.api.writeDoc('P', 'characters', doc([{ id: 1 }], 2));
  h.api.writeDoc('P', 'characters', doc([{ id: 1, name: '新' }], 2));
  h.api.writeDoc('P', 'storyboards', { nextId: 2, scenes: [{ id: 1, description: '旧' }] });
  assert.equal(h.timers.size, 2);
  h.runTimer();
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(h.writes.length, 1);
  h.runTimer();
  await new Promise(r => setImmediate(r));
  assert.equal(h.writes.length, 2);
  assert.equal(h.api.getPendingWriteCount(), 0);
});

test('在途落盘期间的新写串行排队，旧快照不会覆盖新快照', async () => {
  const h = createHarness();
  const gates = [];
  h.setSaveImpl((_p, _f, content) => new Promise((resolve) => gates.push({ content: JSON.parse(content), resolve })));
  h.api.writeDoc('P', 'characters', doc([{ id: 1, name: 'v1' }], 2));
  const firstFlush = h.api.flushAll();
  await new Promise(r => setImmediate(r));
  assert.equal(gates.length, 1);
  // 第一次落盘尚未完成时继续写入并触发保存
  h.api.writeDoc('P', 'characters', doc([{ id: 1, name: 'v2' }], 2));
  const secondFlush = h.api.flushAll();
  await new Promise(r => setImmediate(r));
  assert.equal(gates.length, 1, '同一文档必须等待上一轮落盘完成');
  gates[0].resolve();
  await new Promise(r => setImmediate(r));
  assert.equal(gates.length, 2);
  assert.equal(gates[1].content.items[0].name, 'v2');
  gates[1].resolve();
  const [r1, r2] = await Promise.all([firstFlush, secondFlush]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.deepEqual(h.writes.map(w => w.data.items[0].name), ['v1', 'v2']);
  assert.equal(h.api.hasPendingWrites('P'), false);
});

test('落盘失败保留最新快照与失败详情，重试后成功', async () => {
  const h = createHarness();
  h.api.writeDoc('P', 'props', doc([{ id: 1, name: '失败稿' }], 2));
  h.failNext(1);
  const failed = await h.api.flushAll();
  assert.equal(failed.ok, false);
  assert.equal(failed.errors.length, 1);
  assert.match(failed.errors[0], /props\.json/);
  assert.equal(h.api.getPendingWriteCount('P'), 1, '失败后不得丢弃待写快照');
  const retried = await h.api.flushAll();
  assert.equal(retried.ok, true);
  assert.equal(retried.written, 1);
  assert.equal(h.api.hasPendingWrites('P'), false);
  assert.equal(h.writes.at(-1).data.items[0].name, '失败稿');
});

test('按工程 flushProject 只落盘目标工程，不误写其它工程', async () => {
  const h = createHarness();
  h.api.writeDoc('A', 'characters', doc([], 1));
  h.api.writeDoc('B', 'characters', doc([], 1));
  const resA = await h.api.flushProject('A');
  assert.equal(resA.ok, true);
  assert.deepEqual(h.writes.map(w => w.projectPath), ['A']);
  assert.equal(h.api.getPendingWriteCount('A'), 0);
  assert.equal(h.api.getPendingWriteCount('B'), 1);
  const resAll = await h.api.flushAll();
  assert.equal(resAll.ok, true);
  assert.deepEqual(h.writes.map(w => w.projectPath), ['A', 'B']);
});

test('待写订阅在写入/落盘时通知；浏览器同步兜底落盘清空队列', async () => {
  const h = createHarness();
  let notifications = 0;
  const off = h.api.subscribePendingChanges(() => { notifications += 1; });
  h.setTauri(false);
  h.api.writeDoc('P', 'characters', doc([{ id: 1, name: '浏览器稿' }], 2));
  assert.equal(notifications >= 1, true);
  assert.equal(h.api.flushBrowserPendingSync(), 1);
  const raw = h.localStorageData.get('local_project_data:P:characters.json');
  assert.ok(raw);
  assert.equal(JSON.parse(raw).items[0].name, '浏览器稿');
  assert.equal(h.api.hasPendingWrites('P'), false);
  const before = notifications;
  off();
  h.api.writeDoc('P', 'characters', doc([], 1));
  assert.equal(notifications, before, '取消订阅后不再通知');
});
