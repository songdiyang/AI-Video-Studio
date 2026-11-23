/** DeepSeek DSML 工具调用泄漏回归：node --test services/localAiChatPayload.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const raw = readFileSync(fileURLToPath(new URL('./localAiChatPayload.ts', import.meta.url)), 'utf8')
  .replace(/import\s*\{\s*FORMAT_GUARD\s*\}\s*from\s*'\.\/writerStyle';/, `const FORMAT_GUARD = '';`)
  .replace(/import\s*\{\s*IRREVERSIBLE_ACTIONS\s*\}\s*from\s*'\.\/agentActionCatalog';/, `const IRREVERSIBLE_ACTIONS = new Set(['delete_scene']);`);
const js = ts.transpileModule(raw, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { parseSuggestions } = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));

const dsmlInvoke = (name, params = []) => [
  '<| | DSML | | calls>',
  `<| | DSML | | invoke name="${name}">`,
  ...params.map(([key, value, isString = 'true']) =>
    `<| | DSML | | parameter name="${key}" string="${isString}">${value}</ | | DSML | | parameter>`),
  '</ | | DSML | | invoke>',
  '</ | | DSML | | calls>',
].join('\n');

test('纯 DSML 调用会被剥离并还原成动作建议', () => {
  const reply = `正在查询任务状态。\n${dsmlInvoke('get_task_status', [['jobId', 'ag_mwt2wx03_kgjkjbe']])}`;
  const { cleanReply, suggestions } = parseSuggestions(reply);
  assert.ok(!/DSML/i.test(cleanReply), '正文不得残留 DSML');
  assert.equal(cleanReply, '正在查询任务状态。');
  assert.deepEqual(suggestions, [{
    action: 'get_task_status',
    label: 'get_task_status',
    params: { jobId: 'ag_mwt2wx03_kgjkjbe' },
  }]);
});

test('DSML 参数会按类型还原（数字/布尔/JSON）', () => {
  const reply = dsmlInvoke('generate_frame', [
    ['sceneId', '3', 'false'],
    ['force', 'true', 'false'],
    ['views', '["front","side"]'],
  ]);
  const { cleanReply, suggestions } = parseSuggestions(reply);
  assert.equal(cleanReply, '');
  assert.deepEqual(suggestions[0].params, {
    sceneId: 3,
    force: true,
    views: ['front', 'side'],
  });
});

test('标准 SUGGESTIONS 与 DSML 混用时合并去重且都不泄漏', () => {
  const reply = [
    '正文',
    '[SUGGESTIONS]{"suggestions":[{"action":"get_task_status","label":"查任务","params":{}}]}[/SUGGESTIONS]',
    dsmlInvoke('get_task_status', [['jobId', 'job-1']]),
    dsmlInvoke('read_storyboards', [['max', '20', 'false']]),
  ].join('\n');
  const { cleanReply, suggestions } = parseSuggestions(reply);
  assert.ok(!/DSML|SUGGESTIONS/i.test(cleanReply), '正文不得残留协议标记');
  assert.equal(cleanReply, '正文');
  assert.equal(suggestions.length, 3);
  assert.deepEqual(suggestions[0].params, {});
  assert.deepEqual(suggestions[1].params, { jobId: 'job-1' });
  assert.deepEqual(suggestions[2].params, { max: 20 });
});

test('普通正文不含协议标记时保持原样', () => {
  const reply = '好的，我已完成检查。';
  const { cleanReply, suggestions } = parseSuggestions(reply);
  assert.equal(cleanReply, reply);
  assert.deepEqual(suggestions, []);
});