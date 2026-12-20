/**
 * 分镜视频批量导出：把当前集所有已生成的视频按分镜内容命名后打包成 ZIP。
 *
 * 桌面端：Rust `export_videos_zip` 弹保存框并直接打包本地文件（视频已是压缩格式，Stored 打包）；
 * 浏览器降级：JSZip 在前端打包后触发下载。
 */

import { isTauri } from './localApi';
import { toErrorMessage } from '../utils/errorMessage';

export interface VideoZipScene {
  videoUrl?: string | null;
  description?: string | null;
  baseDescription?: string | null;
}

export interface VideoZipEntry {
  name: string;
  url: string;
}

const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv)(?:[?#].*)?$/i;

/** 从视频地址推断扩展名（取不到时按 mp4） */
export function videoFileExtension(url: string): string {
  const m = String(url || '').match(VIDEO_EXT_RE);
  return m ? m[1].toLowerCase() : 'mp4';
}

/** asset 协议地址 → 本地绝对路径；非本地地址返回 null（由 Rust 侧按 URL 下载） */
export function assetUrlToLocalPath(url: string): string | null {
  const raw = String(url || '').trim();
  if (!raw) return null;
  if (/^[A-Za-z]:[\\/]/.test(raw)) return raw;
  if (/^file:\/\//i.test(raw)) {
    try {
      const decoded = decodeURIComponent(raw.replace(/^file:\/\//i, ''));
      // Windows 的 file:///C:/... 解码后带前导斜杠，还原为 C:/...
      return /^\/[A-Za-z]:[\/]/.test(decoded) ? decoded.slice(1) : decoded;
    } catch { return null; }
  }
  const m = raw.match(/^(?:https?:\/\/asset\.localhost\/|asset:\/\/localhost\/|asset:\/\/)(.+)$/i);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1].split('?')[0].split('#')[0]);
  } catch {
    return null;
  }
}

/** 文件名片段清洗：去掉路径分隔符/非法字符，压缩空白并限长 */
export function sanitizeFileNamePart(text: string, maxLen = 24): string {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .replace(/[.。，,、\s]+$/g, '');
}

/**
 * 生成 ZIP 条目名：分镜序号 + 分镜内容（原始描述优先），重名追加序号。
 * 例：分镜02_阿明低头看手机.mp4
 */
export function buildVideoZipEntries(scenes: VideoZipScene[]): VideoZipEntry[] {
  const used = new Set<string>();
  const out: VideoZipEntry[] = [];
  scenes.forEach((scene, index) => {
    const url = String(scene?.videoUrl || '').trim();
    if (!url) return;
    const seq = String(index + 1).padStart(2, '0');
    const content = sanitizeFileNamePart(String(scene?.baseDescription || scene?.description || ''));
    const ext = videoFileExtension(url);
    const base = content ? `分镜${seq}_${content}` : `分镜${seq}`;
    let name = `${base}.${ext}`;
    let n = 2;
    while (used.has(name.toLowerCase())) {
      name = `${base}_${n}.${ext}`;
      n += 1;
    }
    used.add(name.toLowerCase());
    out.push({ name, url });
  });
  return out;
}

/** 默认 ZIP 文件名（含日期，避免多次导出互相覆盖） */
export function buildZipFileName(projectName?: string | null): string {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const prefix = sanitizeFileNamePart(projectName || '', 40);
  return prefix ? `${prefix}-分镜视频-${stamp}.zip` : `分镜视频-${stamp}.zip`;
}

export interface VideoZipResult {
  count: number;
  canceled: boolean;
  location?: string;
}

/**
 * 导出当前集全部视频为 ZIP。没有任何已生成视频时抛错。
 * 用户取消保存对话框时返回 canceled=true。
 */
export async function exportStoryboardVideosZip(
  scenes: VideoZipScene[],
  opts: { projectName?: string | null } = {},
): Promise<VideoZipResult> {
  const entries = buildVideoZipEntries(scenes);
  if (entries.length === 0) throw new Error('当前没有任何已生成的视频');

  const defaultName = buildZipFileName(opts.projectName);

  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const files = entries.map((entry) => {
      const localPath = assetUrlToLocalPath(entry.url);
      return {
        name: entry.name,
        path: localPath,
        url: localPath ? null : entry.url,
      };
    });
    const saved = await invoke<string | null>('export_videos_zip', {
      entries: files,
      defaultName,
    });
    return { count: entries.length, canceled: !saved, location: saved || undefined };
  }

  // 浏览器降级：前端打包后用 <a download> 触发下载
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  try {
    for (const entry of entries) {
      const res = await fetch(entry.url);
      if (!res.ok) throw new Error(`下载视频失败 (${res.status})`);
      zip.file(entry.name, await res.arrayBuffer());
    }
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = defaultName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
    return { count: entries.length, canceled: false };
  } catch (err) {
    throw new Error(toErrorMessage(err) || '打包视频失败');
  }
}