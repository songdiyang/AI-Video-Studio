// 剪辑拼接（edits）：时间线 CRUD + 原生 ffmpeg 导出
//
// 路由：/api/edits*（支持 projectId 或 projectPath，二者皆无时归属活动工程）
//   GET    /api/edits?projectId=|projectPath=      列表
//   POST   /api/edits {projectId|projectPath, name?, clips:[...]}   创建
//   GET    /api/edits/:id                           详情
//   PATCH  /api/edits/:id {name?, clips?}           更新（排序/裁剪/增删片段）
//   DELETE /api/edits/:id                           删除时间线（不删除素材）
//   POST   /api/edits/:id/export {resolution?, fps?, quality?, outputName?}  原生 ffmpeg 合成单文件
//
// 片段输入支持三种：
//   { storyboardId, inSec?, outSec? }       取分镜当前 video_url（未出视频会明确报错）
//   { mediaFile: 'xxx.mp4', ... }           取工程 media/ 下文件
//   { url, name?, durationSec?, ... }       任意本地/远端视频 URL
//
// 持久化：直接读写工程 data/edits.json（写穿，无防抖缓存），外部智能体/应用路由读写同一份文件始终一致。

import {
  EDITS_DOC_FILE,
  type EditClip,
  type EditTimeline,
  type EditsDoc,
  clampTrim,
  buildStoryboardClipName,
  sanitizeNamePart,
  resolveLocalMediaPath,
  isRemoteHttpUrl,
  sanitizeOutputFileName,
  buildDefaultOutputFileName,
  resolveExportSpec,
  isSupportedClipUrl,
} from './editsModel';
import { readDoc, resolveLocalPath, getActiveProjectPath, projectIdForPath } from './localStore';
import { loadProjectData, saveProjectData, isTauri } from './localApi';
import { toErrorMessage } from '../utils/errorMessage';

const MAX_CLIPS = 60;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// ==================== 文档读写（写穿） ====================

async function loadEditsDoc(projectPath: string): Promise<EditsDoc> {
  try {
    const raw = await loadProjectData(projectPath, EDITS_DOC_FILE);
    if (!raw) return { nextId: 1, items: [] };
    const parsed = JSON.parse(raw);
    const items: EditTimeline[] = Array.isArray(parsed?.items) ? parsed.items : [];
    const maxId = items.reduce((mx, it) => Math.max(mx, Number(it?.id) || 0), 0);
    return { nextId: Math.max(Number(parsed?.nextId) || 1, maxId + 1), items };
  } catch (err) {
    console.warn('[edits] 读取 edits.json 失败，按空文档处理:', err);
    return { nextId: 1, items: [] };
  }
}

async function saveEditsDoc(projectPath: string, doc: EditsDoc): Promise<void> {
  await saveProjectData(projectPath, EDITS_DOC_FILE, JSON.stringify(doc, null, 2));
}

async function resolveProjectPath(input: {
  projectId?: unknown;
  project_id?: unknown;
  projectPath?: unknown;
  project_path?: unknown;
}, url?: URL): Promise<string> {
  const explicit = String(
    input?.projectPath ?? input?.project_path
    ?? url?.searchParams.get('projectPath') ?? url?.searchParams.get('project_path') ?? '',
  ).trim();
  if (explicit) return explicit;
  const pidRaw = input?.projectId ?? input?.project_id
    ?? url?.searchParams.get('projectId') ?? url?.searchParams.get('project_id');
  if (pidRaw != null && pidRaw !== '') {
    const path = await resolveLocalPath(Number(pidRaw));
    if (path) return path;
  }
  const active = getActiveProjectPath();
  if (active) return active;
  throw new Error('未打开本地工程');
}

// ==================== 路径 → asset URL ====================

let _convertFileSrc: ((p: string) => string) | null = null;

async function toWebviewUrl(absPath: string): Promise<string> {
  if (!isTauri()) return absPath;
  try {
    if (!_convertFileSrc) {
      const mod = await import('@tauri-apps/api/core');
      const convert = (mod as any).convertFileSrc;
      _convertFileSrc = typeof convert === 'function' ? convert : (p: string) => p;
    }
    return _convertFileSrc(absPath);
  } catch {
    return absPath;
  }
}

// ==================== 片段归一化 ====================

interface SceneLike {
  id: number;
  index?: number;
  description?: string;
  video_url?: string;
  variables?: { duration?: number };
}

