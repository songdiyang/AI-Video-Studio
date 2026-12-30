/** 分镜历史版本纯函数回归：node --test services/frameHistoryModel.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const source = readFileSync(fileURLToPath(new URL('./frameHistoryModel.ts', import.meta.url)), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));

const rec = (id, storyboardId, version, patch = {}) => ({
  id,
  storyboard_id: storyboardId,
  batch_id: `b${id}`,
  version_number: version,
  first_frame_url: null,
  last_frame_url: null,
  video_url: null,
  prompt: '',
  origin: 'frame',
  created_at: '2026-12-27T00:00:00.000Z',
  ...patch,
});

test('sceneMediaSnapshot：优先 first_frame_url；清首帧后不把尾帧当首帧', () => {
  assert.deepEqual(
    mod.sceneMediaSnapshot({ first_frame_url: 'f.png', last_frame_url: 'l.png', video_url: 'v.mp4' }),
    { firstFrameUrl: 'f.png', lastFrameUrl: 'l.png', videoUrl: 'v.mp4' },
  );
  // 旧数据只写了 image_ref
  assert.deepEqual(
    mod.sceneMediaSnapshot({ image_ref: 'f.png' }),
    { firstFrameUrl: 'f.png', lastFrameUrl: null, videoUrl: null },
  );
  // 清空首帧后 image_ref 回退为尾帧：不能再当首帧
  assert.deepEqual(
    mod.sceneMediaSnapshot({ first_frame_url: null, image_ref: 'l.png', last_frame_url: 'l.png' }),
    { firstFrameUrl: null, lastFrameUrl: 'l.png', videoUrl: null },
  );
});

test('diffSnapshots / originForDiff：区分出图、出视频与混合变更', () => {
  const base = { firstFrameUrl: 'f1', lastFrameUrl: null, videoUrl: null };
  assert.equal(mod.diffSnapshots(base, base).changed, false);
  const frameDiff = mod.diffSnapshots(base, { ...base, firstFrameUrl: 'f2' });
  assert.equal(frameDiff.framesChanged, true);
  assert.equal(frameDiff.videoChanged, false);
  assert.equal(mod.originForDiff(frameDiff), 'frame');
  const videoDiff = mod.diffSnapshots({ ...base, videoUrl: 'v1' }, { ...base, videoUrl: 'v2' });
  assert.equal(mod.originForDiff(videoDiff), 'video');
  const both = mod.diffSnapshots(base, { firstFrameUrl: 'f2', lastFrameUrl: 'l2', videoUrl: 'v1' });
  assert.equal(mod.originForDiff(both), 'mixed');
});

test('buildVersionViews：倒序展示、仅最新匹配快照标当前、空媒体无当前', () => {
  const records = [
    rec(1, 7, 1, { first_frame_url: 'f1.png', video_url: null }),
    rec(2, 7, 2, { first_frame_url: 'f2.png', video_url: 'v2.mp4' }),
    rec(3, 7, 3, { first_frame_url: 'f2.png', last_frame_url: 'l3.png', video_url: 'v2.mp4' }),
    rec(4, 9, 1, { first_frame_url: 'other.png' }),
  ];
  const current = { firstFrameUrl: 'f2.png', lastFrameUrl: 'l3.png', videoUrl: 'v2.mp4' };
  const views = mod.buildVersionViews(records, 7, current);
  assert.equal(views.length, 3);
  assert.deepEqual(views.map((v) => v.versionNumber), [3, 2, 1]);
  assert.equal(views[0].isCurrent, true);
  assert.equal(views[1].isCurrent, false);
  assert.deepEqual(views[2].firstFrame, { id: 1, frame_url: 'f1.png', version_number: 1 });
  assert.equal(views[2].videoUrl, null);

  // 当前快照为空：所有版本都不标当前
  const emptyViews = mod.buildVersionViews(records, 7, { firstFrameUrl: null, lastFrameUrl: null, videoUrl: null });
  assert.equal(emptyViews.some((v) => v.isCurrent), false);

  // 有重复快照时只标一条当前
  const dup = [rec(5, 7, 1, { first_frame_url: 'same.png' }), rec(6, 7, 2, { first_frame_url: 'same.png' })];
  const dupViews = mod.buildVersionViews(dup, 7, { firstFrameUrl: 'same.png', lastFrameUrl: null, videoUrl: null });
  assert.equal(dupViews.filter((v) => v.isCurrent).length, 1);
  assert.equal(dupViews[0].isCurrent, true);
});

test('版本号递增与按分镜裁剪：只影响目标分镜', () => {
  const records = [rec(1, 7, 1), rec(2, 7, 5), rec(3, 8, 9)];
  assert.equal(mod.nextVersionNumber(records, 7), 6);
  assert.equal(mod.nextVersionNumber(records, 10), 1);
  const many = Array.from({ length: 34 }, (_, i) => rec(i + 1, 7, i + 1));
  many.push(rec(100, 8, 1));
  const drop = mod.idsToTrim(many, 7, 30);
  assert.equal(drop.size, 4);
  assert.equal(drop.has(1) && drop.has(4), true);
  assert.equal(drop.has(5), false);
  assert.equal(drop.has(100), false);
});

test('原版文案与截断', () => {
  assert.equal(mod.originLabel('ai_fix'), '自动修正');
  assert.equal(mod.originLabel('video'), '出视频');
  assert.equal(mod.originLabel('unknown'), '');
  const long = '字'.repeat(300);
  assert.equal(mod.truncatePrompt(long, 10), `${'字'.repeat(10)}…`);
  assert.equal(mod.truncatePrompt('  a  \n b  '), 'a b');
});
