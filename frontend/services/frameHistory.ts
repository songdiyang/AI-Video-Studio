// 分镜历史版本（首尾帧 + 视频）存储与路由
//
// 数据落 <project>/data/frame_history.json（写穿，无防抖，面板/外部接口读写一致）。
// 路由（由 localApiRouter 接入）：
//   GET    /api/storyboards/:id/frame-history              → { success, versions }
//   PUT    /api/storyboards/:id/frame-history/restore      { batchId? | historyId? }
//   DELETE /api/storyboards/:id/frame-history              { batchId? | historyId? }
// 媒体回写入口（PATCH /api/storyboards/:id/media 与一致性自动修复）统一走 applySceneMediaPatch：
// 支持显式传 null 清空首/尾帧或视频，并在媒体实际变化时自动记一条历史版本。

import {
  FRAME_HISTORY_FILE,
  HISTORY_KEEP_PER_SCENE,
  normalizeUrl,
  sceneMediaSnapshot,
  snapshotsEqual,
  snapshotHasMedia,
  diffSnapshots,
  originForDiff,
  recordMatchesSnapshot,
  nextVersionNumber,
  idsToTrim,
  buildVersionViews,
  truncatePrompt,
  type MediaSnapshot,
  type HistoryOrigin,
  type FrameHistoryRecord,
  type FrameHistoryDoc,
} from './frameHistoryModel';
import { readDoc, writeDoc } from './localStore';
import { loadProjectData, saveProjectData } from './localApi';
import { toErrorMessage } from '../utils/errorMessage';

interface StoryboardsDocLike {
  nextId?: number;
  scenes: any[];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// ==================== 文档读写 ====================

async function loadHistoryDoc(projectPath: string): Promise<FrameHistoryDoc> {
  try {
    const raw = await loadProjectData(projectPath, FRAME_HISTORY_FILE);
    if (!raw) return { nextId: 1, items: [] };
    const parsed = JSON.parse(raw);
    const items: FrameHistoryRecord[] = Array.isArray(parsed?.items) ? parsed.items : [];
    const maxId = items.reduce((mx, it) => Math.max(mx, Number(it?.id) || 0), 0);
    return { nextId: Math.max(Number(parsed?.nextId) || 1, maxId + 1), items };
  } catch (err) {
    console.warn('[frameHistory] 读取 frame_history.json 失败，按空文档处理:', err);
    return { nextId: 1, items: [] };
  }
}

async function saveHistoryDoc(projectPath: string, doc: FrameHistoryDoc): Promise<void> {
  await saveProjectData(projectPath, FRAME_HISTORY_FILE, JSON.stringify(doc, null, 2));
}

async function loadStoryboardsDoc(projectPath: string): Promise<StoryboardsDocLike> {
  const doc = await readDoc<Partial<StoryboardsDocLike>>(projectPath, 'storyboards', { nextId: 1, scenes: [] });
  return { nextId: Number(doc?.nextId) || 1, scenes: Array.isArray(doc?.scenes) ? doc!.scenes : [] };
}

function saveStoryboardsDoc(projectPath: string, doc: StoryboardsDocLike): void {
  writeDoc(projectPath, 'storyboards', doc);
}

function promptOfScene(scene: any): string {
  return truncatePrompt(
    scene?.video_prompt || scene?.first_frame_prompt || scene?.prompt_template || scene?.description || '',
  );
}

function dispatchWindowEvent(name: string, detail: unknown): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  } catch { /* noop */ }
}

// ==================== 记录写入 ====================

