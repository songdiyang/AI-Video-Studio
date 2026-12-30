// 分镜历史版本（首尾帧 + 视频）纯函数模型（可单测）
//
// 一条历史记录 = 某分镜在某一时刻的完整媒体快照（首帧/尾帧/视频）。
// 每次出图、出视频、自动修复首帧产生一条新记录；恢复版本 = 把快照写回分镜当前字段。
// 纯函数覆盖：快照比较、差异判定、当前版本匹配、分组视图（对齐 FrameHistoryPanel/VideoHistorySidebar 的消费形状）。

export interface MediaSnapshot {
  firstFrameUrl: string | null;
  lastFrameUrl: string | null;
  videoUrl: string | null;
}

export type HistoryOrigin = 'frame' | 'video' | 'mixed' | 'ai_fix' | 'legacy' | 'sync';

export interface FrameHistoryRecord {
  id: number;
  storyboard_id: number;
  batch_id: string;
  version_number: number;
  first_frame_url: string | null;
  last_frame_url: string | null;
  video_url: string | null;
  prompt: string;
  origin: HistoryOrigin;
  created_at: string;
}

export interface FrameHistoryDoc {
  nextId: number;
  items: FrameHistoryRecord[];
}

/** 对齐 FrameHistoryPanel / VideoHistorySidebar / ScenePreviewPanel 的消费形状 */
export interface FrameHistoryVersionView {
  batchId: string;
  versionNumber: number;
  firstFrame: { id: number; frame_url: string; version_number: number } | null;
  lastFrame: { id: number; frame_url: string; version_number: number } | null;
  videoUrl: string | null;
  isCurrent: boolean;
  createdAt: string;
  prompt: string;
  origin: HistoryOrigin;
}

export const FRAME_HISTORY_FILE = 'frame_history.json';
export const HISTORY_KEEP_PER_SCENE = 30;

export function normalizeUrl(v: unknown): string | null {
  const s = String(v ?? '').trim();
  return s || null;
}

/** 从分镜记录提取媒体快照；首帧优先 first_frame_url，其次非尾帧的 image_ref（兼容旧数据） */
export function sceneMediaSnapshot(scene: any): MediaSnapshot {
  const first = normalizeUrl(scene?.first_frame_url);
  const last = normalizeUrl(scene?.last_frame_url);
  const imageRef = normalizeUrl(scene?.image_ref);
  const firstFrameUrl = first || (imageRef && imageRef !== last ? imageRef : null);
  return {
    firstFrameUrl,
    lastFrameUrl: last,
    videoUrl: normalizeUrl(scene?.video_url),
  };
}

export function snapshotsEqual(a: MediaSnapshot, b: MediaSnapshot): boolean {
  return (
    normalizeUrl(a?.firstFrameUrl) === normalizeUrl(b?.firstFrameUrl)
    && normalizeUrl(a?.lastFrameUrl) === normalizeUrl(b?.lastFrameUrl)
    && normalizeUrl(a?.videoUrl) === normalizeUrl(b?.videoUrl)
  );
}

export function snapshotHasMedia(s: MediaSnapshot): boolean {
  return Boolean(normalizeUrl(s?.firstFrameUrl) || normalizeUrl(s?.lastFrameUrl) || normalizeUrl(s?.videoUrl));
}

export function diffSnapshots(before: MediaSnapshot, after: MediaSnapshot): { framesChanged: boolean; videoChanged: boolean; changed: boolean } {
  const framesChanged =
    normalizeUrl(before?.firstFrameUrl) !== normalizeUrl(after?.firstFrameUrl)
    || normalizeUrl(before?.lastFrameUrl) !== normalizeUrl(after?.lastFrameUrl);
  const videoChanged = normalizeUrl(before?.videoUrl) !== normalizeUrl(after?.videoUrl);
  return { framesChanged, videoChanged, changed: framesChanged || videoChanged };
}

export function originForDiff(diff: { framesChanged: boolean; videoChanged: boolean }): HistoryOrigin {
  if (diff.framesChanged && diff.videoChanged) return 'mixed';
  if (diff.videoChanged) return 'video';
  return 'frame';
}

export function recordMatchesSnapshot(rec: FrameHistoryRecord, snap: MediaSnapshot): boolean {
  return (
    normalizeUrl(rec?.first_frame_url) === normalizeUrl(snap?.firstFrameUrl)
    && normalizeUrl(rec?.last_frame_url) === normalizeUrl(snap?.lastFrameUrl)
    && normalizeUrl(rec?.video_url) === normalizeUrl(snap?.videoUrl)
  );
}

export function nextVersionNumber(records: FrameHistoryRecord[], storyboardId: number): number {
  let max = 0;
  for (const r of records || []) {
    if (Number(r?.storyboard_id) !== Number(storyboardId)) continue;
    max = Math.max(max, Number(r?.version_number) || 0);
  }
  return max + 1;
}

export function buildVersionViews(records: FrameHistoryRecord[], storyboardId: number, current: MediaSnapshot): FrameHistoryVersionView[] {
  const mine = (records || [])
    .filter((r) => Number(r?.storyboard_id) === Number(storyboardId))
    .sort((a, b) => (Number(b.version_number) || 0) - (Number(a.version_number) || 0) || (Number(b.id) || 0) - (Number(a.id) || 0));
  let currentClaimed = false;
  const hasCurrent = snapshotHasMedia(current);
  return mine.map((rec) => {
    let isCurrent = false;
    if (hasCurrent && !currentClaimed && recordMatchesSnapshot(rec, current)) {
      isCurrent = true;
      currentClaimed = true;
    }
    const first = normalizeUrl(rec.first_frame_url);
    const last = normalizeUrl(rec.last_frame_url);
    return {
      batchId: String(rec.batch_id || ''),
      versionNumber: Number(rec.version_number) || 0,
      firstFrame: first ? { id: Number(rec.id), frame_url: first, version_number: Number(rec.version_number) || 0 } : null,
      lastFrame: last ? { id: Number(rec.id), frame_url: last, version_number: Number(rec.version_number) || 0 } : null,
      videoUrl: normalizeUrl(rec.video_url),
      isCurrent,
      createdAt: String(rec.created_at || ''),
      prompt: String(rec.prompt || ''),
      origin: (rec.origin || 'legacy') as HistoryOrigin,
    };
  });
}

export function truncatePrompt(text: unknown, max = 180): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

/** 保留每个分镜最近的 keep 条（按版本号）；返回应删除的记录 id 集合 */
export function idsToTrim(records: FrameHistoryRecord[], storyboardId: number, keep = HISTORY_KEEP_PER_SCENE): Set<number> {
  const mine = (records || [])
    .filter((r) => Number(r?.storyboard_id) === Number(storyboardId))
    .sort((a, b) => (Number(b.version_number) || 0) - (Number(a.version_number) || 0) || (Number(b.id) || 0) - (Number(a.id) || 0));
  const out = new Set<number>();
  for (const r of mine.slice(Math.max(0, keep))) out.add(Number(r.id));
  return out;
}

export function originLabel(origin: unknown): string {
  switch (origin) {
    case 'frame': return '出图';
    case 'video': return '出视频';
    case 'mixed': return '出图+视频';
    case 'ai_fix': return '自动修正';
    case 'sync': return '同步';
    case 'legacy': return '历史';
    default: return '';
  }
}
