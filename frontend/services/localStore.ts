// 统一本地数据访问层（localStore）
//
// 桌面离线模式下，工程的剧本 / 分镜 / 道具 / 生成任务等数据以「文档」形式
// 存放在 .jzp 工程目录的 data/ 下（每个文档一个 JSON 文件）。
// 底层复用 localApi 的 saveProjectData / loadProjectData（Rust 原子写 + 浏览器 localStorage 降级），
// 本层在其上叠加：内存缓存、写合并防抖、并发读去重、失效刷新。
//
// 键：工程绝对路径 projectPath。业务侧多以 Project.id 引用，故提供 resolveLocalPath(id) 适配。

import { loadProjectData, saveProjectData, isTauri } from './localApi';
import { fetchLocalProjects, isLocalProjectId } from './projects';

/** 本工程数据文档名（对应 data/ 下的文件名） */
export const LOCAL_DOCS = {
  scripts: 'scripts.json',
  storyboards: 'storyboards.json',
  props: 'props.json',
  projectMeta: 'project.meta.json',
  generationTasks: 'generation_tasks.json',
  aiSessions: 'ai_sessions.json',
  aiModelSelection: 'ai_model_selection.json',
  // 资产域文档（桌面本地化）
  characters: 'characters.json',
  characterStates: 'character_states.json',
  tagGroups: 'tag_groups.json',
  scenes: 'scenes.json',
  sceneElements: 'scene_elements.json',
  studios: 'studios.json',
  studioStates: 'studio_states.json',
  environments: 'environments.json',
  environmentVariants: 'environment_variants.json',
  buildings: 'buildings.json',
  costumes: 'costumes.json',
  referenceImages: 'reference_images.json',
  novels: 'novels.json',
  projectCover: 'project_cover.json',
  projectWorkspace: 'project_workspace.json',
  resourceCategories: 'resource_categories.json',
  userProfiles: 'user_profiles.json',
  uploadTasks: 'upload_tasks.json',
  /** 工程生成参数（图片/视频分辨率与比例，设置页·工程设置） */
  projectSettings: 'project_settings.json',
  /** 智能体工程记忆（仅本工程调用；用户记忆在应用级 localStorage） */
  agentMemory: 'agent_memory.json',
} as const;

export type LocalDocName = keyof typeof LOCAL_DOCS;

const WRITE_DEBOUNCE_MS = 300;

export interface FlushResult {
  ok: boolean;
  written: number;
  errors: string[];
}

interface PendingWrite {
  projectPath: string;
  file: string;
  data: unknown;
  version: number;
  timer?: ReturnType<typeof setTimeout>;
}

// projectPath -> doc -> parsed value
const cache = new Map<string, Map<string, unknown>>();
// projectPath::doc -> in-flight read promise（并发读去重）
const inflightReads = new Map<string, Promise<unknown>>();
// 每文档同时只保留最新一个待写快照（防抖合并）；在途落盘期间的新写入排到下一轮
const pendingWrites = new Map<string, PendingWrite>();
// 每文档一条串行落盘链：旧快照晚完成也不会覆盖新快照
const inflightWrites = new Map<string, Promise<number>>();
const pendingListeners = new Set<() => void>();
let writeVersion = 0;

function key(projectPath: string, file: string): string {
  return `${projectPath}::${file}`;
}

function cacheGet(projectPath: string, file: string): { hit: boolean; value?: unknown } {
  const docs = cache.get(projectPath);
  if (docs && docs.has(file)) return { hit: true, value: docs.get(file) };
  return { hit: false };
}

function cacheSet(projectPath: string, file: string, value: unknown): void {
  let docs = cache.get(projectPath);
  if (!docs) {
    docs = new Map();
    cache.set(projectPath, docs);
  }
  docs.set(file, value);
}

function notifyPending(): void {
  for (const listener of [...pendingListeners]) {
    try { listener(); } catch (err) { console.warn('[localStore] pending listener failed:', err); }
  }
}

/** 排空单个文档的待写快照；若落盘期间又有新版本则继续写最新版本。 */
async function drainKey(k: string): Promise<number> {
  let written = 0;
  while (true) {
    const entry = pendingWrites.get(k);
    if (!entry) return written;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    const version = entry.version;
    try {
      await saveProjectData(entry.projectPath, entry.file, JSON.stringify(entry.data));
      written += 1;
      const latest = pendingWrites.get(k);
      if (latest && latest.version === version) {
        pendingWrites.delete(k);
        notifyPending();
      }
    } catch (err) {
      // 失败时保留最新快照供重试；不自动无限重试，交给下一次写入或显式保存。
      const latest = pendingWrites.get(k);
      if (latest?.timer) {
        clearTimeout(latest.timer);
        latest.timer = undefined;
      }
      console.error('[localStore] 落盘失败', entry.file, err);
      notifyPending();
      throw err;
    }
  }
}

