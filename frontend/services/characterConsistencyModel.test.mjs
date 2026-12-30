/** 角色一致性判定纯函数回归：node --test services/characterConsistencyModel.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const source = readFileSync(fileURLToPath(new URL('./characterConsistencyModel.ts', import.meta.url)), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));

test('提示词包含参考图映射与严格判定要求', () => {
  const prompt = mod.buildConsistencyPrompt([{ name: '小满', imageIndex: 2 }]);
  assert.match(prompt, /图片1 是【待审核画面】/);
  assert.match(prompt, /角色「小满」的定妆参考图 = 图片2/);
  assert.match(prompt, /必须一致：发型与发色/);
  assert.match(prompt, /只输出一个 JSON 对象/);
});

test('parseConsistencyVerdict：解析代码围栏与前后说明文字', () => {
  const text = '审核结果如下：\n```json\n{"similar": true, "score": 92, "characters":[{"name":"小满","present":true,"similar":true,"score":92,"issues":[]}], "summary":"同一人物"}\n```';
  const v = mod.parseConsistencyVerdict(text, ['小满']);
  assert.equal(v?.similar, true);
  assert.equal(v?.score, 92);
  assert.equal(v?.characters.length, 1);
  assert.equal(v?.characters[0].similar, true);
  assert.equal(mod.verdictNeedsRegen({ checked: true, similar: v.similar, score: v.score, summary: v.summary, characters: v.characters, issues: [] }), false);
});

test('parseConsistencyVerdict：换装/发色不符判为不相似并汇总问题', () => {
  const v = mod.parseConsistencyVerdict(JSON.stringify({
    similar: false,
    score: 35,
    characters: [{ name: '小满', present: true, similar: false, score: 35, issues: ['红色连衣裙变成黄色裙子', '白天光照与夜晚不符'] }],
    summary: '服装颜色不一致',
  }), ['小满']);
  assert.equal(v?.similar, false);
  assert.equal(v?.characters[0].similar, false);
  const issues = mod.collectMismatchIssues(v);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /角色「小满」与参考图不一致：红色连衣裙变成黄色裙子、白天光照与夜晚不符/);
  assert.equal(mod.verdictNeedsRegen({ checked: true, similar: false, score: 35, summary: 'x', characters: v.characters, issues }), true);
});

test('parseConsistencyVerdict：模型漏报预期角色按未通过处理，顶层 similar=false 优先', () => {
  const missing = mod.parseConsistencyVerdict('{"similar": true, "characters": [], "summary": "ok"}', ['小满']);
  assert.equal(missing?.similar, false);
  assert.equal(missing?.characters[0].name, '小满');

  const topFalse = mod.parseConsistencyVerdict('{"similar": false, "score": 20, "characters": [{"name":"小满","present":true,"similar":true,"score":90}], "summary":"画面里有其他异常"}', ['小满']);
  assert.equal(topFalse?.similar, false);
});

test('parseConsistencyVerdict：无法解析返回 null，未校验不触发重出图', () => {
  assert.equal(mod.parseConsistencyVerdict('模型拒绝回答，没有 JSON'), null);
  assert.equal(mod.verdictNeedsRegen(null), false);
  assert.equal(mod.verdictNeedsRegen({ checked: false, similar: null, score: null, summary: '', characters: [], issues: [], reason: '未配置视觉模型' }), false);
});

test('buildCorrectionClause：带问题、外貌设定与硬约束', () => {
  const clause = mod.buildCorrectionClause({
    issues: ['角色「小满」与参考图不一致：红裙变黄裙'],
    descriptions: [{ name: '小满', appearance: '黑色齐刘海短发，红色连衣裙，白色短袜' }],
  });
  assert.match(clause, /角色一致性修正/);
  assert.match(clause, /红裙变黄裙/);
  assert.match(clause, /角色「小满」形象设定：黑色齐刘海短发，红色连衣裙，白色短袜/);
  assert.match(clause, /不得更换服装颜色或款式/);
});
