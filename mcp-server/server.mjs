#!/usr/bin/env node
// AI Video Studio · MCP 服务器（stdio）
//
// 把本地工程的业务数据（剧本/分镜/角色/道具/影棚/快照）以 Model Context Protocol
// 工具开放给任意外部智能体（Claude Desktop / Cursor / Cline / 自研 Agent）。
//
// 设计要点：
//  - 直读写工程目录内的 data/*.json + project.json（与桌面应用同一份数据）；
//  - 所有写入走原子替换；删除类工具要求 confirm=true 且执行前自动打快照
//    （快照布局与 Rust snapshots.rs 一致，应用内「快照与恢复」可直接还原）；
//  - 字段白名单收敛可写面，路径校验拒绝越界；media/ 只读引用不落盘。
//
// 启动：node server.mjs（或 npx aivs-mcp）；工程根可用 AIVS_PROJECTS_ROOT 覆盖。

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  DOCS,
  createSnapshot,
  defaultProjectsRoot,
  listProjects,
  listSnapshots,
  newScene,
  nextIdOf,
  pickFields,
  projectSummary,
  readCollection,
  readDoc,
  readManifest,
  readDevApiInfo,
  tryDevApi,
  callDevApi,
  cleanDialogues,
  cleanCustomAttributes,
  publicState,
  baseStateReady,
  findById,
  writeCollection,
  writeDoc,
  writeManifest,
} from './lib.mjs';

const SCENE_TOP_FIELDS = ['description', 'prompt_template', 'video_prompt', 'first_frame_prompt', 'last_frame_prompt', 'negative_prompt', 'spatial_description', 'is_locked'];
const SCENE_VAR_FIELDS = ['duration', 'location', 'shotType', 'emotion', 'dialogue', 'voiceover', 'characters', 'props', 'hasAction', 'startFrame', 'endFrame', 'cameraMovement', 'endState'];
const CHARACTER_FIELDS = ['name', 'description', 'appearance', 'base_appearance', 'personality', 'gender', 'tags'];
const SCRIPT_FIELDS = ['title', 'content'];
const STATE_TEXT_FIELDS = ['name', 'description', 'appearance', 'personality', 'outfit', 'age_stage', 'hairstyle', 'accessories', 'body_elements', 'held_props', 'expression', 'pose', 'lighting', 'time_of_day', 'weather', 'prompt_extra'];
const STATE_FIELDS = [...STATE_TEXT_FIELDS, 'state_category', 'tags', 'custom_attributes'];

const server = new McpServer(
  { name: 'aivs-mcp', version: '1.1.0' },
  {
    instructions:
      'AI Video Studio 本地工程读写服务。先 list_projects 找工程，再 project_summary 看结构；'
      + '分镜支持台词/旁白与首尾帧/视频提示词，角色支持初始状态与初始状态变种（含自定义属性变量）。'
      + '删除分镜/角色/初始状态变种需 confirm=true，系统会先自动打工程快照（保留最近 10 份）。'
      + '桌面应用打开同一工程时避免同时编辑，应用后写可能覆盖外部结果（快照可回退）。'
      + '桌面应用在线时用 call_api 可触发剧本生成/分镜拆分/出图/出视频等付费生成能力（自动读取本机端口与 token）。'
      + '剪辑拼接：create_edit 按分镜/素材拼时间线并裁剪 → preview_edit 在应用内预览 → export_edit 用原生 ffmpeg 导出成片。',
  },
);

const json = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (e) => ({ content: [{ type: 'text', text: `错误：${e?.message || e}` }], isError: true });
const wrap = (fn) => async (args) => {
  try {
    return json(await fn(args));
  } catch (e) {
    return fail(e);
  }
};

const projectPathArg = z.string().min(1).describe('工程目录绝对路径（含 project.json 的那个文件夹）');

// ── 工程 ─────────────────────────────────────────────────────────────

server.tool('list_projects', '列出本地工程（默认扫描 文档/AI-Video-Studio作品，可用 AIVS_PROJECTS_ROOT 覆盖）', {
  root: z.string().optional().describe('自定义工程根目录；缺省用 AIVS_PROJECTS_ROOT 或系统默认位置'),
}, wrap(({ root }) => ({ root: root || defaultProjectsRoot(), projects: listProjects(root || defaultProjectsRoot()) })));

server.tool('project_summary', '读取工程清单与各集合数量（剧本/分镜/角色/初始状态变种/道具/影棚/快照）', {
  projectPath: projectPathArg,
}, wrap(({ projectPath }) => projectSummary(projectPath)));

server.tool(
  'call_api',
  '调用桌面应用的开发者接口（需应用在线）。path 仅支持 /api/* 与 /__aivs__/*；'
  + 'GET 可用 /__aivs__/capabilities 查看全部能力；生成类接口返回 jobId 后用 GET /api/workflows/{jobId} 轮询。',
  {
    method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']).optional().describe('默认 GET'),
    path: z.string().min(1).describe('例：/__aivs__/project/active 或 /api/storyboards/project/2611584448/standalone?episode=1'),
    body: z.any().optional().describe('JSON 请求体（GET 可省略）'),
    timeoutMs: z.number().int().min(1000).max(900000).optional().describe('超时毫秒，默认 180000'),
  },
  wrap(async ({ method = 'GET', path, body, timeoutMs = 180000 }) => {
    if (!path.startsWith('/api/') && !path.startsWith('/__aivs__/')) {
      throw new Error('path 仅支持 /api/* 与 /__aivs__/*');
    }
    const info = readDevApiInfo();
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
      throw new Error(`开发者接口不可用：${e?.message || e}（应用是否已启动？发现文件：${info.file}）`);
    } finally {
      clearTimeout(timer);
    }
  }),
);

