/**
 * 剪辑拼接预览宿主（全局挂载于 App 根部）
 *
 * 入口：
 *  - 开发者接口 POST /__aivs__/ui/preview-edit → window 事件 aivs:preview-edit
 *  - 顶栏「剪辑」按钮 → 同一事件
 *
 * 分段预览：按时间线顺序播放各片段，遵守每段 [inSec, outSec) 裁剪区间；
 * 导出：POST /api/edits/:id/export（原生 ffmpeg），进度事件 edit-export-progress。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  X, Play, Pause, SkipBack, SkipForward, RotateCcw, Volume2, VolumeX,
  Scissors, Film, Loader2, Download, RefreshCw, AlertCircle, CheckCircle2, Clock,
} from 'lucide-react';
import {
  type EditClip,
  type EditTimeline,
  formatClock,
  effectiveClipDuration,
} from '../../services/editsModel';
import { probeNativeFfmpeg } from '../../services/edits';
import { useWorkbench } from '../../contexts/WorkbenchContext';
import { useToast } from '../../contexts/ToastContext';
import { toErrorMessage } from '../../utils/errorMessage';
import { isTauri } from '../../services/localApi';

interface OpenDetail {
  editId?: number;
  projectId?: number;
  projectPath?: string;
  autoplay?: boolean;
}

interface ScopeRef {
  projectId?: number;
  projectPath?: string;
}

function getClipEnd(clip: EditClip, metaDur: Record<string, number>): number | null {
  const full = metaDur[clip.id];
  const knownFull = typeof full === 'number' && Number.isFinite(full) && full > 0 ? full : null;
  if (clip.outSec != null) {
    return knownFull != null ? Math.min(clip.outSec, knownFull) : clip.outSec;
  }
  if (knownFull != null) return knownFull;
  if (clip.durationSec != null) return clip.inSec + clip.durationSec;
  return null;
}

function getClipDuration(clip: EditClip, metaDur: Record<string, number>): number {
  const end = getClipEnd(clip, metaDur);
  if (end != null) return Math.max(0, end - clip.inSec);
  return effectiveClipDuration(clip) ?? 0;
}

function trimLabel(clip: EditClip): string {
  const dur = effectiveClipDuration(clip);
  const durText = dur != null ? `${dur.toFixed(dur % 1 === 0 ? 0 : 1)}s` : '时长待探测';
  if (clip.inSec > 0 || clip.outSec != null) {
    const endText = clip.outSec != null ? `${clip.outSec}s` : '末尾';
    return `${durText} · 裁剪 ${clip.inSec}s–${endText}`;
  }
  return durText;
}

const EditPreviewHost: React.FC = () => {
  const { currentProject } = useWorkbench();
  const { showToast } = useToast();

  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<ScopeRef>({});
  const [edits, setEdits] = useState<EditTimeline[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [ffmpegVersion, setFfmpegVersion] = useState<string | null | undefined>(undefined);
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [resolution, setResolution] = useState('1080p');
  const [quality, setQuality] = useState('medium');
  const [viewOutput, setViewOutput] = useState(false);

  // 分段播放器状态
  const videoRef = useRef<HTMLVideoElement>(null);
  const [clipIndex, setClipIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [clipTime, setClipTime] = useState(0);
  const [metaDur, setMetaDur] = useState<Record<string, number>>({});
  const shouldPlayRef = useRef(false);
  const advancingRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);

  const activeEdit = useMemo(
    () => edits.find((e) => e.id === activeId) || null,
    [edits, activeId],
  );
  const clips = activeEdit?.clips || [];
  const currentClip = clips[clipIndex] || null;

  const clipDurations = useMemo(
    () => clips.map((c) => getClipDuration(c, metaDur)),
    [clips, metaDur],
  );
  const totalDuration = useMemo(
    () => clipDurations.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0),
    [clipDurations],
  );

  const elapsed = useMemo(() => {
    if (!currentClip) return 0;
    let before = 0;
    for (let i = 0; i < clipIndex; i++) before += clipDurations[i] || 0;
    const local = Math.max(0, clipTime - currentClip.inSec);
    return before + local;
  }, [clipIndex, clipDurations, clipTime, currentClip]);

  const projectLabel = useMemo(() => {
    if (scope.projectPath) return scope.projectPath.split(/[\\/]/).pop() || scope.projectPath;
    if (currentProject?.name) return currentProject.name;
    if (scope.projectId) return `工程 #${scope.projectId}`;
    return '';
  }, [scope, currentProject?.name]);

  const buildQuery = useCallback((s: ScopeRef): string => {
    if (s.projectPath) return `projectPath=${encodeURIComponent(s.projectPath)}`;
    if (s.projectId) return `projectId=${encodeURIComponent(String(s.projectId))}`;
    if (currentProject?.id) return `projectId=${encodeURIComponent(String(currentProject.id))}`;
    return '';
  }, [currentProject?.id]);

  const loadEdits = useCallback(async (s: ScopeRef, editId?: number, autoPlay = true) => {
    setLoading(true);
    setError('');
    setViewOutput(false);
    setMetaDur({});
    setClipIndex(0);
    setClipTime(0);
    setPlaying(false);
    shouldPlayRef.current = autoPlay;
    try {
      // 预览非当前工程时补授该工程 media/ 的 asset 读取权限，避免视频 403
      if (s.projectPath && isTauri()) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          await invoke('grant_project_scope', { path: s.projectPath });
        } catch { /* 授权失败不阻断读取，播放时再反馈 */ }
      }
      const qs = buildQuery(s);
      const res = await fetch(`/api/edits${qs ? `?${qs}` : ''}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.message || '读取剪辑时间线失败');
      const list: EditTimeline[] = Array.isArray(data?.edits) ? data.edits : [];
      setEdits(list);
      if (list.length === 0) {
        setActiveId(null);
        setError('当前工程还没有剪辑时间线。可让智能体调用「创建剪辑」接口后在此预览。');
      } else if (editId && !list.some((e) => e.id === editId)) {
        setActiveId(null);
        setError(`剪辑 #${editId} 不存在`);
      } else {
        setActiveId(editId ?? list[0].id);
      }
    } catch (err) {
      setError(toErrorMessage(err) || '读取剪辑时间线失败');
      setEdits([]);
      setActiveId(null);
    } finally {
      setLoading(false);
    }
  }, [buildQuery]);

  // 事件入口
  useEffect(() => {
    const onOpen = (ev: Event) => {
      const d = (ev as CustomEvent<OpenDetail>).detail || {};
      const s: ScopeRef = {
        projectPath: d.projectPath || undefined,
        projectId: d.projectId ?? currentProject?.id ?? undefined,
      };
      if (!s.projectPath && !s.projectId) s.projectId = currentProject?.id;
      setScope(s);
      setOpen(true);
      const autoPlay = d.autoplay !== false;
      void loadEdits(s, d.editId, autoPlay);
    };
    const onClose = () => setOpen(false);
    window.addEventListener('aivs:preview-edit', onOpen as EventListener);
    window.addEventListener('aivs:close-preview', onClose);
    return () => {
      window.removeEventListener('aivs:preview-edit', onOpen as EventListener);
      window.removeEventListener('aivs:close-preview', onClose);
    };
  }, [currentProject?.id, loadEdits]);

  // 打开时探测 ffmpeg
  useEffect(() => {
    if (!open) return;
    let alive = true;
    if (ffmpegVersion === undefined) {
      void probeNativeFfmpeg().then((v) => { if (alive) setFfmpegVersion(v); });
    }
    return () => { alive = false; };
  }, [open, ffmpegVersion]);

  // Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  // 切换剪辑：复位播放状态
  useEffect(() => {
    setClipIndex(0);
    setClipTime(0);
    setPlaying(false);
    setViewOutput(false);
    setMetaDur({});
    pendingSeekRef.current = null;
    advancingRef.current = false;
  }, [activeId]);

  const tryPlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const p = v.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        try { v.muted = true; setMuted(true); } catch { /* noop */ }
        void v.play().catch(() => {});
      });
    }
  }, []);

  const goToClip = useCallback((idx: number, autoPlay: boolean) => {
    if (!clips.length) return;
    const next = Math.max(0, Math.min(clips.length - 1, idx));
    advancingRef.current = false;
    pendingSeekRef.current = null;
    shouldPlayRef.current = autoPlay;
    if (next === clipIndex) {
      const v = videoRef.current;
      if (v) {
        v.currentTime = Math.max(0, clips[next].inSec || 0);
        setClipTime(v.currentTime);
        if (autoPlay) { tryPlay(); } else { v.pause(); }
      }
      return;
    }
    setClipIndex(next);
    setClipTime(0);
  }, [clips, clipIndex, tryPlay]);

  const handleLoadedMetadata = useCallback(() => {
    const v = videoRef.current;
    if (!v || !currentClip) return;
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    if (dur > 0) setMetaDur((prev) => (prev[currentClip.id] === dur ? prev : { ...prev, [currentClip.id]: dur }));
    const end = getClipEnd(currentClip, { ...metaDur, [currentClip.id]: dur });
    let start = Math.max(0, currentClip.inSec || 0);
    if (end != null && start >= end) start = Math.max(0, end - 0.05);
    if (pendingSeekRef.current != null) {
      start = Math.max(0, Math.min(pendingSeekRef.current, Math.max(0, (end ?? dur ?? start) - 0.05)));
      pendingSeekRef.current = null;
    }
    try { v.currentTime = start; } catch { /* noop */ }
    setClipTime(start);
    advancingRef.current = false;
    if (shouldPlayRef.current) tryPlay(); else v.pause();
  }, [currentClip, metaDur, tryPlay]);

  const handleTimeUpdate = useCallback(() => {
    const v = videoRef.current;
    if (!v || !currentClip || advancingRef.current) return;
    const t = v.currentTime;
    setClipTime(t);
    const end = getClipEnd(currentClip, metaDur);
    if (end != null && t >= end - 0.05) {
      if (clipIndex < clips.length - 1) {
        advancingRef.current = true;
        const autoPlay = shouldPlayRef.current;
        setClipIndex(clipIndex + 1);
        setClipTime(0);
        if (!autoPlay) shouldPlayRef.current = false;
      } else {
        advancingRef.current = true;
        shouldPlayRef.current = false;
        v.pause();
        setPlaying(false);
      }
    }
  }, [currentClip, metaDur, clipIndex, clips.length]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (playing) {
      v.pause();
    } else {
      const end = currentClip ? getClipEnd(currentClip, metaDur) : null;
      if (currentClip && end != null && v.currentTime >= end - 0.06) {
        goToClip(clipIndex, true);
        return;
      }
      shouldPlayRef.current = true;
      tryPlay();
    }
  }, [playing, currentClip, metaDur, clipIndex, goToClip, tryPlay]);

  const replay = useCallback(() => {
    if (!clips.length) return;
    setViewOutput(false);
    setClipIndex(0);
    setClipTime(0);
    shouldPlayRef.current = true;
    const v = videoRef.current;
    if (clipIndex === 0 && v) {
      try { v.currentTime = Math.max(0, clips[0].inSec || 0); } catch { /* noop */ }
      tryPlay();
    }
  }, [clips, clipIndex, tryPlay]);

  const seekGlobal = useCallback((ratio: number) => {
    if (!clips.length || totalDuration <= 0) return;
    let target = Math.max(0, Math.min(1, ratio)) * totalDuration;
    let idx = clips.length - 1;
    for (let i = 0; i < clips.length; i++) {
      const d = clipDurations[i] || 0;
      if (target < d || i === clips.length - 1) { idx = i; break; }
      target -= d;
    }
    const clip = clips[idx];
    const end = getClipEnd(clip, metaDur);
    const dur = clipDurations[idx] || 1;
    const localStart = clip.inSec || 0;
    const local = localStart + Math.max(0, Math.min(1, target / dur)) * Math.max(0, (end != null ? end - localStart : dur));
    const shouldPlay = playing || shouldPlayRef.current;
    pendingSeekRef.current = local;
    if (idx === clipIndex) {
      const v = videoRef.current;
      if (v) {
        try { v.currentTime = local; } catch { /* noop */ }
        setClipTime(local);
        pendingSeekRef.current = null;
      }
    } else {
      advancingRef.current = false;
      shouldPlayRef.current = shouldPlay;
      setClipIndex(idx);
      setClipTime(localStart);
    }
  }, [clips, clipDurations, totalDuration, clipIndex, metaDur, playing]);

  const handleProgressClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    seekGlobal((e.clientX - rect.left) / rect.width);
  }, [seekGlobal]);

  const progressPercent = totalDuration > 0 ? Math.min(100, (elapsed / totalDuration) * 100) : 0;

  const handleExport = useCallback(async () => {
    if (!activeEdit || exporting) return;
    setExporting(true);
    setExportProgress(0);
    let unlisten: (() => void) | undefined;
    try {
      if (isTauri()) {
        const { listen } = await import('@tauri-apps/api/event');
        unlisten = await listen<{ percent: number; timeSec: number }>('edit-export-progress', (ev) => {
          const p = Number(ev.payload?.percent);
          if (Number.isFinite(p)) setExportProgress(Math.max(0, Math.min(100, p)));
        });
      }
      const body: Record<string, unknown> = { resolution, quality };
      if (scope.projectPath) body.projectPath = scope.projectPath;
      else if (scope.projectId) body.projectId = scope.projectId;
      const res = await fetch(`/api/edits/${activeEdit.id}/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.message || '导出成片失败');
      const updated: EditTimeline = data.edit;
      setEdits((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
      setExportProgress(100);
      showToast(`成片已导出：${data?.output?.path || updated.output?.url || ''}`, 'success');
      setViewOutput(true);
    } catch (err) {
      showToast(toErrorMessage(err) || '导出成片失败', 'error');
    } finally {
      if (unlisten) unlisten();
      setExporting(false);
    }
  }, [activeEdit, exporting, resolution, quality, scope, showToast]);

  if (!open) return null;

  const ffmpegMissing = ffmpegVersion === null;
  const ffmpegReady = typeof ffmpegVersion === 'string' && ffmpegVersion.length > 0;

  return (
    <div
      className="fixed inset-0 z-[130] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-label="剪辑拼接预览"
      onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}
    >
      <div className="w-[min(1180px,96vw)] h-[min(760px,92vh)] rounded-xl border border-(--border-color) bg-(--bg-nav) text-(--text-primary) shadow-2xl flex flex-col overflow-hidden">
        {/* 头部 */}
        <div className="h-12 px-4 flex items-center gap-2 border-b border-(--border-color) shrink-0">
          <Scissors className="w-4 h-4 text-(--accent)" />
          <span className="text-sm font-semibold">剪辑拼接预览</span>
          {projectLabel && (
            <span className="text-xs text-(--text-muted) truncate max-w-[280px]">· {projectLabel}</span>
          )}
          <span className="flex-1" />
          {ffmpegReady && (
            <span className="hidden md:inline-flex items-center gap-1 text-[11px] text-emerald-400/90" title={ffmpegVersion || ''}>
              <CheckCircle2 className="w-3.5 h-3.5" /> 原生导出可用
            </span>
          )}
          {ffmpegMissing && (
            <span className="hidden md:inline-flex items-center gap-1 text-[11px] text-amber-400/90" title="安装 ffmpeg 到 PATH，或放到 %LOCALAPPDATA%/AI-Video-Studio/bin/ffmpeg.exe">
              <AlertCircle className="w-3.5 h-3.5" /> 未检测到 ffmpeg（仅预览）
            </span>
          )}
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="p-1.5 rounded-lg text-(--text-muted) hover:text-(--text-primary) hover:bg-white/5 transition-colors"
            aria-label="关闭剪辑预览"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 flex">
          {/* 左侧：剪辑列表 */}
          <aside className="w-56 shrink-0 border-r border-(--border-color) flex flex-col min-h-0">
            <div className="px-3 py-2 flex items-center justify-between border-b border-(--border-color)/60">
              <span className="text-xs font-medium text-(--text-secondary)">剪辑时间线（{edits.length}）</span>
              <button
                type="button"
                onClick={() => { void loadEdits(scope, activeId ?? undefined, false); }}
                className="p-1 rounded text-(--text-muted) hover:text-(--text-primary) hover:bg-white/5"
                title="刷新列表"
                aria-label="刷新剪辑列表"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
              {edits.length === 0 && !loading && (
                <div className="text-xs text-(--text-muted) leading-relaxed px-1 py-2">
                  暂无剪辑时间线
                </div>
              )}
              {edits.map((edit) => {
                const active = edit.id === activeId;
                const dur = edit.clips.reduce((a, c) => a + (effectiveClipDuration(c) ?? 0), 0);
                return (
                  <button
                    key={edit.id}
                    type="button"
                    onClick={() => {
                      setActiveId(edit.id);
                      shouldPlayRef.current = false;
                    }}
                    className={`w-full text-left px-2.5 py-2 rounded-lg border transition-colors ${
                      active
                        ? 'border-(--accent)/60 bg-(--accent)/10'
                        : 'border-transparent hover:border-(--border-color) hover:bg-white/5'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <Film className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-(--accent)' : 'text-(--text-muted)'}`} />
                      <span className="text-xs font-medium truncate">{edit.name}</span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-(--text-muted) flex items-center gap-1.5">
                      <span>{edit.clips.length} 段</span>
                      {dur > 0 && <span>· {formatClock(dur)}</span>}
                      {edit.output?.url && <span className="text-emerald-400/90">· 已成片</span>}
                    </div>
                  </button>
                );
              })}
            </div>
            <div className="px-3 py-2 border-t border-(--border-color)/60 text-[11px] text-(--text-muted) leading-relaxed">
              智能体可调用
              <code className="mx-1 px-1 rounded bg-white/5">/api/edits</code>
              创建与裁剪片段。
            </div>
          </aside>

          {/* 右侧：预览 + 时间线 + 导出 */}
          <section className="flex-1 min-w-0 flex flex-col min-h-0">
            {loading ? (
              <div className="flex-1 flex items-center justify-center text-(--text-muted) text-sm gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> 正在读取剪辑时间线…
              </div>
            ) : error ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-2 text-center px-6">
                <AlertCircle className="w-8 h-8 text-(--text-muted) opacity-60" />
                <p className="text-sm text-(--text-secondary)">{error}</p>
              </div>
            ) : !activeEdit ? (
              <div className="flex-1 flex items-center justify-center text-sm text-(--text-muted)">请选择左侧剪辑</div>
            ) : (
              <>
                {/* 标题行 */}
                <div className="px-4 pt-3 pb-2 flex items-center gap-2 flex-wrap shrink-0">
                  <span className="text-base font-semibold truncate">{activeEdit.name}</span>
                  <span className="text-[11px] px-1.5 py-0.5 rounded bg-white/5 text-(--text-muted)">
                    {activeEdit.clips.length} 段 · 约 {formatClock(totalDuration)}
                  </span>
                  {activeEdit.output?.url && (
                    <div className="ml-auto inline-flex items-center gap-1 rounded-lg bg-white/5 p-0.5">
                      <button
                        type="button"
                        onClick={() => setViewOutput(false)}
                        className={`px-2 py-1 rounded-md text-[11px] ${!viewOutput ? 'bg-(--accent)/20 text-(--accent)' : 'text-(--text-muted) hover:text-(--text-primary)'}`}
                      >
                        分段预览
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewOutput(true)}
                        className={`px-2 py-1 rounded-md text-[11px] ${viewOutput ? 'bg-(--accent)/20 text-(--accent)' : 'text-(--text-muted) hover:text-(--text-primary)'}`}
                      >
                        播放成片
                      </button>
                    </div>
                  )}
                </div>

                {/* 播放区（宽高同时受限于 42vh 与 16:9，避免两侧黑边） */}
                <div
                  className="rounded-xl overflow-hidden bg-black aspect-video shrink-0"
                  style={{ width: 'min(calc(100% - 32px), 860px, calc(42vh * 16 / 9))', marginLeft: 'auto', marginRight: 'auto' }}
                >
                  {viewOutput && activeEdit.output?.url ? (
                    <video
                      key={activeEdit.output.url}
                      src={activeEdit.output.url}
                      controls
                      autoPlay
                      playsInline
                      className="w-full h-full object-contain bg-black"
                    />
                  ) : currentClip ? (
                    <video
                      key={currentClip.id}
                      ref={videoRef}
                      src={currentClip.url}
                      playsInline
                      muted={muted}
                      preload="auto"
                      className="w-full h-full object-contain bg-black"
                      onLoadedMetadata={handleLoadedMetadata}
                      onTimeUpdate={handleTimeUpdate}
                      onEnded={() => {
                        if (clipIndex < clips.length - 1) {
                          shouldPlayRef.current = true;
                          setClipIndex(clipIndex + 1);
                          setClipTime(0);
                        } else {
                          setPlaying(false);
                        }
                      }}
                      onPlay={() => setPlaying(true)}
                      onPause={() => setPlaying(false)}
                      onClick={togglePlay}
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-sm text-white/50">无片段</div>
                  )}
                </div>

                {/* 控制条 + 进度条（分段预览模式） */}
                {!(viewOutput && activeEdit.output?.url) && (
                  <div className="px-4 pt-3 shrink-0">
                    <div
                      className="relative h-2.5 rounded-full bg-white/10 cursor-pointer group"
                      onClick={handleProgressClick}
                      role="slider"
                      aria-label="预览进度"
                      aria-valuemin={0}
                      aria-valuemax={Math.round(totalDuration)}
                      aria-valuenow={Math.round(elapsed)}
                    >
                      <div
                        className="absolute inset-y-0 left-0 rounded-full bg-(--accent)"
                        style={{ width: `${progressPercent}%` }}
                      />
                      {/* 分段刻度 */}
                      {clipDurations.slice(0, -1).reduce<React.ReactNode[]>((acc, d, i) => {
                        const before = clipDurations.slice(0, i + 1).reduce((a, b) => a + b, 0);
                        const left = totalDuration > 0 ? (before / totalDuration) * 100 : 0;
                        acc.push(
                          <span
                            key={`seg-${i}`}
                            className="absolute top-0 bottom-0 w-px bg-black/50"
                            style={{ left: `${left}%` }}
                          />,
                        );
                        return acc;
                      }, [])}
                      <div
                        className="absolute top-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-white shadow ring-2 ring-(--accent) opacity-0 group-hover:opacity-100 transition-opacity"
                        style={{ left: `calc(${progressPercent}% - 7px)` }}
                      />
                    </div>
                    <div className="mt-2 flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => goToClip(clipIndex - 1, playing || shouldPlayRef.current)}
                        disabled={clipIndex <= 0}
                        className="p-1.5 rounded-md text-(--text-secondary) hover:text-(--text-primary) hover:bg-white/5 disabled:opacity-30"
                        title="上一段"
                        aria-label="上一段"
                      >
                        <SkipBack className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={togglePlay}
                        className="p-2 rounded-full bg-(--accent) text-white hover:opacity-90 transition-opacity"
                        title={playing ? '暂停' : '播放'}
                        aria-label={playing ? '暂停' : '播放'}
                      >
                        {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => goToClip(clipIndex + 1, playing || shouldPlayRef.current)}
                        disabled={clipIndex >= clips.length - 1}
                        className="p-1.5 rounded-md text-(--text-secondary) hover:text-(--text-primary) hover:bg-white/5 disabled:opacity-30"
                        title="下一段"
                        aria-label="下一段"
                      >
                        <SkipForward className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={replay}
                        className="p-1.5 rounded-md text-(--text-secondary) hover:text-(--text-primary) hover:bg-white/5"
                        title="从头播放"
                        aria-label="从头播放"
                      >
                        <RotateCcw className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setMuted((v) => !v)}
                        className="p-1.5 rounded-md text-(--text-secondary) hover:text-(--text-primary) hover:bg-white/5"
                        title={muted ? '取消静音' : '静音'}
                        aria-label={muted ? '取消静音' : '静音'}
                      >
                        {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                      </button>
                      <span className="ml-1 text-xs text-(--text-muted) tabular-nums flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5" />
                        {formatClock(elapsed)} / {formatClock(totalDuration)}
                        {currentClip && (
                          <span className="ml-1 text-(--text-secondary)">
                            · 第 {clipIndex + 1}/{clips.length} 段
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                )}

                {/* 片段时间线 */}
                {!(viewOutput && activeEdit.output?.url) && (
                  <div className="flex-1 min-h-0 overflow-y-auto px-4 mt-3 pb-2 space-y-1">
                    {clips.map((clip, i) => {
                      const active = i === clipIndex;
                      return (
                        <button
                          key={clip.id}
                          type="button"
                          onClick={() => goToClip(i, playing || shouldPlayRef.current)}
                          className={`w-full text-left flex items-center gap-2 px-2.5 py-1.5 rounded-lg border transition-colors ${
                            active
                              ? 'border-(--accent)/50 bg-(--accent)/10'
                              : 'border-transparent hover:border-(--border-color) hover:bg-white/5'
                          }`}
                        >
                          <span className={`w-5 h-5 rounded-md text-[11px] flex items-center justify-center shrink-0 ${
                            active ? 'bg-(--accent) text-white' : 'bg-white/10 text-(--text-secondary)'
                          }`}>
                            {i + 1}
                          </span>
                          <span className="text-xs truncate flex-1 min-w-0">{clip.name}</span>
                          <span className="text-[11px] text-(--text-muted) shrink-0 tabular-nums">{trimLabel(clip)}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* 导出栏 */}
                <div className="px-4 py-2.5 border-t border-(--border-color) flex items-center gap-2 flex-wrap shrink-0">
                  <button
                    type="button"
                    onClick={handleExport}
                    disabled={exporting || ffmpegMissing || clips.length === 0}
                    title={ffmpegMissing ? '未检测到 ffmpeg：请安装 ffmpeg 并加入 PATH，或放到 %LOCALAPPDATA%/AI-Video-Studio/bin/ffmpeg.exe' : '用原生 ffmpeg 把片段拼接导出为单个 MP4'}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-(--accent) text-white text-xs font-medium hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {exporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                    {exporting ? `导出中 ${Math.round(exportProgress)}%` : '导出成片'}
                  </button>
                  <select
                    value={resolution}
                    onChange={(e) => setResolution(e.target.value)}
                    disabled={exporting}
                    className="h-8 px-2 rounded-lg bg-(--bg-input) border border-(--border-color) text-xs text-(--text-primary)"
                    title="导出分辨率"
                  >
                    <option value="480p">480p</option>
                    <option value="720p">720p</option>
                    <option value="1080p">1080p</option>
                  </select>
                  <select
                    value={quality}
                    onChange={(e) => setQuality(e.target.value)}
                    disabled={exporting}
                    className="h-8 px-2 rounded-lg bg-(--bg-input) border border-(--border-color) text-xs text-(--text-primary)"
                    title="导出画质"
                  >
                    <option value="low">低画质（快）</option>
                    <option value="medium">中画质</option>
                    <option value="high">高画质</option>
                  </select>
                  {exporting && (
                    <div className="flex-1 min-w-[120px] h-1.5 rounded-full bg-white/10 overflow-hidden">
                      <div className="h-full bg-(--accent) transition-all" style={{ width: `${exportProgress}%` }} />
                    </div>
                  )}
                  {activeEdit.output?.path && !exporting && (
                    <span className="ml-auto text-[11px] text-(--text-muted) truncate max-w-[420px]" title={activeEdit.output.path}>
                      已成片：{activeEdit.output.path}
                    </span>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};

export default EditPreviewHost;
