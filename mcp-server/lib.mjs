// AI Video Studio 工程数据读写层（MCP 服务复用）
//
// 工程目录结构（与桌面应用完全一致）：
//   <project>/project.json          清单
//   <project>/data/*.json           业务文档（剧本/分镜/角色/道具/影棚…）
//   <project>/media/                素材（本模块绝不触碰）
//   <project>/snapshots/<id>/       快照（data/+project.json+meta.json，保留 10 份）
//
// 外部智能体通过 MCP 直接读写这些 JSON 文档，因此这里做三件事：
//   1) 路径与字段白名单校验（拒绝逃逸工程目录、拒绝未知字段）；
//   2) 原子写（tmp + rename），避免半截文件；
//   3) 破坏性操作前自动快照（与 Rust snapshots.rs 同目录同 meta 形状，
//      应用内「设置›工程设置›快照与恢复」可直接看到并还原）。
//
// 并发说明：桌面应用对文档有内存缓存 + 300ms 防抖写。外部写入与正在编辑的
// 应用同时操作同一文档时，应用后写会覆盖外部结果——README 明确提示先关闭
// 应用或避免同时编辑；快照保证任何覆盖都可回退。

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

export const SNAPSHOT_KEEP = 10;
export const MANIFEST = 'project.json';

/** 文档名 → 集合键（不同域的历史命名不一致，此处收敛） */
export const DOCS = {
  scripts: { file: 'scripts.json', listKey: 'scripts' },
  storyboards: { file: 'storyboards.json', listKey: 'scenes' },
  characters: { file: 'characters.json', listKey: 'items' },
  props: { file: 'props.json', listKey: 'props' },
  studios: { file: 'studios.json', listKey: 'items' },
  environments: { file: 'environments.json', listKey: 'items' },
  characterStates: { file: 'character_states.json', listKey: 'items' },
  costumes: { file: 'costumes.json', listKey: 'items' },
  referenceImages: { file: 'reference_images.json', listKey: 'items' },
  edits: { file: 'edits.json', listKey: 'items' },
  settings: { file: 'project_settings.json', listKey: null },
};

/** 默认工程根目录：环境变量 > 桌面应用默认位置（文档/AI-Video-Studio作品） */
export function defaultProjectsRoot() {
  if (process.env.AIVS_PROJECTS_ROOT) return process.env.AIVS_PROJECTS_ROOT;
  const home = homedir();
  const candidates = [
    join(home, 'Documents', 'AI-Video-Studio作品'),
    join(home, '文档', 'AI-Video-Studio作品'),
  ];
  return candidates.find((p) => existsSync(p)) || candidates[0];
}

/**
 * 桌面应用「开发者 API」发现文件路径。
 * 应用启动时在 <app_data>/AI-Video-Studio/dev_api.json 写入回环端口与本次随机 token。
 */
export function devApiDiscoveryPath() {
  if (process.env.AIVS_DEV_API_FILE) return process.env.AIVS_DEV_API_FILE;
  const env = process.env;
  let base;
  if (process.platform === 'win32') base = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  else if (process.platform === 'darwin') base = join(homedir(), 'Library', 'Application Support');
  else base = env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(base, 'AI-Video-Studio', 'dev_api.json');
}

/** 读取开发者 API 发现文件；应用未启动时抛出可操作错误 */
export function readDevApiInfo() {
  const file = devApiDiscoveryPath();
  if (!existsSync(file)) {
    throw new Error(`开发者 API 未启用：找不到 ${file}（请先启动 AI Video Studio 桌面端）`);
  }
  let info;
  try {
    info = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`开发者 API 发现文件损坏：${file}（${e.message}）`);
  }
  if (!info?.port || !info?.token) throw new Error(`发现文件缺少 port/token：${file}`);
  return { ...info, file };
}

/**
 * 调用桌面应用开发者接口。应用未启动/连接失败时返回 null（供工具回退离线直写）；
 * 超时抛错；HTTP 非 2xx 仍返回 { ok:false, status, data } 由调用方决定如何报错。
 */