server.tool('update_project_meta', '更新工程名称/描述（可空字符串表示清空描述）', {
  projectPath: projectPathArg,
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
}, wrap(({ projectPath, name, description }) => {
  const manifest = readManifest(projectPath);
  const patch = {};
  if (name !== undefined) patch.name = name;
  if (description !== undefined) patch.description = description;
  if (Object.keys(patch).length === 0) throw new Error('没有要更新的字段');
  return writeManifest(projectPath, { ...manifest, ...patch });
}));

// ── 分镜（storyboards.json）──────────────────────────────────────────

server.tool('list_scenes', '列出分镜（id/index/描述/台词与旁白摘要/出场角色/生成状态），支持分页', {
  projectPath: projectPathArg,
  offset: z.number().int().min(0).optional().default(0),
  limit: z.number().int().min(1).max(200).optional().default(50),
}, wrap(({ projectPath, offset, limit }) => {
  const { items } = readCollection(projectPath, 'storyboards');
  const rows = items.slice(offset, offset + limit).map((s) => {
    const vars = s.variables || {};
    return {
      id: s.id,
      index: s.index,
      description: String(s.description || s.prompt_template || '').slice(0, 120),
      dialogue: String(vars.dialogue || '').slice(0, 120),
      dialogues: Array.isArray(vars.dialogues) ? vars.dialogues.length : 0,
      voiceover: String(vars.voiceover || '').slice(0, 120),
      characters: Array.isArray(vars.characters) ? vars.characters : [],
      location: vars.location || '',
      shotType: vars.shotType || '',
      hasAction: vars.hasAction === true,
      duration: vars.duration ?? null,
      hasFrame: Boolean(s.first_frame_url || s.first_frame_prompt),
      hasVideo: Boolean(s.video_url || s.video_prompt),
      generated: Boolean(s.first_frame_url || s.video_url || vars.video_url),
    };
  });
  return { total: items.length, offset, limit, scenes: rows };
}));

server.tool('read_scene', '读取单个分镜完整记录', {
  projectPath: projectPathArg,
  sceneId: z.number().int(),
}, wrap(({ projectPath, sceneId }) => {
  const { items } = readCollection(projectPath, 'storyboards');
  return findById(items, sceneId, '分镜');
}));

server.tool('create_scene', '在末尾新建分镜（画面描述/时长/出场角色/地点/景别/首尾帧与视频提示词/旁白）', {
  projectPath: projectPathArg,
  description: z.string().optional().default(''),
  duration: z.number().min(1).max(600).optional().default(5),
  characters: z.array(z.string()).optional().describe('出场角色名（须与角色库名称一致）'),
  props: z.array(z.string()).optional().describe('该分镜使用的道具名'),
  location: z.string().optional(),
  shotType: z.string().optional().describe('景别，如 远景/全景/中景/近景/特写'),
  voiceover: z.string().optional().describe('旁白/画外音（没有则留空）'),
  prompt_template: z.string().optional().describe('出图用画面提示词（缺省用 description）'),
  first_frame_prompt: z.string().optional(),
  last_frame_prompt: z.string().optional(),
  video_prompt: z.string().optional(),
  hasAction: z.boolean().optional().describe('是否为运动分镜（有首尾帧/运镜）'),
}, wrap(({ projectPath, description, duration, characters, props, location, shotType, voiceover,
  prompt_template, first_frame_prompt, last_frame_prompt, video_prompt, hasAction }) => {
  const { doc, key, items } = readCollection(projectPath, 'storyboards');
  const id = nextIdOf(doc, key);
  const scene = newScene({ id, index: items.length, description, duration });
  if (characters) scene.variables.characters = characters;
  if (props) scene.variables.props = props;
  if (location !== undefined) scene.variables.location = location;
  if (shotType !== undefined) scene.variables.shotType = shotType;
  if (voiceover !== undefined) scene.variables.voiceover = voiceover;
  if (hasAction !== undefined) scene.variables.hasAction = hasAction;
  if (prompt_template !== undefined) scene.prompt_template = prompt_template;
  if (first_frame_prompt !== undefined) scene.first_frame_prompt = first_frame_prompt;
  if (last_frame_prompt !== undefined) scene.last_frame_prompt = last_frame_prompt;
  if (video_prompt !== undefined) scene.video_prompt = video_prompt;
  doc[key] = [...items, scene];
  doc.nextId = id + 1;
  writeCollection(projectPath, 'storyboards', doc);
  return { ok: true, scene };
}));