function commitKey(k: string): Promise<number> {
  const running = inflightWrites.get(k);
  if (running) {
    // 已有落盘在途：排在它后面再检查一次，保证调用方等到最新版本落盘
    const next = running.catch(() => 0).then(() => drainKey(k));
    const tracked = next.finally(() => {
      if (inflightWrites.get(k) === tracked) inflightWrites.delete(k);
    });
    inflightWrites.set(k, tracked);
    return tracked;
  }
  const tracked = drainKey(k).finally(() => {
    if (inflightWrites.get(k) === tracked) inflightWrites.delete(k);
  });
  inflightWrites.set(k, tracked);
  return tracked;
}

async function flushWhere(select: (entry: PendingWrite) => boolean): Promise<FlushResult> {
  const failed = new Map<string, string>();
  let written = 0;
  // 落盘期间可能有新写入（如子编辑器二次排空）：最多补扫几轮直到范围清空
  for (let pass = 0; pass < 4; pass++) {
    const keys = [...pendingWrites.entries()]
      .filter(([k, entry]) => select(entry) && !failed.has(k))
      .map(([k]) => k);
    if (keys.length === 0) break;
    let passWrote = 0;
    await Promise.all(keys.map(async (k) => {
      try {
        const n = await commitKey(k);
        written += n;
        passWrote += n;
      } catch (err) {
        const file = pendingWrites.get(k)?.file || k;
        failed.set(k, `${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }));
    if (![...pendingWrites.entries()].some(([k, entry]) => select(entry) && !failed.has(k))) break;
    if (pass > 0 && passWrote === 0) break;
  }
  const errors = [...failed.values()];
  const remaining = [...pendingWrites.entries()].filter(([k, entry]) => select(entry) && !failed.has(k));
  if (remaining.length > 0) errors.push(`仍有 ${remaining.length} 个文档未完成落盘`);
  return { ok: errors.length === 0, written, errors };
}

/**
 * 读取工程文档；不存在或解析失败时返回 fallback（并写入缓存，避免重复读盘）。
 */
export async function readDoc<T>(projectPath: string, doc: LocalDocName, fallback: T): Promise<T> {
  const file = LOCAL_DOCS[doc];
  const cached = cacheGet(projectPath, file);
  if (cached.hit) return cached.value as T;

  const k = key(projectPath, file);
  const running = inflightReads.get(k);
  if (running) return running as Promise<T>;

  const p = (async (): Promise<T> => {
    try {
      const raw = await loadProjectData(projectPath, file);
      const value = raw ? (JSON.parse(raw) as T) : fallback;
      cacheSet(projectPath, file, value);
      return value;
    } catch (err) {
      console.warn('[localStore] 读取文档失败，使用默认值', file, err);
      cacheSet(projectPath, file, fallback);
      return fallback;
    } finally {
      inflightReads.delete(k);
    }
  })();

  inflightReads.set(k, p);
  return p;
}

/**
 * 写入工程文档（内存缓存即时更新 + 300ms 防抖合并落盘）。
 * 同一文档在防抖窗口内的多次写只保留最后一次；在途落盘期间的新写入串行排到下一轮。
 */
export function writeDoc<T>(projectPath: string, doc: LocalDocName, data: T): void {
  const file = LOCAL_DOCS[doc];
  cacheSet(projectPath, file, data);
  const k = key(projectPath, file);
  const existing = pendingWrites.get(k);
  if (existing?.timer) clearTimeout(existing.timer);
  const entry: PendingWrite = { projectPath, file, data, version: ++writeVersion };
  entry.timer = setTimeout(() => {
    const current = pendingWrites.get(k);
    if (current === entry) current.timer = undefined;
    void commitKey(k).catch(() => {});
  }, WRITE_DEBOUNCE_MS);
  pendingWrites.set(k, entry);
  notifyPending();
}

/** 强制落盘所有待写文档（退出/切工程/手动保存前调用），严格返回失败详情 */
export async function flushAll(): Promise<FlushResult> {
  return flushWhere(() => true);
}

/** 只落盘指定工程的待写文档（切换/关闭工程时使用，避免误写其它工程） */
export async function flushProject(projectPath: string): Promise<FlushResult> {
  return flushWhere((entry) => entry.projectPath === projectPath);
}

/** 浏览器形态下的同步兜底落盘（pagehide/beforeunload 无法等待异步 Promise） */
export function flushBrowserPendingSync(): number {
  if (isTauri()) return 0;
  let written = 0;
  for (const [k, entry] of [...pendingWrites.entries()]) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    try {
      localStorage.setItem(`local_project_data:${entry.projectPath}:${entry.file}`, JSON.stringify(entry.data));
      const current = pendingWrites.get(k);
      if (current && current.version === entry.version) pendingWrites.delete(k);
      written += 1;
    } catch (err) {
      console.warn('[localStore] 浏览器同步落盘失败', entry.file, err);
    }
  }
  if (written > 0) notifyPending();
  return written;
}

/** 是否存在尚未落盘的数据（可按工程过滤） */
export function hasPendingWrites(projectPath?: string | null): boolean {
  return getPendingWriteCount(projectPath) > 0;
}

export function getPendingWriteCount(projectPath?: string | null): number {
  if (!projectPath) return pendingWrites.size;
  let count = 0;
  for (const entry of pendingWrites.values()) {
    if (entry.projectPath === projectPath) count += 1;
  }
  return count;
}

/** 订阅待写队列变化（顶部保存状态/未保存圆点） */
export function subscribePendingChanges(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}

/**
 * 失效某工程的全部内存缓存与待写文档（快照恢复后调用）。
 * 清掉防抖定时器，避免恢复前的旧数据在恢复后落盘覆盖还原结果；
 * 调用方随后应重载窗口，让视图从恢复后的文档重建。
 */
export function invalidateProjectCache(projectPath: string): void {
  cache.delete(projectPath);
  let removed = false;
  for (const [k, pending] of [...pendingWrites.entries()]) {
    if (pending.projectPath === projectPath) {
      if (pending.timer) clearTimeout(pending.timer);
      pendingWrites.delete(k);
      removed = true;
    }
  }
  if (removed) notifyPending();
}
// ==================== project id → path 适配 ====================

// id -> path 解析缓存（含 null 结果，避免重复扫描注册表）
const pathByProjectId = new Map<number, string | null>();

/** 解析本地工程 id 对应的工程文件夹绝对路径；非本地工程返回 null。 */
export async function resolveLocalPath(projectId: number | string | null | undefined): Promise<string | null> {
  if (projectId === null || projectId === undefined) return null;
  const id = typeof projectId === 'string' ? Number(projectId) : projectId;
  if (!Number.isFinite(id) || !isLocalProjectId(id)) return null;
  if (pathByProjectId.has(id)) return pathByProjectId.get(id) ?? null;
  try {
    const locals = await fetchLocalProjects();
    const hit = locals.find((p) => p.id === id);
    const path = hit?.local_path ?? null;
    pathByProjectId.set(id, path);
    return path;
  } catch (err) {
    console.warn('[localStore] 解析本地工程路径失败', id, err);
    return null;
  }
}
/** 反查工程绝对路径对应的本地工程 id；未解析过返回 null（供写入归属校验使用）。 */
export function projectIdForPath(projectPath: string | null | undefined): number | null {
  if (!projectPath) return null;
  if (activeProjectPath === projectPath && activeProjectId !== null) return activeProjectId;
  for (const [id, p] of pathByProjectId) {
    if (p === projectPath) return id;
  }
  return null;
}

// ==================== 当前活动工程 ====================
// 离线桌面为"单活动工程"模型：路由拦截器据此确定未显式携带 projectId 的请求归属。
let activeProjectPath: string | null = null;
let activeProjectId: number | null = null;

/** 设置当前打开的本地工程（Workbench 切换工程时调用）。传入 Project 形状即可。 */
export function setActiveProject(project: { id?: number; local_path?: string } | null): void {
  if (project && project.local_path) {
    activeProjectPath = project.local_path;
    activeProjectId = typeof project.id === 'number' ? project.id : null;
    if (activeProjectId !== null) pathByProjectId.set(activeProjectId, activeProjectPath);
  } else {
    activeProjectPath = null;
    activeProjectId = null;
  }
}

export function getActiveProjectPath(): string | null {
  return activeProjectPath;
}

export function getActiveProjectId(): number | null {
  return activeProjectId;
}

/** 读取某工程 id 的文档；非本地工程或未找到路径时返回 fallback。 */
export async function readProjectDoc<T>(projectId: number, doc: LocalDocName, fallback: T): Promise<T> {
  const path = await resolveLocalPath(projectId);
  if (!path) return fallback;
  return readDoc(path, doc, fallback);
}

/** 写入某工程 id 的文档；非本地工程时静默忽略。返回是否已受理。 */
export async function writeProjectDoc<T>(projectId: number, doc: LocalDocName, data: T): Promise<boolean> {
  const path = await resolveLocalPath(projectId);
  if (!path) return false;
  writeDoc(path, doc, data);
  return true;
}
