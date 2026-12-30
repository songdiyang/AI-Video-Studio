/** 剧本局部编辑回归：node --test services/scriptPartialEdit.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const source = readFileSync(fileURLToPath(new URL('./scriptPartialEdit.ts', import.meta.url)), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { applyScriptEdits, formatScriptWithLineNumbers } = await import(
  'data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64')
);

const SAMPLE = [
  '第1集《雨夜》',
  '',
  '场景1 内 便利店 夜',
  '阿明推门。风铃响。',
  '阿明：有人吗？',
  '',
  '场景2 外 巷口 夜',
  '雨很大。',
].join('\n');

test('原文片段定位：只替换命中的一句，其余正文不变', () => {
  const res = applyScriptEdits(SAMPLE, [{ find: '阿明：有人吗？', replace: '阿明：有人吗？我进来了。' }]);
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.ok(res.content.includes('阿明：有人吗？我进来了。'));
  assert.ok(res.content.includes('阿明推门。风铃响。'));
  assert.ok(res.content.includes('场景2 外 巷口 夜'));
  assert.equal(res.changes.length, 1);
  assert.match(res.changes[0], /第 5 行/);
});

test('原文片段定位：重复片段未指定 occurrence 时报错，指定后按序号替换', () => {
  const dup = 'A\nX\nB\nX\nC';
  const ambiguous = applyScriptEdits(dup, [{ find: 'X', replace: 'Y' }]);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /出现 2 次/);
  const second = applyScriptEdits(dup, [{ find: 'X', replace: 'Y', occurrence: 2 }]);
  assert.equal(second.ok, true);
  assert.equal(second.content, 'A\nX\nB\nY\nC');
});

test('原文片段定位：找不到片段直接报错，不做任何修改', () => {
  const res = applyScriptEdits(SAMPLE, [{ find: '不存在的句子', replace: '新句子' }]);
  assert.equal(res.ok, false);
  assert.match(res.error, /未在正文中找到待替换片段/);
});

test('行号定位：替换单行/多行区间与删除行区间', () => {
  const single = applyScriptEdits(SAMPLE, [{ startLine: 4, text: '阿明推门。门没锁。' }]);
  assert.equal(single.ok, true);
  assert.equal(single.content.split('\n')[3], '阿明推门。门没锁。');
  assert.equal(single.content.split('\n').length, SAMPLE.split('\n').length);

  const multi = applyScriptEdits(SAMPLE, [{ startLine: 3, endLine: 5, text: '场景1 内 便利店 夜\n阿明进门，四处张望。' }]);
  assert.equal(multi.ok, true);
  assert.equal(multi.content.split('\n').length, SAMPLE.split('\n').length - 1);
  assert.ok(multi.content.includes('阿明进门，四处张望。'));

  const del = applyScriptEdits(SAMPLE, [{ startLine: 8, text: '' }]);
  assert.equal(del.ok, true);
  assert.ok(!del.content.includes('雨很大。'));
});

test('行号定位：越界或区间颠倒返回可读错误', () => {
  const outOfRange = applyScriptEdits(SAMPLE, [{ startLine: 99, text: 'x' }]);
  assert.equal(outOfRange.ok, false);
  assert.match(outOfRange.error, /行号范围为 1-8/);
  const reversed = applyScriptEdits(SAMPLE, [{ startLine: 5, endLine: 3, text: 'x' }]);
  assert.equal(reversed.ok, false);
  assert.match(reversed.error, /行号区间无效/);
});

test('edits 按顺序依次应用，任一失败整体不写入', () => {
  const ok = applyScriptEdits(SAMPLE, [
    { startLine: 5, text: '阿明：有人吗？' },
    { find: '阿明：有人吗？', replace: '阿明：有人在吗？' },
  ]);
  assert.equal(ok.ok, true);
  assert.ok(ok.content.includes('阿明：有人在吗？'));
  assert.equal(ok.changes.length, 2);

  const atomic = applyScriptEdits(SAMPLE, [
    { find: '阿明推门。风铃响。', replace: '改了' },
    { find: '不存在', replace: 'x' },
  ]);
  assert.equal(atomic.ok, false);
  assert.match(atomic.error, /第 2 处修改失败/);
});

test('content 与 edits 冲突、空结果、无变化与字符串 JSON 的边界', () => {
  const jsonString = applyScriptEdits(SAMPLE, JSON.stringify([{ find: '雨很大。', replace: '雨小了。' }]));
  assert.equal(jsonString.ok, true);
  assert.ok(jsonString.content.includes('雨小了。'));

  const empty = applyScriptEdits(SAMPLE, [{ startLine: 1, endLine: 8, text: '' }]);
  assert.equal(empty.ok, false);
  assert.match(empty.error, /修改后正文为空/);

  const noChange = applyScriptEdits(SAMPLE, [{ find: '雨很大。', replace: '雨很大。' }]);
  assert.equal(noChange.ok, true);
  assert.equal(noChange.changed, false);

  const bad = applyScriptEdits(SAMPLE, [{ replace: 'x' }]);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /缺少定位信息/);
});

test('带行号正文输出不影响原文定位', () => {
  const { text, lineCount } = formatScriptWithLineNumbers(SAMPLE);
  assert.equal(lineCount, 8);
  assert.ok(text.startsWith('1│第1集《雨夜》'));
  assert.ok(text.includes('5│阿明：有人吗？'));
});
