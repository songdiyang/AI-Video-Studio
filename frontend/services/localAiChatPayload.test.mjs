/** DeepSeek DSML 工具调用泄漏回归：node --test services/localAiChatPayload.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const raw = readFileSync(fileURLToPath(new URL('./localAiChatPayload.ts', import.meta.url)), 'utf8')
  .replace(/import\s*\{\s*FORMAT_GUARD\s*,\s*WRITER_PRESETS\s*\}\s*from\s*'\.\/writerStyle';/, `const FORMAT_GUARD = ''; const WRITER_PRESETS = [{ key: 'dazai', name: '太宰治' }];`)
  .replace(/import\s*\{\s*IRREVERSIBLE_ACTIONS\s*\}\s*from\s*'\.\/agentActionCatalog';/, `const IRREVERSIBLE_ACTIONS = new Set(['delete_scene']);`);
const js = ts.transpileModule(raw, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { parseSuggestions, buildSystemPrompt } = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));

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

test('换画风提示词边界：只写工程设置，严禁借此生成/重写剧本', () => {
  const prompt = buildSystemPrompt({ artStyle: 'render-3d', artStylePrompt: '3D写实渲染风' });
  assert.ok(prompt.includes('换个画风'), '必须点名换画风场景');
  assert.ok(prompt.includes('严禁因此调用 generate_script'), '必须禁止换画风时调用 generate_script');
  assert.ok(prompt.includes('收到风格或写手答复后只调用 update_project_settings'), 'ask 回答后必须回到工程设置写回');
  assert.ok(prompt.includes('不重写已有剧本与分镜'), '必须说明换画风不重写剧本与分镜');
  assert.ok(prompt.includes('严禁因此调用 generate_script / create_script / update_script / auto_storyboard'));
});

test('换写手提示词边界：点名作家走 writerKey，不交给 cast_writer 另选、不重写剧本', () => {
  const prompt = buildSystemPrompt({ writerKey: 'kawabata', writerName: '川端康成', writerStylePrompt: '短句留白' });
  assert.ok(prompt.includes('【可用代笔写手（名称→writerKey）】'), '必须注入写手名称到 key 的映射表');
  assert.ok(prompt.includes('太宰治=dazai'), '注入的清单必须来自 WRITER_PRESETS');
  assert.ok(prompt.includes('不重写已有剧本'), '换写手不得顺手重写剧本');
  assert.ok(prompt.includes('不得交给 cast_writer 另选'), '点名作家时禁止交给 cast_writer');
  assert.ok(prompt.includes('update_project_settings{writerKey}'), '点名写手必须走设置写回');
  assert.ok(prompt.includes('回答写手确认 ask 不是写剧本请求'));
});

test('update_project 不再宣称支持 art_style：改画风指向 update_project_settings', () => {
  const prompt = buildSystemPrompt({});
  assert.ok(prompt.includes('update_project：更新项目信息。params:{fields:{name?, description?}}'));
  assert.ok(!prompt.includes('description?, art_style?'), 'prompt 不得再诱导 update_project 传 art_style');
  assert.ok(prompt.includes('改画风/美术风格请用 update_project_settings'));
});