/** 工程保存协调器回归：node --test services/projectSave.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(fileURLToPath(new URL('./projectSave.ts', import.meta.url)), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function createHarness() {
  const calls = [];
  let flushResult = { ok: true, written: 0, errors: [] };
  const exports = {};
  const module = { exports };
  const require = (name) => {
    if (name === './localStore') {
      return {
        flushAll: async () => { calls.push(['flushAll']); return flushResult; },
        flushProject: async (path) => { calls.push(['flushProject', path]); return flushResult; },
      };
    }
    throw new Error(`Unexpected import: ${name}`);
  };
  vm.runInNewContext(js, {
    module, exports, require, console: { log() {}, warn() {}, error() {} }, Promise, Map, Set, Object, JSON, Date, Error,
  });
  return {
    api: exports,
    calls,
    setFlushResult(result) { flushResult = result; },
  };
}

test('保存顺序：先排空各编辑器草稿（含提示词），再严格落盘工程文档', async () => {
  const h = createHarness();
  h.api.registerProjectSaveTask('character-editor', '角色编辑器', async () => { h.calls.push(['flush', 'character-editor']); return true; });
  h.api.registerProjectSaveTask('prompt-editor', '提示词编辑器', async () => { h.calls.push(['flush', 'prompt-editor']); return true; });
  const result = await h.api.saveActiveProject('D:/proj/a', { reason: 'shortcut' });
  assert.equal(result.ok, true);
  assert.ok(result.savedAt > 0);
  assert.deepEqual(h.calls, [
    ['flush', 'character-editor'],
    ['flush', 'prompt-editor'],
    ['flushProject', 'D:/proj/a'],
  ]);
  assert.equal(h.api.getProjectSaveState().status, 'saved');
  assert.equal(h.api.getProjectSaveState().lastSavedAt, result.savedAt);
});

test('任一步骤失败如实返回错误并保留错误态；其它步骤与落盘仍继续尝试', async () => {
  const h = createHarness();
  h.setFlushResult({ ok: false, written: 1, errors: ['storyboards.json: disk busy'] });
  h.api.registerProjectSaveTask('a', '角色编辑器', async () => false);
  h.api.registerProjectSaveTask('b', '提示词编辑器', async () => { throw new Error('offline'); });
  h.api.registerProjectSaveTask('c', '剧本编辑器', async () => true);
  let order = 0; h.api.registerProjectSaveTask('d', '顺序探针', async () => { order = h.calls.length; return true; });
  const result = await h.api.saveActiveProject(null, { reason: 'close' });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 3);
  assert.equal(result.errors.some(e => e.includes('角色编辑器')), true);
  assert.equal(result.errors.some(e => e.includes('提示词编辑器') && e.includes('offline')), true);
  assert.equal(result.errors.some(e => e.includes('storyboards.json')), true);
  assert.equal(h.calls.at(-1)[0], 'flushAll');
  assert.equal(order, 0);
  assert.equal(h.api.getProjectSaveState().status, 'error');
  assert.match(h.api.getProjectSaveState().error, /角色编辑器|offline|storyboards/);
});

test('并发保存复用同一任务；状态订阅收到 saving → saved；注销任务生效', async () => {
  const h = createHarness();
  const states = [];
  h.api.subscribeProjectSaveState((s) => states.push(s.status));
  let resolveTask;
  const gate = new Promise((resolve) => { resolveTask = resolve; });
  let count = 0;
  const unregister = h.api.registerProjectSaveTask('slow', '慢编辑器', async () => { count += 1; await gate; return true; });
  const p1 = h.api.saveActiveProject('P');
  const p2 = h.api.saveActiveProject('P');
  assert.equal(p1, p2);
  assert.equal(h.api.getProjectSaveState().status, 'saving');
  resolveTask();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(count, 1);
  assert.deepEqual(states, ['saving', 'saved']);
  unregister();
  assert.equal(h.api.listProjectSaveTasks().length, 0);
});