function appendRecord(
  doc: FrameHistoryDoc,
  storyboardId: number,
  snapshot: MediaSnapshot,
  meta: { origin: HistoryOrigin; prompt: string },
): FrameHistoryRecord {
  const rec: FrameHistoryRecord = {
    id: doc.nextId++,
    storyboard_id: Number(storyboardId),
    batch_id: `fh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    version_number: nextVersionNumber(doc.items, storyboardId),
    first_frame_url: normalizeUrl(snapshot.firstFrameUrl),
    last_frame_url: normalizeUrl(snapshot.lastFrameUrl),
    video_url: normalizeUrl(snapshot.videoUrl),
    prompt: truncatePrompt(meta.prompt),
    origin: meta.origin,
    created_at: new Date().toISOString(),
  };
  doc.items.push(rec);
  const drop = idsToTrim(doc.items, storyboardId, HISTORY_KEEP_PER_SCENE);
  if (drop.size > 0) doc.items = doc.items.filter((it) => !drop.has(Number(it.id)));
  return rec;
}

/** 在记录变化前确保 before 快照已被记录（旧工程首次出图/首次出视频时保留原本的当前状态） */
function ensureSnapshotRecorded(
  doc: FrameHistoryDoc,
  storyboardId: number,
  snapshot: MediaSnapshot,
  prompt: string,
): void {
  if (!snapshotHasMedia(snapshot)) return;
  const mine = doc.items.filter((r) => Number(r.storyboard_id) === Number(storyboardId));
  if (mine.some((r) => recordMatchesSnapshot(r, snapshot))) return;
  appendRecord(doc, storyboardId, snapshot, { origin: mine.length ? 'sync' : 'legacy', prompt });
}

/** 记录一次媒体变化：必要时先补录 before 快照，再追加 after 快照（去重、限条数） */
export async function recordMediaTransition(
  projectPath: string,
  storyboardId: number,
  before: MediaSnapshot,
  after: MediaSnapshot,
  meta: { origin?: HistoryOrigin; prompt?: string },
): Promise<FrameHistoryRecord | null> {
  if (snapshotsEqual(before, after)) return null;
  const doc = await loadHistoryDoc(projectPath);
  const prompt = String(meta.prompt || '');
  ensureSnapshotRecorded(doc, storyboardId, before, prompt);
  let rec: FrameHistoryRecord | null = null;
  if (snapshotHasMedia(after)) {
    const already = doc.items.some(
      (r) => Number(r.storyboard_id) === Number(storyboardId) && recordMatchesSnapshot(r, after),
    );
    if (!already) {
      const origin = meta.origin || originForDiff(diffSnapshots(before, after));
      rec = appendRecord(doc, storyboardId, after, { origin, prompt });
    }
  }
  await saveHistoryDoc(projectPath, doc);
  return rec;
}

// ==================== 媒体回写（统一入口） ====================

export interface MediaPatchOptions {
  /** 覆盖自动推断的版本来源（如一致性自动修复传 ai_fix） */
  origin?: HistoryOrigin;
  /** 版本提示词（缺省取分镜描述/提示词） */
  prompt?: string;
  /** 通知界面：首帧已被替换（一致性自动修复后刷新工作台状态） */
  dispatchFrameRegenerated?: boolean;
}

/**
 * 回写分镜媒体字段并记录历史版本。
 * 兼容 PATCH /api/storyboards/:id/media 的原有语义，并修复「显式传 null 无法清空」的问题：
 *  - startFrame / first_frame_url / imageUrl / image_url / endFrame / last_frame_url / videoUrl / video_url
 *  - 字段存在且为 null/空串 → 清空对应媒体
 *  - imageUrl 语义与旧实现一致：写 image_ref，并在无首帧时补 first_frame_url
 * 返回更新后的分镜（找不到返回 null）。
 */
export async function applySceneMediaPatch(
  projectPath: string,
  storyboardId: number,
  patch: Record<string, any>,
  opts: MediaPatchOptions = {},
): Promise<any | null> {
  const doc = await loadStoryboardsDoc(projectPath);
  const scene = doc.scenes.find((s) => Number(s?.id) === Number(storyboardId));
  if (!scene) return null;
  const body = patch && typeof patch === 'object' ? patch : {};
  const hasOwn = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  const readPatch = (keys: string[]): { present: boolean; value: any } => {
    for (const k of keys) {
      if (hasOwn(k) && body[k] !== undefined) return { present: true, value: body[k] };
    }
    return { present: false, value: undefined };
  };
  const startP = readPatch(['startFrame', 'firstFrameUrl', 'first_frame_url']);
  const endP = readPatch(['endFrame', 'lastFrameUrl', 'last_frame_url']);
  const videoP = readPatch(['videoUrl', 'video_url']);
  const imageP = readPatch(['imageUrl', 'image_url']);

  const before = sceneMediaSnapshot(scene);

  if (startP.present) {
    scene.first_frame_url = normalizeUrl(startP.value);
  }
  if (imageP.present) {
    const img = normalizeUrl(imageP.value);
    scene.image_ref = img;
    if (img && !scene.first_frame_url) scene.first_frame_url = img;
  }
  if (startP.present && !scene.first_frame_url && !imageP.present) {
    // 清空首帧时同步清理旧 image_ref，避免刷新后又被当成首帧显示
    const oldRef = normalizeUrl(scene.image_ref);
    if (!oldRef || oldRef === before.firstFrameUrl) {
      scene.image_ref = normalizeUrl(scene.last_frame_url);
    }
  }
  if (endP.present) scene.last_frame_url = normalizeUrl(endP.value);
  if (videoP.present) scene.video_url = normalizeUrl(videoP.value);

  const after = sceneMediaSnapshot(scene);
  const changed = !snapshotsEqual(before, after);

  saveStoryboardsDoc(projectPath, doc);

  if (changed) {
    const diff = diffSnapshots(before, after);
    await recordMediaTransition(projectPath, storyboardId, before, after, {
      origin: opts.origin || originForDiff(diff),
      prompt: opts.prompt ?? promptOfScene(scene),
    });
    dispatchWindowEvent('aivs:frame-history-updated', { storyboardId: Number(storyboardId) });
    if (opts.dispatchFrameRegenerated && diff.framesChanged) {
      dispatchWindowEvent('aivs:frame-regenerated', {
        storyboardId: Number(storyboardId),
        firstFrameUrl: after.firstFrameUrl,
      });
    }
  }

  return scene;
}

// ==================== 历史列表 / 恢复 / 删除 ====================

/** 确保当前媒体状态在历史里有一条记录（旧工程无历史时自动补录） */
async function ensureCurrentVersionRecorded(projectPath: string, storyboardId: number, scene: any): Promise<{ doc: FrameHistoryDoc; snapshot: MediaSnapshot }> {
  const snapshot = sceneMediaSnapshot(scene);
  const doc = await loadHistoryDoc(projectPath);
  if (snapshotHasMedia(snapshot)) {
    const mine = doc.items.filter((r) => Number(r.storyboard_id) === Number(storyboardId));
    if (!mine.some((r) => recordMatchesSnapshot(r, snapshot))) {
      appendRecord(doc, storyboardId, snapshot, {
        origin: mine.length ? 'sync' : 'legacy',
        prompt: promptOfScene(scene),
      });
      await saveHistoryDoc(projectPath, doc);
    }
  }
  return { doc, snapshot };
}

export async function listFrameHistory(projectPath: string, storyboardId: number): Promise<{ versions: ReturnType<typeof buildVersionViews> }> {
  const sbDoc = await loadStoryboardsDoc(projectPath);
  const scene = sbDoc.scenes.find((s) => Number(s?.id) === Number(storyboardId));
  if (!scene) throw new Error(`分镜 ${storyboardId} 不存在`);
  const { doc, snapshot } = await ensureCurrentVersionRecorded(projectPath, storyboardId, scene);
  return { versions: buildVersionViews(doc.items, storyboardId, snapshot) };
}

function pickRecord(doc: FrameHistoryDoc, storyboardId: number, ref: { batchId?: unknown; historyId?: unknown }): FrameHistoryRecord {
  const batchId = String(ref?.batchId ?? '').trim();
  const historyId = Number(ref?.historyId);
  const mine = doc.items.filter((r) => Number(r.storyboard_id) === Number(storyboardId));
  let hit: FrameHistoryRecord | undefined;
  if (batchId) hit = mine.find((r) => String(r.batch_id) === batchId);
  if (!hit && Number.isFinite(historyId) && historyId > 0) hit = mine.find((r) => Number(r.id) === historyId);
  if (!hit) throw new Error('历史版本不存在（可能已被删除或已被清理）');
  return hit;
}

export async function restoreFrameHistoryVersion(
  projectPath: string,
  storyboardId: number,
  ref: { batchId?: unknown; historyId?: unknown },
): Promise<{
  success: true;
  restoredFirstFrame: string | null;
  restoredLastFrame: string | null;
  restoredVideoUrl: string | null;
  versionNumber: number;
}> {
  const historyDoc = await loadHistoryDoc(projectPath);
  // 先把当前状态补录进历史，避免恢复后原当前版本丢失
  const sbDoc = await loadStoryboardsDoc(projectPath);
  const scene = sbDoc.scenes.find((s) => Number(s?.id) === Number(storyboardId));
  if (!scene) throw new Error(`分镜 ${storyboardId} 不存在`);
  const currentSnap = sceneMediaSnapshot(scene);
  if (snapshotHasMedia(currentSnap)) {
    ensureSnapshotRecorded(historyDoc, storyboardId, currentSnap, promptOfScene(scene));
    await saveHistoryDoc(projectPath, historyDoc);
  }
  const rec = pickRecord(historyDoc, storyboardId, ref || {});

  scene.first_frame_url = normalizeUrl(rec.first_frame_url);
  scene.image_ref = normalizeUrl(rec.first_frame_url);
  scene.last_frame_url = normalizeUrl(rec.last_frame_url);
  scene.video_url = normalizeUrl(rec.video_url);
  saveStoryboardsDoc(projectPath, sbDoc);

  dispatchWindowEvent('aivs:frame-history-updated', { storyboardId: Number(storyboardId) });
  return {
    success: true,
    restoredFirstFrame: normalizeUrl(rec.first_frame_url),
    restoredLastFrame: normalizeUrl(rec.last_frame_url),
    restoredVideoUrl: normalizeUrl(rec.video_url),
    versionNumber: Number(rec.version_number) || 0,
  };
}

export async function deleteFrameHistoryVersion(
  projectPath: string,
  storyboardId: number,
  ref: { batchId?: unknown; historyId?: unknown },
): Promise<{ success: true; removed: number; versionNumber: number }> {
  const doc = await loadHistoryDoc(projectPath);
  const rec = pickRecord(doc, storyboardId, ref || {});
  doc.items = doc.items.filter((r) => Number(r.id) !== Number(rec.id));
  await saveHistoryDoc(projectPath, doc);
  dispatchWindowEvent('aivs:frame-history-updated', { storyboardId: Number(storyboardId) });
  return { success: true, removed: Number(rec.id), versionNumber: Number(rec.version_number) || 0 };
}

// ==================== 路由入口 ====================

export async function routeFrameHistory(
  projectPath: string | null,
  storyboardId: number,
  action: string,
  method: string,
  body: any,
): Promise<Response | null> {
  if (!projectPath) return json({ message: '未打开本地工程' }, 400);
  const m = (method || 'GET').toUpperCase();
  const payload = body && typeof body === 'object' ? body : {};
  try {
    if (!action && m === 'GET') {
      const { versions } = await listFrameHistory(projectPath, storyboardId);
      return json({ success: true, versions });
    }
    if (action === 'restore' && (m === 'PUT' || m === 'POST')) {
      return json(await restoreFrameHistoryVersion(projectPath, storyboardId, payload));
    }
    if (!action && m === 'DELETE') {
      return json(await deleteFrameHistoryVersion(projectPath, storyboardId, payload));
    }
    return json({ message: `不支持的历史版本操作：${method} ${action || ''}`.trim() }, 405);
  } catch (err) {
    return json({ success: false, message: toErrorMessage(err) || '历史版本操作失败' }, 400);
  }
}