server.tool('update_scene', '更新分镜字段（描述/出图·首帧·尾帧·视频提示词/时长/地点/景别/情绪/旁白/出场角色道具；结构化台词请用 update_scene_dialogues）', {
  projectPath: projectPathArg,
  sceneId: z.number().int(),
  patch: z.object({
    description: z.string().optional(),
    prompt_template: z.string().optional(),
    video_prompt: z.string().optional(),
    first_frame_prompt: z.string().optional(),
    last_frame_prompt: z.string().optional(),
    negative_prompt: z.string().optional(),
    spatial_description: z.string().optional(),
    is_locked: z.boolean().optional(),
    duration: z.number().min(1).max(600).optional(),
    location: z.string().optional(),
    shotType: z.string().optional(),
    emotion: z.string().optional(),
    dialogue: z.string().optional().describe('扁平台词文本（推荐改用 update_scene_dialogues 写结构化台词）'),
    voiceover: z.string().optional().describe('旁白/画外音原文'),
    characters: z.array(z.string()).optional(),
    props: z.array(z.string()).optional(),
    hasAction: z.boolean().optional(),
    startFrame: z.string().optional().describe('首帧画面描述'),
    endFrame: z.string().optional().describe('尾帧画面描述'),
    cameraMovement: z.string().optional(),
    endState: z.string().optional(),
  }),
}, wrap(({ projectPath, sceneId, patch }) => {
  const { doc, key, items } = readCollection(projectPath, 'storyboards');
  const scene = findById(items, sceneId, '分镜');
  // 顶层字段与 variables 字段分开白名单校验（合并成允许集合，未知键直接拒绝）
  const allowedAll = [...SCENE_TOP_FIELDS, ...SCENE_VAR_FIELDS];
  const top = {};
  const vars = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!allowedAll.includes(k)) throw new Error(`不允许写入字段：${k}（允许：${allowedAll.join(', ')}）`);
    if (SCENE_TOP_FIELDS.includes(k)) top[k] = v;
    else vars[k] = v;
  }
  const next = { ...scene, ...top, variables: { ...(scene.variables || {}), ...vars } };
  doc[key] = items.map((s) => (s.id === scene.id ? next : s));
  writeCollection(projectPath, 'storyboards', doc);
  return { ok: true, scene: next };
}));

server.tool('update_scene_dialogues', '更新分镜台词（一行一个说话人：character 只放名字，line 内不得带「某某：」前缀）', {
  projectPath: projectPathArg,
  sceneId: z.number().int(),
  dialogues: z.array(z.object({ character: z.string().optional(), line: z.string().min(1) })),
}, wrap(({ projectPath, sceneId, dialogues }) => {
  const { doc, key, items } = readCollection(projectPath, 'storyboards');
  const scene = findById(items, sceneId, '分镜');
  const cleaned = cleanDialogues(dialogues);
  // 扁平文本仅供旧字段/摘要消费，结构化台词以 dialogues 为准（与应用保存口径一致）
  const flat = cleaned.map((d) => (d.character ? `${d.character}：${d.line}` : d.line)).join(' ');
  const next = { ...scene, variables: { ...(scene.variables || {}), dialogues: cleaned, dialogue: flat } };
  doc[key] = items.map((s) => (s.id === scene.id ? next : s));
  writeCollection(projectPath, 'storyboards', doc);
  return { ok: true, sceneId, count: cleaned.length, dialogues: cleaned };
}));

server.tool('delete_scene', '删除分镜（破坏性：必须 confirm=true；执行前自动打工程快照）', {
  projectPath: projectPathArg,
  sceneId: z.number().int(),
  confirm: z.boolean().describe('必须显式传 true 才会执行'),
}, wrap(({ projectPath, sceneId, confirm }) => {
  if (confirm !== true) throw new Error('破坏性操作：需 confirm=true 确认');
  const { doc, key, items } = readCollection(projectPath, 'storyboards');
  const scene = findById(items, sceneId, '分镜');
  const snapshot = createSnapshot(projectPath, `外部智能体：删除分镜 #${scene.index}（id=${scene.id}）`, 'agent');
  doc[key] = items.filter((s) => s.id !== scene.id);
  writeCollection(projectPath, 'storyboards', doc);
  return { ok: true, deleted: { id: scene.id, index: scene.index }, snapshot };
}));

// ── 剧本 ─────────────────────────────────────────────────────────────

server.tool('list_scripts', '列出剧本（标题 + 字数 + 内容前 80 字预览）', {
  projectPath: projectPathArg,
}, wrap(({ projectPath }) => {
  const { items } = readCollection(projectPath, 'scripts');
  return {
    scripts: items.map((s) => ({
      id: s.id,
      title: s.title,
      chars: String(s.content || '').length,
      preview: String(s.content || '').replace(/\s+/g, ' ').slice(0, 80),
      updated_at: s.updated_at || null,
    })),
  };
}));

server.tool('read_script', '读取剧本全文', {
  projectPath: projectPathArg,
  scriptId: z.number().int(),
}, wrap(({ projectPath, scriptId }) => {
  const { items } = readCollection(projectPath, 'scripts');
  return findById(items, scriptId, '剧本');
}));

server.tool('update_script', '更新剧本标题/正文（正文整段替换，请先 read_script 备份原文）', {
  projectPath: projectPathArg,
  scriptId: z.number().int(),
  title: z.string().min(1).optional(),
  content: z.string().optional(),
}, wrap(({ projectPath, scriptId, title, content }) => {
  const { doc, key, items } = readCollection(projectPath, 'scripts');
  const script = findById(items, scriptId, '剧本');
  const patch = pickFields({ title, content }, SCRIPT_FIELDS);
  if (Object.keys(patch).length === 0) throw new Error('没有要更新的字段');
  const next = { ...script, ...patch, updated_at: new Date().toISOString() };
  doc[key] = items.map((s) => (s.id === script.id ? next : s));
  writeCollection(projectPath, 'scripts', doc);
  return { ok: true, script: { id: next.id, title: next.title, chars: String(next.content || '').length } };
}));

// ── 角色 ─────────────────────────────────────────────────────────────

