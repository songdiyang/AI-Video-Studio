/**
 * 工程级保存协调器
 *
 * 统一「顶部菜单 / Ctrl+S / 切工程 / 关闭窗口」的保存入口：
 *   1. 先按注册顺序排空各编辑器草稿（ResourceDraft / 提示词草稿 / 剧本草稿等），
 *      让新增、修改、删除真正通过各自 API 写入工程文档；
 *   2. 再严格落盘 localStore 的待写队列（不复用防抖定时器，失败如实上报）；
 *   3. 维护可订阅的保存状态，供顶部保存按钮与未保存指示使用。
 */

import { flushAll, flushProject, type FlushResult } from './localStore';

export type ProjectSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export interface ProjectSaveState {
  status: ProjectSaveStatus;
  lastSavedAt: number;
  error: string;
}

export interface ProjectSaveResult {
  ok: boolean;
  errors: string[];
  savedAt: number;
  flushed: FlushResult;
}

export type ProjectSaveReason = 'manual' | 'shortcut' | 'switch' | 'close' | 'unload' | 'visibility';

export interface ProjectSaveTask {
  id: string;
  label: string;
  flush: () => Promise<boolean>;
}

const tasks = new Map<string, ProjectSaveTask>();
const listeners = new Set<(state: ProjectSaveState) => void>();
let state: ProjectSaveState = { status: 'idle', lastSavedAt: 0, error: '' };
let inflight: Promise<ProjectSaveResult> | null = null;

function setState(patch: Partial<ProjectSaveState>): void {
  state = { ...state, ...patch };
  for (const listener of [...listeners]) {
    try { listener(state); } catch (err) { console.warn('[projectSave] listener failed:', err); }
  }
}

export function getProjectSaveState(): ProjectSaveState {
  return state;
}

export function subscribeProjectSaveState(listener: (state: ProjectSaveState) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * 注册一个编辑器保存任务（同 id 覆盖，组件卸载时注销）。
 * flush 返回 false 表示草稿未成功落库，保存结果必须如实失败。
 */
export function registerProjectSaveTask(id: string, label: string, flush: () => Promise<boolean>): () => void {
  const task: ProjectSaveTask = { id, label, flush };
  tasks.set(id, task);
  return () => {
    if (tasks.get(id) === task) tasks.delete(id);
  };
}

/** 当前已注册任务（测试 / 调试用） */
export function listProjectSaveTasks(): ProjectSaveTask[] {
  return [...tasks.values()];
}

async function runSave(projectPath: string | null | undefined): Promise<ProjectSaveResult> {
  const errors: string[] = [];
  // 第一步：按注册顺序保存各编辑器草稿；单个失败不阻断其它草稿与后续落盘
  for (const task of [...tasks.values()]) {
    try {
      const ok = await task.flush();
      if (ok === false) errors.push(`${task.label}保存失败，草稿已保留`);
    } catch (err) {
      errors.push(`${task.label}保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // 第二步：严格落盘工程文档队列（按工程过滤，避免误写其它工程）
  let flushed: FlushResult;
  try {
    flushed = projectPath ? await flushProject(projectPath) : await flushAll();
  } catch (err) {
    flushed = { ok: false, written: 0, errors: [err instanceof Error ? err.message : String(err)] };
  }
  for (const err of flushed.errors) errors.push(err);
  const ok = errors.length === 0;
  const savedAt = ok ? Date.now() : 0;
  setState({
    status: ok ? 'saved' : 'error',
    lastSavedAt: ok ? savedAt : state.lastSavedAt,
    error: errors[0] || '',
  });
  return { ok, errors, savedAt: ok ? savedAt : state.lastSavedAt, flushed };
}

/**
 * 保存当前工程：排空编辑器草稿 + 严格落盘待写队列。
 * 并发调用复用同一任务，避免重复保存；失败后保留待写数据供重试。
 */
export function saveActiveProject(
  projectPath?: string | null,
  _options: { reason?: ProjectSaveReason } = {},
): Promise<ProjectSaveResult> {
  if (inflight) return inflight;
  setState({ status: 'saving', error: '' });
  inflight = runSave(projectPath).finally(() => { inflight = null; });
  return inflight;
}

/** 仅用于测试：重置模块级状态 */
export function resetProjectSaveStateForTests(): void {
  tasks.clear();
  listeners.clear();
  inflight = null;
  state = { status: 'idle', lastSavedAt: 0, error: '' };
}
