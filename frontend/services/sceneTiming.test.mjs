/** 镜头时长估算回归：node --test services/sceneTiming.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const source = readFileSync(fileURLToPath(new URL('./sceneDialogues.ts', import.meta.url)), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { estimateShotDuration } = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));

test('无台词短描述：约 3 秒', () => {
  assert.equal(estimateShotDuration({ description: '门口' }), 3);
});

test('无台词长描述/动作：自动延长，但不超过默认上限', () => {
  const plain = estimateShotDuration({ description: '雨夜的老旧公寓楼下，雨中有人刷手机'.repeat(2) });
  const action = estimateShotDuration({ description: '雨夜的老旧公寓楼下', hasAction: true });
  assert.ok(plain > 3, '信息量大的空镜应更长');
  assert.ok(action >= 4, '有动作的空镜应加时');
  assert.ok(plain <= 10 && action <= 10);
});

test('台词按字数计时：42 字超过默认上限时封顶 10 秒，模型允许时可达 11 秒', () => {
  const line = '一'.repeat(42);
  assert.equal(estimateShotDuration({ dialogues: [{ line }] }), 10);
  assert.equal(estimateShotDuration({ dialogues: [{ line }] }, { min: 4, max: 15 }), 11);
});

test('多句台词加停顿，旁白也计时', () => {
  const twoLines = estimateShotDuration({ dialogues: [{ line: '一二三四五' }, { line: '六七八九十' }] });
  const voiceover = estimateShotDuration({ voiceover: '一二三四五六七八九十' });
  assert.equal(twoLines, 4, '两句共 10 字，含停顿与缓冲约 4 秒');
  assert.equal(voiceover, 3, '一句 10 字旁白约 3 秒');
});

test('说话人前缀不计入口播字数', () => {
  const a = estimateShotDuration({ dialogues: [{ line: '阿明：一二三四五' }] });
  const b = estimateShotDuration({ dialogues: [{ line: '一二三四五' }] });
  assert.equal(a, b);
});

test('模型能力范围钳制：最短时长抬高、最长时长封顶', () => {
  assert.equal(estimateShotDuration({ description: '短' }, { min: 5, max: 10 }), 5);
  const long = '一'.repeat(200);
  assert.equal(estimateShotDuration({ dialogues: [{ line: long }] }, { min: 4, max: 8 }), 8);
});

test('空内容回退到最短默认时长', () => {
  assert.equal(estimateShotDuration({}), 3);
});