server.tool('list_characters', '列出角色（名称/简介/初始状态与初始状态变种数量）', {
  projectPath: projectPathArg,
}, wrap(({ projectPath }) => {
  const { items } = readCollection(projectPath, 'characters');
  let stateCounts = new Map();
  try {
    const states = readCollection(projectPath, 'characterStates').items;
    for (const st of states) {
      const cid = st.character_id ?? st.characterId;
      if (cid != null) stateCounts.set(Number(cid), (stateCounts.get(Number(cid)) || 0) + 1);
    }
  } catch { /* 无状态文档 */ }
  return {
    characters: items.map((c) => ({
      id: c.id,
      name: c.name,
      description: String(c.description || '').slice(0, 120),
      states: stateCounts.get(Number(c.id)) || 0,
    })),
  };
}));

server.tool('read_character', '读取单个角色完整记录', {
  projectPath: projectPathArg,
  characterId: z.number().int(),
}, wrap(({ projectPath, characterId }) => {
  const { items } = readCollection(projectPath, 'characters');
  return findById(items, characterId, '角色');
}));

server.tool('create_character', '新建角色（只写设定，不触发生图；初始状态/初始状态变种请在应用内生成）', {
  projectPath: projectPathArg,
  name: z.string().min(1),
  description: z.string().optional(),
  appearance: z.string().optional(),
  base_appearance: z.string().optional(),
  personality: z.string().optional(),
  gender: z.string().optional(),
  tags: z.array(z.string()).optional(),
}, wrap(({ projectPath, ...input }) => {
  const { doc, key, items } = readCollection(projectPath, 'characters');
  const manifest = readManifest(projectPath);
  const id = nextIdOf(doc, key);
  const now = new Date().toISOString();
  const character = {
    id,
    project_id: Number(manifest.id) || null,
    name: input.name,
    description: input.description || '',
    appearance: input.appearance || input.base_appearance || '',
    base_appearance: input.base_appearance || input.appearance || '',
    personality: input.personality || '',
    gender: input.gender || '',
    tags: input.tags || [],
    created_at: now,
    updated_at: now,
  };
  doc[key] = [...items, character];
  doc.nextId = id + 1;
  writeCollection(projectPath, 'characters', doc);
  return { ok: true, character };
}));

server.tool('update_character', '更新角色字段（白名单：名称/描述/外貌/基础外貌/性格/性别/标签）', {
  projectPath: projectPathArg,
  characterId: z.number().int(),
  patch: z.object({
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    appearance: z.string().optional(),
    base_appearance: z.string().optional(),
    personality: z.string().optional(),
    gender: z.string().optional(),
    tags: z.array(z.string()).optional(),
  }),
}, wrap(({ projectPath, characterId, patch }) => {
  const { doc, key, items } = readCollection(projectPath, 'characters');
  const character = findById(items, characterId, '角色');
  const clean = pickFields(patch, CHARACTER_FIELDS);
  if (Object.keys(clean).length === 0) throw new Error('没有要更新的字段');
  const next = { ...character, ...clean, updated_at: new Date().toISOString() };
  doc[key] = items.map((c) => (c.id === character.id ? next : c));
  writeCollection(projectPath, 'characters', doc);
  return { ok: true, character: next };
}));

server.tool('delete_character', '删除角色及其初始状态/初始状态变种/服装/设定图，并从分镜解除绑定（破坏性：必须 confirm=true；执行前自动打工程快照）', {
  projectPath: projectPathArg,
  characterId: z.number().int(),
  confirm: z.boolean(),
}, wrap(({ projectPath, characterId, confirm }) => {
  if (confirm !== true) throw new Error('破坏性操作：需 confirm=true 确认');
  const { doc, key, items } = readCollection(projectPath, 'characters');
  const character = findById(items, characterId, '角色');
  const snapshot = createSnapshot(projectPath, `外部智能体：删除角色「${character.name}」`, 'agent');
  const chName = String(character.name || '').trim();

  const states = readCollection(projectPath, 'characterStates');
  const ownedStates = states.items.filter((s) => Number(s.character_id) === characterId);
  const stateIds = new Set(ownedStates.map((s) => Number(s.id)));
  if (ownedStates.length) {
    states.doc[states.key] = states.items.filter((s) => Number(s.character_id) !== characterId);
    writeCollection(projectPath, 'characterStates', states.doc);
  }

  const costumes = readCollection(projectPath, 'costumes');
  const ownedCostumes = costumes.items.filter((c) => Number(c.character_id) === characterId);
  if (ownedCostumes.length) {
    costumes.doc[costumes.key] = costumes.items.filter((c) => Number(c.character_id) !== characterId);
    writeCollection(projectPath, 'costumes', costumes.doc);
  }

  const refs = readCollection(projectPath, 'referenceImages');
  const keptRefs = refs.items.filter((ref) => !(
    (ref?.asset_type === 'character' && Number(ref?.asset_id) === characterId)
    || (ref?.asset_type === 'character_state' && stateIds.has(Number(ref?.asset_id)))
  ));
  if (keptRefs.length !== refs.items.length) {
    refs.doc[refs.key] = keptRefs;
    writeCollection(projectPath, 'referenceImages', refs.doc);
  }

  let unboundScenes = 0;
  if (chName) {
    const sb = readCollection(projectPath, 'storyboards');
    let touched = false;
    sb.doc[sb.key] = sb.items.map((scene) => {
      let changed = false;
      const vars = { ...(scene.variables || {}) };
      if (Array.isArray(vars.characters)) {
        const next = vars.characters.filter((c) => String(typeof c === 'string' ? c : (c?.name ?? '')).trim() !== chName);
        if (next.length !== vars.characters.length) { vars.characters = next; changed = true; }
      }
      if (vars.characterStates && typeof vars.characterStates === 'object') {
        for (const stateKey of [String(characterId), chName]) {
          if (Object.prototype.hasOwnProperty.call(vars.characterStates, stateKey)) {
            delete vars.characterStates[stateKey];
            changed = true;
          }
        }
      }
      let linked = scene.linkedCharacters;
      if (Array.isArray(linked)) {
        const next = linked.filter((lc) => String(lc?.name ?? lc ?? '').trim() !== chName);
        if (next.length !== linked.length) { linked = next; changed = true; }
      }
      if (!changed) return scene;
      touched = true;
      unboundScenes += 1;
      return { ...scene, ...(linked !== scene.linkedCharacters ? { linkedCharacters: linked } : {}), variables: vars };
    });
    if (touched) writeCollection(projectPath, 'storyboards', sb.doc);
  }

  doc[key] = items.filter((c) => c.id !== character.id);
  writeCollection(projectPath, 'characters', doc);
  return {
    ok: true,
    deleted: { id: character.id, name: character.name },
    statesRemoved: ownedStates.length,
    costumesRemoved: ownedCostumes.length,
    unboundScenes,
    snapshot,
  };
}));