function genClipId(index: number): string {
  return `c${index + 1}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function resolveClipDuration(
  baseDuration: number | null,
  inSec: number,
  outSec: number | null,
  raw: any,
): number | null {
  const provided = Number(raw?.durationSec ?? raw?.duration_sec);
  const hint = baseDuration ?? (Number.isFinite(provided) && provided > 0 ? provided : null);
  if (outSec != null) {
    const end = hint != null && outSec > hint ? hint : outSec;
    return round3(Math.max(0, end - inSec));
  }
  if (hint != null) return round3(Math.max(0, hint - inSec));
  return null;
}

async function normalizeClips(projectPath: string, rawClips: unknown): Promise<EditClip[]> {
  if (!Array.isArray(rawClips) || rawClips.length === 0) {
    throw new Error('clips 至少需要一个片段');
  }
  if (rawClips.length > MAX_CLIPS) {
    throw new Error(`片段数量过多（最多 ${MAX_CLIPS} 段）`);
  }
  const sbDoc = await readDoc<{ scenes?: SceneLike[] }>(projectPath, 'storyboards', { nextId: 1, scenes: [] } as any);
  const scenes = Array.isArray(sbDoc?.scenes) ? sbDoc.scenes : [];
  const out: EditClip[] = [];

  for (let i = 0; i < rawClips.length; i++) {
    const raw = rawClips[i] as any;
    const seq = i + 1;
    if (!raw || typeof raw !== 'object') throw new Error(`第 ${seq} 个片段格式无效`);
    const trim = clampTrim(raw.inSec ?? raw.in_sec, raw.outSec ?? raw.out_sec);
    const providedName = String(raw.name ?? raw.title ?? '').trim();
    const sbIdRaw = raw.storyboardId ?? raw.storyboard_id;

    if (sbIdRaw != null && sbIdRaw !== '') {
      const sid = Number(sbIdRaw);
      if (!Number.isFinite(sid)) throw new Error(`第 ${seq} 个片段的 storyboardId 无效`);
      const scene = scenes.find((s) => Number(s?.id) === sid);
      if (!scene) throw new Error(`分镜 ${sid} 不存在`);
      const url = String(scene.video_url || '').trim();
      if (!url) throw new Error(`分镜 ${sid} 还没有生成视频，无法加入剪辑`);
      const sceneDurNum = Number(scene.variables?.duration);
      const baseDuration = Number.isFinite(sceneDurNum) && sceneDurNum > 0 ? sceneDurNum : null;
      const outSec = trim.outSec != null && baseDuration != null && trim.outSec > baseDuration ? baseDuration : trim.outSec;
      out.push({
        id: genClipId(i),
        storyboardId: sid,
        source: 'storyboard',
        url,
        name: providedName || buildStoryboardClipName(Number(scene.index) || seq, scene.description || ''),
        inSec: trim.inSec,
        outSec,
        durationSec: resolveClipDuration(baseDuration, trim.inSec, outSec, raw),
      });
      continue;
    }

    const mediaFile = String(raw.mediaFile ?? raw.media_file ?? raw.fileName ?? raw.file_name ?? '').trim();
    let url = String(raw.url ?? '').trim();
    if (!url && mediaFile) {
      const safe = sanitizeNamePart(mediaFile, 160);
      if (!safe || safe.includes('..') || /[\\/]/.test(mediaFile)) {
        throw new Error(`第 ${seq} 个片段的文件名无效`);
      }
      const abs = `${projectPath.replace(/[\\/]+$/, '')}/media/${safe}`;
      url = await toWebviewUrl(abs);
    }
    if (!url) throw new Error(`第 ${seq} 个片段缺少 url 或 mediaFile`);
    if (!isSupportedClipUrl(url)) throw new Error(`第 ${seq} 个片段的 url 不受支持`);
    const providedDur = Number(raw.durationSec ?? raw.duration_sec);
    const baseDuration = Number.isFinite(providedDur) && providedDur > 0 ? providedDur : null;
    const outSec = trim.outSec != null && baseDuration != null && trim.outSec > baseDuration ? baseDuration : trim.outSec;
    const fallbackName = mediaFile
      || (() => { try { return decodeURIComponent(String(url).split(/[\\/]/).pop() || '').split('?')[0]; } catch { return ''; } })()
      || `片段${seq}`;
    out.push({
      id: genClipId(i),
      source: raw.source === 'url' ? 'url' : (mediaFile || /^media[\\/]/i.test(String(raw.url || '')) ? 'media' : 'url'),
      url,
      name: providedName || fallbackName,
      inSec: trim.inSec,
      outSec,
      durationSec: resolveClipDuration(baseDuration, trim.inSec, outSec, raw),
    });
  }
  return out;
}

function projectIdOf(projectPath: string, hint?: unknown): number {
  const h = Number(hint);
  if (Number.isFinite(h) && h > 0) return h;
  return projectIdForPath(projectPath) ?? 0;
}

function findEdit(doc: EditsDoc, id: number): EditTimeline {
  const edit = doc.items.find((it) => Number(it?.id) === id);
  if (!edit) throw new Error(`剪辑 ${id} 不存在`);
  return edit;
}

// ==================== 原生 ffmpeg 探测 ====================

/** 探测原生 ffmpeg 是否可用；可用返回版本首行，不可用/非桌面返回 null */
export async function probeNativeFfmpeg(): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('native_ffmpeg_probe');
  } catch {
    return null;
  }
}

// ==================== 路由入口 ====================

export async function routeEdits(url: URL, method: string, body: any): Promise<Response | null> {
  const pathname = url.pathname;
  const m = method.toUpperCase();
  if (!(pathname === '/api/edits' || pathname.startsWith('/api/edits/'))) return null;
  const payload = body && typeof body === 'object' ? body : {};

  try {
    // ---- 列表 ----
    if (pathname === '/api/edits' && m === 'GET') {
      const projectPath = await resolveProjectPath({}, url);
      const doc = await loadEditsDoc(projectPath);
      const edits = [...doc.items].sort((a, b) => String(b?.updated_at || '').localeCompare(String(a?.updated_at || '')));
      return json({ edits });
    }

    // ---- 创建 ----
    if (pathname === '/api/edits' && m === 'POST') {
      const projectPath = await resolveProjectPath(payload, url);
      const clips = await normalizeClips(projectPath, payload.clips);
      const doc = await loadEditsDoc(projectPath);
      const now = new Date().toISOString();
      const name = String(payload.name ?? payload.title ?? '').trim().slice(0, 80)
        || `剪辑 ${doc.items.length + 1}`;
      const edit: EditTimeline = {
        id: doc.nextId++,
        project_id: projectIdOf(projectPath, payload.projectId ?? payload.project_id),
        name,
        clips,
        output: null,
        created_at: now,
        updated_at: now,
      };
      doc.items.push(edit);
      await saveEditsDoc(projectPath, doc);
      return json({ edit, message: 'created' });
    }

    const mt = pathname.match(/^\/api\/edits\/(\d+)(?:\/(export))?$/);
    if (!mt) return json({ message: `未知的剪辑接口：${method} ${pathname}` }, 404);
    const id = Number(mt[1]);
    const action = mt[2] || '';

    if (action === 'export' && m === 'POST') {
      const projectPath = await resolveProjectPath(payload, url);
      const doc = await loadEditsDoc(projectPath);
      const edit = findEdit(doc, id);
      if (!isTauri()) throw new Error('导出成片需要桌面应用（原生 ffmpeg）');
      if (!edit.clips?.length) throw new Error('剪辑里没有片段，无法导出');

      const spec = resolveExportSpec({
        resolution: payload.resolution,
        quality: payload.quality,
        fps: payload.fps,
      });
      const outputName = sanitizeOutputFileName(
        payload.outputName ? String(payload.outputName) : buildDefaultOutputFileName(edit.name),
      );
      const clips = edit.clips.map((clip) => {
        if (isRemoteHttpUrl(clip.url)) {
          throw new Error(`片段「${clip.name}」是远端链接，请先落地为工程素材再导出`);
        }
        const localPath = resolveLocalMediaPath(clip.url);
        if (!localPath) throw new Error(`片段「${clip.name}」不是本地文件，无法导出`);
        return { path: localPath, inSec: Number(clip.inSec) || 0, outSec: clip.outSec ?? null };
      });
      const req = {
        projectPath,
        outputName,
        clips,
        width: spec.width,
        height: spec.height,
        fps: spec.fps,
        crf: spec.crf,
        preset: spec.preset,
      };
      let outcome: any;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        outcome = await invoke('native_edit_export', { req });
      } catch (err) {
        return json({ message: toErrorMessage(err) || '导出成片失败' }, 400);
      }
      const outputUrl = await toWebviewUrl(String(outcome?.output_path || ''));
      const output = {
        url: outputUrl,
        path: outcome?.output_path || null,
        bytes: Number(outcome?.bytes) || 0,
        durationSec: Number(outcome?.duration_sec) || 0,
        resolution: spec.resolution,
        createdAt: new Date().toISOString(),
      };
      edit.output = output;
      edit.updated_at = output.createdAt;
      await saveEditsDoc(projectPath, doc);
      return json({ edit, output, message: 'exported' });
    }

    // ---- 详情 ----
    if (m === 'GET' && !action) {
      const projectPath = await resolveProjectPath(payload, url);
      const doc = await loadEditsDoc(projectPath);
      return json({ edit: findEdit(doc, id) });
    }

    // ---- 更新 ----
    if ((m === 'PATCH' || m === 'PUT') && !action) {
      const projectPath = await resolveProjectPath(payload, url);
      const doc = await loadEditsDoc(projectPath);
      const edit = findEdit(doc, id);
      if (payload.name !== undefined) {
        const name = String(payload.name || '').trim().slice(0, 80);
        if (!name) throw new Error('剪辑名称不能为空');
        edit.name = name;
      }
      if (payload.clips !== undefined) {
        edit.clips = await normalizeClips(projectPath, payload.clips);
      }
      if (payload.clearOutput === true) edit.output = null;
      edit.updated_at = new Date().toISOString();
      await saveEditsDoc(projectPath, doc);
      return json({ edit, message: 'updated' });
    }

    // ---- 删除 ----
    if (m === 'DELETE' && !action) {
      const projectPath = await resolveProjectPath(payload, url);
      const doc = await loadEditsDoc(projectPath);
      findEdit(doc, id);
      doc.items = doc.items.filter((it) => Number(it?.id) !== id);
      await saveEditsDoc(projectPath, doc);
      return json({ message: 'deleted', id });
    }

    return json({ message: `未知的剪辑接口：${method} ${pathname}` }, 404);
  } catch (err) {
    return json({ message: toErrorMessage(err) || '剪辑操作失败' }, 400);
  }
}
