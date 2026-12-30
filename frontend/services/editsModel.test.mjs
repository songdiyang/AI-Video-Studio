/** 剪辑拼接时间线纯函数回归：node --test services/editsModel.test.mjs
 *
 * 覆盖裁剪区间归一化、有效时长/总时长、本地路径还原、导出名清洗与导出规格回退。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const source = readFileSync(fileURLToPath(new URL('./editsModel.ts', import.meta.url)), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));

test('clampTrim：负起点归零，终点必须大于起点', () => {
  assert.deepEqual(mod.clampTrim(-3, 5), { inSec: 0, outSec: 5 });
  assert.deepEqual(mod.clampTrim(4, 4), { inSec: 4, outSec: null });
  assert.deepEqual(mod.clampTrim(2, 1), { inSec: 2, outSec: null });
  assert.deepEqual(mod.clampTrim(undefined, undefined), { inSec: 0, outSec: null });
  assert.deepEqual(mod.clampTrim('1.5', '6'), { inSec: 1.5, outSec: 6 });
});

test('effectiveClipDuration：优先裁剪区间，其次扣除起点，未知返回 null', () => {
  assert.equal(mod.effectiveClipDuration({ inSec: 2, outSec: 6, durationSec: 10 }), 4);
  assert.equal(mod.effectiveClipDuration({ inSec: 2, outSec: null, durationSec: 10 }), 8);
  assert.equal(mod.effectiveClipDuration({ inSec: 0, outSec: null, durationSec: null }), null);
  assert.equal(mod.effectiveClipDuration({ inSec: 0, outSec: 5, durationSec: null }), 5);
});

test('computeTimelineDuration：累计各段有效时长，未知片段跳过', () => {
  const total = mod.computeTimelineDuration([
    { inSec: 0, outSec: null, durationSec: 10 },
    { inSec: 2, outSec: 8, durationSec: 10 },
    { inSec: 0, outSec: null, durationSec: null },
  ]);
  assert.equal(total, 16);
  assert.equal(mod.formatClock(30.12), '0:30');
  assert.equal(mod.formatClock(75), '1:15');
});

test('resolveLocalMediaPath：asset/file/绝对路径还原，远端 URL 返回 null', () => {
  const win = 'http://asset.localhost/C%3A%5CUsers%5Ca%5Cproj%5Cmedia%5Cv1.mp4';
  assert.equal(mod.resolveLocalMediaPath(win), 'C:\\Users\\a\\proj\\media\\v1.mp4');
  assert.equal(mod.resolveLocalMediaPath('file:///C:/Users/a/v.mp4'), 'C:/Users/a/v.mp4');
  assert.equal(mod.resolveLocalMediaPath('D:\\work\\clip.mp4'), 'D:\\work\\clip.mp4');
  assert.equal(mod.resolveLocalMediaPath('https://cdn.example.com/a.mp4'), null);
  assert.equal(mod.isRemoteHttpUrl('https://cdn.example.com/a.mp4'), true);
  assert.equal(mod.isRemoteHttpUrl(win), false);
});

test('输出文件名与导出规格：非法值回退，强制 .mp4', () => {
  assert.equal(mod.sanitizeOutputFileName('我的/剪辑:测试'), '我的_剪辑_测试.mp4');
  assert.equal(mod.sanitizeOutputFileName('../evil'), '_evil.mp4');
  assert.match(mod.buildDefaultOutputFileName('追星', new Date(2026, 11, 27, 9, 5, 7)), /^追星_20261227-090507\.mp4$/);
  assert.equal(mod.sanitizeOutputFileName(''), 'edit.mp4');

  const spec = mod.resolveExportSpec({ resolution: '720p', quality: 'high', fps: 24 });
  assert.deepEqual(spec, { resolution: '720p', width: 1280, height: 720, fps: 24, crf: 18, preset: 'fast' });
  const fallback = mod.resolveExportSpec({ resolution: '999p', quality: 'ultra', fps: 999 });
  assert.equal(fallback.resolution, '1080p');
  assert.equal(fallback.width, 1920);
  assert.equal(fallback.fps, 30);
  assert.equal(fallback.crf, 23);
});

test('分镜片段名与可播放 URL 校验', () => {
  assert.equal(mod.buildStoryboardClipName(2, '  草丛里的金光 / 小星星  '), '分镜02_草丛里的金光 小星星');
  assert.equal(mod.buildStoryboardClipName(3, ''), '分镜03');
  assert.equal(mod.isSupportedClipUrl('http://asset.localhost/x.mp4'), true);
  assert.equal(mod.isSupportedClipUrl('asset://localhost/x.mp4'), true);
  assert.equal(mod.isSupportedClipUrl('C:\\a\\b.mp4'), true);
  assert.equal(mod.isSupportedClipUrl('javascript:alert(1)'), false);
});