// ── 初始状态变种（character_states.json）────────────────────────────────

const stateSchemaText = Object.fromEntries(
  STATE_TEXT_FIELDS.filter((field) => field !== 'name').map((field) => [field, z.string().optional()]),
);
const stateSummary = (state) => {
  const pub = publicState(state);
  return {
    id: state.id,
    character_id: state.character_id,
    // 历史工程把初始状态存为旧称「白膜」，列表展示统一归一为现名
    name: state.is_base_model && state.name === '白膜' ? '初始状态' : state.name,
    is_base_model: !!state.is_base_model,
    is_active: !!state.is_active,
    generation_status: state.generation_status || 'idle',
    views_ready: Boolean(state.front_view_url && state.side_view_url && state.back_view_url),
    custom_attributes: pub.custom_attributes || [],
    tags: pub.tags || [],
    updated_at: state.updated_at || null,
  };
};

server.tool('list_character_states', '列出某个角色的初始状态与初始状态变种（生成状态、标签与自定义属性变量）', {
  projectPath: projectPathArg,
  characterId: z.number().int(),
}, wrap(({ projectPath, characterId }) => {
  findById(readCollection(projectPath, 'characters').items, characterId, '角色');
  const states = readCollection(projectPath, 'characterStates').items
    .filter((s) => Number(s.character_id) === characterId)
    .sort((a, b) => Number(!!b.is_base_model) - Number(!!a.is_base_model) || (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
  return { states: states.map(stateSummary) };
}));

server.tool('read_character_state', '读取单个初始状态变种完整记录（tags/custom_attributes 已还原为数组）', {
  projectPath: projectPathArg,
  stateId: z.number().int(),
}, wrap(({ projectPath, stateId }) => publicState(
  findById(readCollection(projectPath, 'characterStates').items, stateId, '初始状态变种'),
)));

server.tool(
  'create_character_state',
  '在初始状态三视图完成后新建初始状态变种。custom_attributes 为自定义属性变量（[{key,value}]），会拼进初始状态变种图提示词；'
  + '初始状态与出图请在桌面应用中生成，本工具只写文字设定。',
  {
    projectPath: projectPathArg,
    characterId: z.number().int(),
    name: z.string().min(1),
    ...stateSchemaText,
    state_category: z.union([z.string(), z.array(z.string())]).optional().describe('默认 daily；有服装/效果时可设 costume/effect'),
    tags: z.array(z.string()).optional(),
    custom_attributes: z.any().optional().describe('[{key,value}] 或 JSON 字符串，如 [{"key":"情绪","value":"紧张"}]'),
  },
  wrap(({ projectPath, characterId, name, custom_attributes, tags, state_category, ...fields }) => {
    const stateName = String(name || '').trim();
    if (!stateName) throw new Error('初始状态变种名称不能为空');
    const character = findById(readCollection(projectPath, 'characters').items, characterId, '角色');
    const states = readCollection(projectPath, 'characterStates');
    const base = states.items.find((s) => Number(s.character_id) === characterId && s.is_base_model);
    if (!baseStateReady(base, characterId)) {
      throw new Error('初始状态三视图未完成：请先在桌面应用中生成/补齐初始状态三视图，再创建初始状态变种');
    }
    const manifest = readManifest(projectPath);
    const id = nextIdOf(states.doc, states.key);
    const now = new Date().toISOString();
    const state = {
      id,
      character_id: characterId,
      project_id: Number(manifest.id) || null,
      name: stateName,
      ...Object.fromEntries(STATE_TEXT_FIELDS.filter((field) => field !== 'name').map((field) => [field, ''])),
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
      is_base_model: false,
      is_active: false,
      image_url: '',
      front_view_url: '',
      side_view_url: '',
      back_view_url: '',
      state_category: state_category ?? 'daily',
      tags: JSON.stringify(tags || []),
      custom_attributes: cleanCustomAttributes(custom_attributes),
      generation_status: 'idle',
      created_at: now,
      updated_at: now,
    };
    if (!state.appearance) state.appearance = base.appearance || character.base_appearance || character.appearance || '';
    if (!state.personality) state.personality = base.personality || character.personality || '';
    states.doc[states.key] = [...states.items, state];
    states.doc.nextId = id + 1;
    writeCollection(projectPath, 'characterStates', states.doc);
    return { ok: true, state: publicState(state) };
  }),
);

server.tool('update_character_state', '更新初始状态变种的文字属性（名称/外貌/性格/服装/快捷参数/标签/自定义属性变量；媒体与生成状态由应用回写）', {
  projectPath: projectPathArg,
  stateId: z.number().int(),
  patch: z.object({
    name: z.string().min(1).optional(),
    ...stateSchemaText,
    state_category: z.union([z.string(), z.array(z.string())]).optional(),
    tags: z.array(z.string()).optional(),
    custom_attributes: z.any().optional().describe('[{key,value}] 或 JSON 字符串'),
  }),
}, wrap(({ projectPath, stateId, patch }) => {
  const states = readCollection(projectPath, 'characterStates');
  const state = findById(states.items, stateId, '初始状态变种');
  const clean = pickFields(patch, STATE_FIELDS);
  if (Object.keys(clean).length === 0) throw new Error('没有要更新的字段');
  if (clean.name !== undefined) {
    clean.name = String(clean.name).trim();
    if (!clean.name) throw new Error('初始状态变种名称不能为空');
  }
  if (clean.tags !== undefined) clean.tags = JSON.stringify(clean.tags || []);
  if (clean.custom_attributes !== undefined) clean.custom_attributes = cleanCustomAttributes(clean.custom_attributes);
  const next = { ...state, ...clean, updated_at: new Date().toISOString() };
  states.doc[states.key] = states.items.map((s) => (Number(s.id) === Number(stateId) ? next : s));
  writeCollection(projectPath, 'characterStates', states.doc);
  return { ok: true, state: publicState(next) };
}));

server.tool('delete_character_state', '删除初始状态变种（破坏性：必须 confirm=true；执行前自动打工程快照；删除初始状态会使初始状态变种失去参考）', {
  projectPath: projectPathArg,
  stateId: z.number().int(),
  confirm: z.boolean(),
}, wrap(({ projectPath, stateId, confirm }) => {
  if (confirm !== true) throw new Error('破坏性操作：需 confirm=true 确认');
  const states = readCollection(projectPath, 'characterStates');
  const state = findById(states.items, stateId, '初始状态变种');
  const snapshot = createSnapshot(projectPath, `外部智能体：删除初始状态变种「${state.name}」`, 'agent');
  const derived = state.is_base_model
    ? states.items.filter((s) => Number(s.character_id) === Number(state.character_id) && !s.is_base_model).length
    : 0;
  states.doc[states.key] = states.items.filter((s) => Number(s.id) !== Number(stateId));
  writeCollection(projectPath, 'characterStates', states.doc);

  const refs = readCollection(projectPath, 'referenceImages');
  const kept = refs.items.filter((ref) => !(ref?.asset_type === 'character_state' && Number(ref?.asset_id) === Number(stateId)));
  if (kept.length !== refs.items.length) {
    refs.doc[refs.key] = kept;
    writeCollection(projectPath, 'referenceImages', refs.doc);
  }
  return {
    ok: true,
    deleted: { id: state.id, name: state.name, is_base_model: !!state.is_base_model },
    derivedStates: derived,
    snapshot,
  };
}));

// ── 道具 / 影棚 / 设置（只读摘要）────────────────────────────────────

server.tool('list_props', '列出道具（id/名称/简介）', {
  projectPath: projectPathArg,
}, wrap(({ projectPath }) => ({
  props: readCollection(projectPath, 'props').items.map((p) => ({
    id: p.id, name: p.name, description: String(p.description || '').slice(0, 120),
  })),
})));

server.tool('list_studios', '列出影棚/场景库（id/名称/简介）', {
  projectPath: projectPathArg,
}, wrap(({ projectPath }) => ({
  studios: readCollection(projectPath, 'studios').items.map((s) => ({
    id: s.id, name: s.name, description: String(s.description || '').slice(0, 120),
  })),
})));

server.tool('read_project_settings', '读取工程生成设置（美术风格/写手/分辨率等）', {
  projectPath: projectPathArg,
}, wrap(({ projectPath }) => readDoc(projectPath, 'settings', {})));

// ── 剪辑拼接（时间线）────────────────────────────────────────────────

const EDIT_CLIP_INPUT = z.object({
  storyboardId: z.number().int().positive().optional().describe('分镜 id（自动取该分镜已生成的视频）'),
  mediaFile: z.string().optional().describe('工程 media/ 下的文件名（如 xxx.mp4）'),
  url: z.string().optional().describe('视频地址（asset/file/绝对路径/远端 URL）'),
  name: z.string().optional().describe('片段显示名（缺省自动生成）'),
  inSec: z.number().min(0).optional().describe('裁剪起点（秒）'),
  outSec: z.number().positive().optional().describe('裁剪终点（秒；不传表示到素材末尾）'),
  durationSec: z.number().positive().optional().describe('素材总时长（秒；storyboard 自动取分镜时长）'),
});

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function readEditsDoc(projectPath) {
  const raw = readDoc(projectPath, 'edits', { nextId: 1, items: [] });
  const items = Array.isArray(raw?.items) ? raw.items : [];
  const maxId = items.reduce((mx, it) => Math.max(mx, Number(it?.id) || 0), 0);
  return { nextId: Math.max(Number(raw?.nextId) || 1, maxId + 1), items };
}

function writeEditsDoc(projectPath, doc) {
  writeDoc(projectPath, 'edits', doc);
}

function summarizeEdit(edit) {
  const clips = Array.isArray(edit?.clips) ? edit.clips : [];
  let total = 0;
  for (const c of clips) {
    const inSec = Math.max(0, Number(c?.inSec) || 0);
    if (c?.outSec != null) total += Math.max(0, Number(c.outSec) - inSec);
    else if (c?.durationSec != null) total += Math.max(0, Number(c.durationSec) - inSec);
  }
  return {
    id: edit.id,
    name: edit.name,
    clipCount: clips.length,
    totalDurationSec: round3(total),
    clips,
    output: edit.output || null,
    updated_at: edit.updated_at,
  };
}

/** 离线兜底：直接归一化片段（应用在线时优先走 /api/edits 复用应用实现） */
function normalizeOfflineClips(projectPath, rawClips) {
  if (!Array.isArray(rawClips) || rawClips.length === 0) throw new Error('clips 至少需要一个片段');
  const scenes = readCollection(projectPath, 'storyboards').items;
  const projectDir = projectPath.replace(/[\\/]+$/, '');
  return rawClips.map((raw, i) => {
    const seq = i + 1;
    if (!raw || typeof raw !== 'object') throw new Error(`第 ${seq} 个片段格式无效`);
    const inSec = Number.isFinite(Number(raw.inSec)) ? Math.max(0, Number(raw.inSec)) : 0;
    const outRaw = Number(raw.outSec);
    const outSec = raw.outSec != null && Number.isFinite(outRaw) && outRaw > inSec ? outRaw : null;
    let url = String(raw.url || '').trim();
    let name = String(raw.name || raw.title || '').trim();
    let source = 'url';
    let storyboardId;
    let baseDur = Number(raw.durationSec) > 0 ? Number(raw.durationSec) : null;

    if (raw.storyboardId != null && raw.storyboardId !== '') {
      storyboardId = Number(raw.storyboardId);
      const scene = scenes.find((s) => Number(s.id) === storyboardId);
      if (!scene) throw new Error(`分镜 ${storyboardId} 不存在`);
      url = String(scene.video_url || '').trim();
      if (!url) throw new Error(`分镜 ${storyboardId} 还没有生成视频，无法加入剪辑`);
      const idx = String(Math.max(1, Number(scene.index) || seq)).padStart(2, '0');
      const desc = String(scene.description || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
      name = name || (desc ? `分镜${idx}_${desc}` : `分镜${idx}`);
      const sd = Number(scene.variables?.duration);
      if (Number.isFinite(sd) && sd > 0) baseDur = sd;
      source = 'storyboard';
    } else if (raw.mediaFile && !url) {
      const safe = String(raw.mediaFile).replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim();
      if (!safe || safe.includes('..')) throw new Error(`第 ${seq} 个片段的文件名无效`);
      const abs = `${projectDir}/media/${safe}`;
      url = `http://asset.localhost/${encodeURIComponent(abs)}`;
      name = name || safe;
      source = 'media';
    }
    if (!url) throw new Error(`第 ${seq} 个片段缺少 url / mediaFile / storyboardId`);

    const effOut = outSec != null && baseDur != null && outSec > baseDur ? baseDur : outSec;
    let durationSec = null;
    if (effOut != null) durationSec = round3(Math.max(0, effOut - inSec));
    else if (baseDur != null) durationSec = round3(Math.max(0, baseDur - inSec));

    return {
      id: `c${seq}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      ...(storyboardId != null ? { storyboardId } : {}),
      source,
      url,
      name: name || `片段${seq}`,
      inSec,
      outSec: effOut,
      durationSec,
    };
  });
}

server.tool('list_edits', '列出剪辑拼接时间线（片段顺序、裁剪区间、成片信息）', {
  projectPath: projectPathArg,
}, wrap(({ projectPath }) => {
  const doc = readEditsDoc(projectPath);
  return { edits: doc.items.map(summarizeEdit) };
}));

server.tool(
  'create_edit',
  '创建剪辑拼接时间线：按顺序拼接片段（storyboardId 取分镜视频 / mediaFile 取工程素材 / url），可传 inSec/outSec 裁剪。'
  + '创建后可调用 preview_edit 在应用内预览，export_edit 导出成片。',
  {
    projectPath: projectPathArg,
    name: z.string().optional().describe('时间线名称（缺省自动命名）'),
    clips: z.array(EDIT_CLIP_INPUT).min(1).describe('按播放顺序排列的片段'),
  },
  wrap(async ({ projectPath, name, clips }) => {
    const dev = await tryDevApi('POST', '/api/edits', { projectPath, name, clips });
    if (dev) {
      if (!dev.ok) throw new Error(dev.data?.message || `创建剪辑失败（HTTP ${dev.status}）`);
      return { ...dev.data, via: 'app' };
    }
    const normalized = normalizeOfflineClips(projectPath, clips);
    const doc = readEditsDoc(projectPath);
    const now = new Date().toISOString();
    const edit = {
      id: doc.nextId++,
      project_id: 0,
      name: String(name || '').trim().slice(0, 80) || `剪辑 ${doc.items.length + 1}`,
      clips: normalized,
      output: null,
      created_at: now,
      updated_at: now,
    };
    doc.items.push(edit);
    writeEditsDoc(projectPath, doc);
    return { edit, message: 'created', via: 'offline' };
  }),
);

server.tool(
  'update_edit',
  '更新剪辑拼接时间线（改名 / 替换片段列表以重排、裁剪或增删片段）',
  {
    projectPath: projectPathArg,
    editId: z.number().int().positive(),
    name: z.string().optional(),
    clips: z.array(EDIT_CLIP_INPUT).min(1).optional(),
  },
  wrap(async ({ projectPath, editId, name, clips }) => {
    const dev = await tryDevApi('PATCH', `/api/edits/${editId}`, { projectPath, name, clips });
    if (dev) {
      if (!dev.ok) throw new Error(dev.data?.message || `更新剪辑失败（HTTP ${dev.status}）`);
      return { ...dev.data, via: 'app' };
    }
    const doc = readEditsDoc(projectPath);
    const edit = doc.items.find((it) => Number(it.id) === Number(editId));
    if (!edit) throw new Error(`剪辑 ${editId} 不存在`);
    if (name !== undefined) {
      const n = String(name || '').trim().slice(0, 80);
      if (!n) throw new Error('剪辑名称不能为空');
      edit.name = n;
    }
    if (clips !== undefined) edit.clips = normalizeOfflineClips(projectPath, clips);
    edit.updated_at = new Date().toISOString();
    writeEditsDoc(projectPath, doc);
    return { edit, message: 'updated', via: 'offline' };
  }),
);

server.tool(
  'delete_edit',
  '删除剪辑时间线（不删除素材文件；破坏性：必须 confirm=true；执行前自动打工程快照）',
  {
    projectPath: projectPathArg,
    editId: z.number().int().positive(),
    confirm: z.boolean(),
  },
  wrap(async ({ projectPath, editId, confirm }) => {
    if (confirm !== true) throw new Error('删除剪辑时间线需要 confirm=true（执行前会自动打工程快照）');
    const snapshot = createSnapshot(projectPath, `外部智能体：删除剪辑时间线 #${editId}`, 'manual');
    const dev = await tryDevApi('DELETE', `/api/edits/${editId}`, { projectPath });
    if (dev) {
      if (!dev.ok) throw new Error(dev.data?.message || `删除剪辑失败（HTTP ${dev.status}）`);
      return { ok: true, deleted: editId, snapshot, via: 'app' };
    }
    const doc = readEditsDoc(projectPath);
    if (!doc.items.some((it) => Number(it.id) === Number(editId))) throw new Error(`剪辑 ${editId} 不存在`);
    doc.items = doc.items.filter((it) => Number(it.id) !== Number(editId));
    writeEditsDoc(projectPath, doc);
    return { ok: true, deleted: editId, snapshot, via: 'offline' };
  }),
);

server.tool(
  'preview_edit',
  '在桌面应用内打开剪辑预览弹窗（需应用在线）：按时间线顺序播放片段并遵守裁剪区间，同时显示导出入口',
  {
    projectPath: projectPathArg,
    editId: z.number().int().positive(),
    autoplay: z.boolean().optional().describe('打开后是否自动播放，默认 true'),
  },
  wrap(async ({ projectPath, editId, autoplay = true }) => {
    const res = await callDevApi('POST', '/__aivs__/ui/preview-edit', { editId, projectPath, autoplay });
    if (!res.ok) throw new Error(res.data?.message || `打开剪辑预览失败（HTTP ${res.status}）`);
    return res.data;
  }),
);

server.tool(
  'export_edit',
  '用原生 ffmpeg 把剪辑时间线导出为单个 MP4（需应用在线且本机有 ffmpeg）：统一分辨率/帧率编码拼接，'
  + '产物保存到工程 exports/ 并回写到时间线 output；耗时随总时长可能超过 1 分钟',
  {
    projectPath: projectPathArg,
    editId: z.number().int().positive(),
    resolution: z.enum(['480p', '720p', '1080p']).optional(),
    quality: z.enum(['low', 'medium', 'high']).optional(),
    fps: z.number().int().min(12).max(60).optional(),
    outputName: z.string().optional(),
  },
  wrap(async ({ projectPath, editId, resolution, quality, fps, outputName }) => {
    const res = await callDevApi(
      'POST',
      `/api/edits/${editId}/export`,
      { projectPath, resolution, quality, fps, outputName },
      600000,
    );
    if (!res.ok) throw new Error(res.data?.message || `导出剪辑失败（HTTP ${res.status}）`);
    return res.data;
  }),
);

// ── 快照 ─────────────────────────────────────────────────────────────

server.tool('create_snapshot', '手动创建工程快照（data/+project.json，保留最近 10 份）', {
  projectPath: projectPathArg,
  label: z.string().optional(),
}, wrap(({ projectPath, label }) => ({
  ok: true,
  snapshot: createSnapshot(projectPath, label || '外部智能体：手动快照', 'manual'),
})));

server.tool('list_snapshots', '列出工程快照（应用内「设置›工程设置›快照与恢复」可见并可还原）', {
  projectPath: projectPathArg,
}, wrap(({ projectPath }) => ({ snapshots: listSnapshots(projectPath) })));

// ── 资源：工程目录列表（供支持 Resources 的客户端直接挂载） ────────────

server.resource('projects', 'aivs://projects', {
  description: '本地 AI Video Studio 工程列表（JSON）',
  mimeType: 'application/json',
}, async (uri) => ({
  contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(listProjects(), null, 2) }],
}));

const transport = new StdioServerTransport();
await server.connect(transport);
// stdout 是 MCP 协议通道：诊断信息一律走 stderr
console.error('[aivs-mcp] ready · projectsRoot=', defaultProjectsRoot());