// 剪辑拼接时间线数据模型与纯函数（可单测）
//
// 一个剪辑（edit）= 有序片段列表：每段引用工程内已生成的视频（分镜视频 / media 文件 / 任意本地或远端 URL），
// 可对单段设置裁剪区间 [inSec, outSec)。预览按片段顺序播放并遵守裁剪区间；导出由原生 ffmpeg 合成单文件。
// 本文件不含 IO，路由与导出实现见 services/edits.ts。

export interface EditClip {
  /** 片段稳定 ID（仅用于前端列表 key 与运行时定位） */
  id: string;
  /** 来源分镜（若有），便于回查与二次编辑 */
  storyboardId?: number;
  source: 'storyboard' | 'media' | 'url';
  url: string;
  name: string;
  /** 裁剪起点（秒，>= 0） */
  inSec: number;
  /** 裁剪终点（秒）；null 表示播放到素材末尾 */
  outSec: number | null;
  /** 片段有效时长（秒）；未知为 null（预览时按视频元数据补齐，导出由 ffmpeg 探测） */
  durationSec: number | null;
}

export interface EditOutput {
  url: string;
  path?: string | null;
  bytes?: number;
  durationSec?: number;
  resolution?: string;
  createdAt: string;
}

export interface EditTimeline {
  id: number;
  project_id: number;
  name: string;
  clips: EditClip[];
  output?: EditOutput | null;
  created_at: string;
  updated_at: string;
}

export interface EditsDoc {
  nextId: number;
  items: EditTimeline[];
}

export const EDITS_DOC_FILE = 'edits.json';

export const EDIT_EXPORT_RESOLUTIONS: Record<string, { width: number; height: number }> = {
  '480p': { width: 854, height: 480 },
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
};

export const EDIT_EXPORT_QUALITY: Record<string, { crf: number; preset: string }> = {
  low: { crf: 28, preset: 'ultrafast' },
  medium: { crf: 23, preset: 'veryfast' },
  high: { crf: 18, preset: 'fast' },
};

export function clampTrim(inSecRaw: unknown, outSecRaw: unknown): { inSec: number; outSec: number | null } {
  const inSec = Number.isFinite(Number(inSecRaw)) ? Math.max(0, Number(inSecRaw)) : 0;
  const outNum = Number(outSecRaw);
  const outSec = outSecRaw != null && outSecRaw !== '' && Number.isFinite(outNum) && outNum > inSec ? outNum : null;
  return { inSec, outSec };
}

/** 单段有效时长：有 outSec 用 outSec-inSec；否则用已知时长减 inSec；未知返回 null */
export function effectiveClipDuration(clip: { inSec?: number; outSec?: number | null; durationSec?: number | null }): number | null {
  const inSec = Math.max(0, Number(clip.inSec) || 0);
  if (clip.outSec != null) {
    const out = Number(clip.outSec);
    if (Number.isFinite(out) && out > inSec) return round3(out - inSec);
  }
  if (clip.durationSec != null) {
    const dur = Number(clip.durationSec);
    if (Number.isFinite(dur) && dur > 0) return round3(Math.max(0, dur - inSec));
  }
  return null;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** 时间线总时长（未知片段不计入；全部未知返回 0） */
export function computeTimelineDuration(clips: Array<{ inSec?: number; outSec?: number | null; durationSec?: number | null }>): number {
  let total = 0;
  for (const c of clips || []) {
    const d = effectiveClipDuration(c);
    if (d) total += d;
  }
  return round3(total);
}

export function formatClock(seconds: number): string {
  const s = Math.max(0, Number(seconds) || 0);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

export function sanitizeNamePart(text: string, maxLen = 24): string {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .replace(/[.。，,、\s]+$/g, '');
}

/** 分镜视频片段名：分镜01_描述摘要 */
export function buildStoryboardClipName(index: number, description?: string | null): string {
  const seq = String(Math.max(1, Number(index) || 1)).padStart(2, '0');
  const content = sanitizeNamePart(String(description || ''));
  return content ? `分镜${seq}_${content}` : `分镜${seq}`;
}

/** asset:// / file:// / 绝对路径 → 本机绝对路径；远端 URL 或不可还原返回 null */
export function resolveLocalMediaPath(src: string): string | null {
  const s = String(src || '').trim();
  if (!s) return null;
  let raw = '';
  if (/^https?:\/\/asset\.localhost\//i.test(s)) raw = s.replace(/^https?:\/\/asset\.localhost\//i, '');
  else if (/^asset:\/\/localhost\//i.test(s)) raw = s.replace(/^asset:\/\/localhost\//i, '');
  else if (/^file:\/\//i.test(s)) raw = s.replace(/^file:\/\//i, '');
  else if (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/')) raw = s;
  else return null;
  try {
    let path = decodeURIComponent(raw.split('?')[0].split('#')[0]);
    // Windows asset URL 可能带多余前导斜杠（/C:/Users/...）
    if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
    return path;
  } catch {
    return raw;
  }
}

export function isRemoteHttpUrl(src: string): boolean {
  const s = String(src || '').trim();
  return /^https?:\/\//i.test(s) && !/^https?:\/\/asset\.localhost\//i.test(s);
}

/** 导出文件名清洗：平铺在 exports/ 下，强制 .mp4 后缀 */
export function sanitizeOutputFileName(name: string): string {
  const cleaned = String(name || '')
    .replace(/\.mp4$/i, '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/_+/g, '_')
    .trim()
    .slice(0, 80);
  return `${cleaned || 'edit'}.mp4`;
}

/** 默认导出名：<剪辑名>_<yyyyMMdd-HHmmss>.mp4 */
export function buildDefaultOutputFileName(editName: string, now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const base = sanitizeNamePart(editName || '剪辑', 40) || '剪辑';
  return `${base}_${stamp}.mp4`;
}

/** 解析导出规格；非法值回退 1080p / medium / 30fps */
export function resolveExportSpec(input: { resolution?: unknown; quality?: unknown; fps?: unknown }): {
  resolution: string;
  width: number;
  height: number;
  fps: number;
  crf: number;
  preset: string;
} {
  const resolution = String(input.resolution || '1080p').toLowerCase();
  const res = EDIT_EXPORT_RESOLUTIONS[resolution] || EDIT_EXPORT_RESOLUTIONS['1080p'];
  const qualityKey = String(input.quality || 'medium').toLowerCase();
  const quality = EDIT_EXPORT_QUALITY[qualityKey] || EDIT_EXPORT_QUALITY.medium;
  const fpsNum = Number(input.fps);
  const fps = Number.isFinite(fpsNum) && fpsNum >= 12 && fpsNum <= 60 ? Math.round(fpsNum) : 30;
  return {
    resolution: EDIT_EXPORT_RESOLUTIONS[resolution] ? resolution : '1080p',
    width: res.width,
    height: res.height,
    fps,
    crf: quality.crf,
    preset: quality.preset,
  };
}

/** 粗略校验可播放片段 URL：必须是 asset/file/data/绝对路径/远端 http(s)/blob 之一 */
export function isSupportedClipUrl(url: string): boolean {
  const s = String(url || '').trim();
  if (!s) return false;
  return /^(asset:|https?:\/\/|blob:|data:video\/|file:\/\/)/i.test(s) || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/');
}