export async function tryDevApi(method, path, body, timeoutMs = 30000) {
  let info;
  try {
    info = readDevApiInfo();
  } catch {
    return null;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${info.token}`,
      },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text.slice(0, 4000); }
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error(`开发者接口超时（${timeoutMs}ms）：${path}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 要求桌面应用在线：离线直接抛出可操作错误 */
export async function callDevApi(method, path, body, timeoutMs = 30000) {
  const out = await tryDevApi(method, path, body, timeoutMs);
  if (!out) {
    throw new Error(`需要 AI Video Studio 桌面端在线才能执行该操作（${path}）`);
  }
  return out;
}

/** 工程目录校验：必须是含 project.json 的目录；返回规范绝对路径 */
export function assertProjectDir(projectPath) {
  if (!projectPath || typeof projectPath !== 'string') throw new Error('缺少 projectPath');
  const dir = resolve(projectPath);
  const manifest = join(dir, MANIFEST);
  if (!existsSync(manifest)) throw new Error(`不是有效的工程目录（缺少 ${MANIFEST}）：${dir}`);
  return dir;
}

export function readManifest(projectPath) {
  const dir = assertProjectDir(projectPath);
  return JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'));
}

export function writeManifest(projectPath, manifest) {
  const dir = assertProjectDir(projectPath);
  const next = { ...manifest, updated_at: new Date().toISOString() };
  atomicWriteJson(join(dir, MANIFEST), next);
  return next;
}

/** 读取业务文档；不存在返回 fallback（默认按集合形状给空骨架） */
export function readDoc(projectPath, docName, fallback) {
  const dir = assertProjectDir(projectPath);
  const meta = DOCS[docName];
  if (!meta) throw new Error(`未知文档：${docName}`);
  const file = join(dir, 'data', meta.file);
  if (!existsSync(file)) {
    if (fallback !== undefined) return fallback;
    return meta.listKey ? { nextId: 1, [meta.listKey]: [] } : {};
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`文档解析失败 ${meta.file}：${e.message}`);
  }
}

/** 原子写业务文档：tmp + rename，确保读者永远不会看到半截 JSON */
export function writeDoc(projectPath, docName, data) {
  const dir = assertProjectDir(projectPath);
  const meta = DOCS[docName];
  if (!meta) throw new Error(`未知文档：${docName}`);
  atomicWriteJson(join(dir, 'data', meta.file), data);
  return data;
}

export function atomicWriteJson(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, JSON.stringify(data), 'utf8');
  renameSync(tmp, file);
}

/** 列表通用：返回 {nextId, listKey, items} */
export function readCollection(projectPath, docName) {
  const doc = readDoc(projectPath, docName);
  const key = DOCS[docName].listKey;
  return { doc, key, items: Array.isArray(doc[key]) ? doc[key] : [] };
}

export function writeCollection(projectPath, docName, doc) {
  return writeDoc(projectPath, docName, doc);
}

export function nextIdOf(doc, key) {
  const ids = (Array.isArray(doc[key]) ? doc[key] : []).map((x) => Number(x?.id) || 0);
  return Math.max(Number(doc.nextId) || 1, ...ids.map((n) => n + 1), 1);
}

/** 列出工程根目录下所有有效工程（含清单信息），按 updated_at 倒序 */
export function listProjects(root = defaultProjectsRoot()) {
  if (!existsSync(root)) return [];
  const out = [];
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      const manifestPath = join(dir, MANIFEST);
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      out.push({
        name: manifest.name || name,
        path: dir,
        id: manifest.id,
        project_type: manifest.project_type,
        updated_at: manifest.updated_at,
      });
    } catch {
      // 坏目录/坏清单跳过，不让单个工程影响整体列表
    }
  }
  return out.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

/** 工程摘要：清单 + 各集合数量 + 快照数 */
export function projectSummary(projectPath) {
  const dir = assertProjectDir(projectPath);
  const manifest = readManifest(dir);
  const count = (docName) => {
    try {
      return readCollection(dir, docName).items.length;
    } catch {
      return 0;
    }
  };
  return {
    ...manifest,
    path: dir,
    counts: {
      scripts: count('scripts'),
      scenes: count('storyboards'),
      characters: count('characters'),
      character_states: count('characterStates'),
      props: count('props'),
      studios: count('studios'),
      environments: count('environments'),
      snapshots: listSnapshots(dir).length,
    },
  };
}

// ── 快照（与 Rust snapshots.rs 同布局，供应用内恢复 UI 识别） ───────────

function snapshotRoot(projectPath) {
  return join(assertProjectDir(projectPath), 'snapshots');
}

/** 创建快照：复制 data/*.json + project.json，写 meta.json，保留最近 10 份 */
export function createSnapshot(projectPath, label = '外部智能体', trigger = 'agent', keep = SNAPSHOT_KEEP) {
  const dir = assertProjectDir(projectPath);
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14); // YYYYMMDDhhmmss
  const id = `${formatStamp(now)}-${randomUUID().slice(0, 8)}`;
  const snapDir = join(snapshotRoot(dir), id);
  mkdirSync(join(snapDir, 'data'), { recursive: true });
  const dataDir = join(dir, 'data');
  if (existsSync(dataDir)) {
    for (const f of readdirSync(dataDir)) {
      if (!f.endsWith('.json')) continue;
      writeFileSync(join(snapDir, 'data', f), readFileSync(join(dataDir, f)));
    }
  }
  const manifest = join(dir, MANIFEST);
  if (existsSync(manifest)) writeFileSync(join(snapDir, MANIFEST), readFileSync(manifest));
  writeFileSync(join(snapDir, 'meta.json'), JSON.stringify({
    id,
    created_at: now.toISOString(),
    label,
    trigger,
    source: 'mcp',
    _stamp: stamp,
  }));
  pruneSnapshots(dir, keep);
  return { id, created_at: now.toISOString(), label, trigger };
}

function formatStamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function pruneSnapshots(projectPath, keep) {
  const root = snapshotRoot(projectPath);
  if (!existsSync(root)) return;
  const dirs = readdirSync(root).filter((n) => existsSync(join(root, n, 'meta.json')));
  dirs.sort().reverse();
  for (const stale of dirs.slice(Math.max(keep, 1))) {
    rmSync(join(root, stale), { recursive: true, force: true });
  }
}

export function listSnapshots(projectPath) {
  const root = snapshotRoot(projectPath);
  if (!existsSync(root)) return [];
  const out = [];
  for (const name of readdirSync(root)) {
    const metaPath = join(root, name, 'meta.json');
    if (!existsSync(metaPath)) continue;
    try {
      out.push(JSON.parse(readFileSync(metaPath, 'utf8')));
    } catch {
      // 跳过坏 meta
    }
  }
  return out.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

/** 校验 id 属于工程数据（防跨工程误操作） */
export function findById(items, id, what = '记录') {
  const target = items.find((x) => Number(x?.id) === Number(id));
  if (!target) throw new Error(`找不到${what} id=${id}`);
  return target;
}

/** 白名单合并字段：拒绝未知字段与原型污染键 */
export function pickFields(patch, allowed) {
  const out = {};
  for (const key of allowed) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, key)) out[key] = patch[key];
  }
  for (const key of Object.keys(patch || {})) {
    if (!allowed.includes(key)) throw new Error(`不允许写入字段：${key}（允许：${allowed.join(', ')}）`);
    if (key === '__proto__' || key === 'constructor') throw new Error('非法字段');
  }
  return out;
}

/** 分镜场景默认形状（与 storyboards.json 既有记录一致） */
export function newScene({ id, index, description = '', duration = 5 }) {
  return {
    id,
    index,
    _scope: null,
    prompt_template: '',
    description,
    is_locked: false,
    linkedCharacters: [],
    linkedScenes: [],
    variables: {
      dialogue: '',
      duration,
      characters: [],
      props: [],
      location: '',
      shotType: '中景',
      emotion: '',
      dialogues: [],
    },
  };
}

/** 校验路径位于工程目录内（media 等绝对路径只允许读引用，不允许写入） */
export function assertInsideProject(projectPath, candidate) {
  const dir = assertProjectDir(projectPath);
  const abs = resolve(dir, candidate);
  if (abs !== dir && !abs.startsWith(dir + sep)) throw new Error('路径越界：拒绝访问工程目录之外的文件');
  return abs;
}

/** 台词数组清洗：一行一个说话人（与智能体 update_scene_dialogues 同口径） */
const SPEAKER_PREFIX_RE = /(^|[\s。！？；，、”""])\s*[\u4e00-\u9fa5A-Za-z0-9·_]{1,6}(?:[（(][^）)\n]{0,12}[)）])?\s*[:：]/;

export function cleanDialogues(input) {
  if (!Array.isArray(input)) throw new Error('dialogues 必须是数组');
  return input.map((d) => {
    if (!d || typeof d !== 'object') throw new Error('dialogues 项必须是对象');
    const line = String(d.line || '').replace(/\s+/g, ' ').trim();
    if (!line) throw new Error('台词 line 不能为空');
    // 只拦句首/句读后的「名字：」前缀；正文中间的冒号（他转过身来告诉我：…）是正常标点
    if (SPEAKER_PREFIX_RE.test(line)) throw new Error('line 内不得再带「某某：」前缀，说话人只放 character');
    const character = String(d.character || '').trim();
    return character ? { character, line } : { line };
  });
}

// ==================== 初始状态变种与属性变量 ====================

/** 属性变量归一：数组 / JSON 字符串都接受，落库统一为 JSON 字符串（与应用一致） */
export function cleanCustomAttributes(input) {
  if (input == null || input === '') return '[]';
  let list = input;
  if (typeof input === 'string') {
    try { list = JSON.parse(input); } catch { throw new Error('custom_attributes 必须是数组或 JSON 字符串'); }
  }
  if (!Array.isArray(list)) throw new Error('custom_attributes 必须是数组');
  const out = list.map((item) => {
    if (typeof item === 'string') return { key: item.trim(), value: '' };
    if (!item || typeof item !== 'object') throw new Error('custom_attributes 的每一项必须是 {key,value}');
    return { key: String(item.key ?? '').trim(), value: String(item.value ?? '').trim() };
  }).filter((item) => item.key || item.value);
  return JSON.stringify(out);
}

/** JSON 字符串字段（tags/custom_attributes）输出时还原为数组，便于外部智能体直接消费 */
export function publicState(state) {
  const out = { ...state };
  for (const key of ['tags', 'custom_attributes']) {
    if (typeof out[key] === 'string') {
      try { out[key] = JSON.parse(out[key] || '[]'); } catch { /* 保留原值 */ }
    }
  }
  return out;
}

/** 角色的初始状态三视图是否齐备（初始状态变种的前置条件，与应用一致） */
export function baseStateReady(state, characterId) {
  return Boolean(
    state
    && Number(state.character_id) === Number(characterId)
    && state.is_base_model
    && state.front_view_url && state.side_view_url && state.back_view_url,
  );
}