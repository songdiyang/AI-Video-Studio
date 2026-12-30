// 一键成片（开发者 API 版）：建工程 → 生成剧本 → 智能拆分 → 补齐资产 → 逐镜出帧 → 逐镜出视频 → 界面截图核验
//
// 前提：桌面端正在运行（无需调试端口）。脚本自动读取
//   Windows: %LOCALAPPDATA%\AI-Video-Studio\dev_api.json
//   macOS:   ~/Library/Application Support/AI-Video-Studio/dev_api.json
//   Linux:   $XDG_DATA_HOME（或 ~/.local/share）/AI-Video-Studio/dev_api.json
// 也可用环境变量 AIVS_DEV_API_FILE 指定。
//
// 用法（在 frontend/ 下）：
//   node e2e/one-click-film.mjs --dry-run            # 只检查应用/模型与计划，不产生费用
//   node e2e/one-click-film.mjs                      # 默认 3 个镜头、16:9、480p、4s
//   node e2e/one-click-film.mjs --max-scenes 1 --story "雨夜霓虹街头，侦探追查线索"
//   node e2e/one-click-film.mjs --no-ui              # 不刷新界面、不截图（纯接口跑）
//
// 参数：
//   --story <text>        故事描述（默认一段内置短故事）
//   --name <text>         工程名（默认带时间戳）
//   --project <name>      复用已存在工程（按工程名查找并打开），不再新建
//   --text-model <name>   文本模型（默认选已配置中最便宜的文本/多模态模型）
//   --image-model <name>  图片模型（默认优先 flash/mini）
//   --video-model <name>  视频模型（默认优先 mini/fast）
//   --max-scenes <n>      最多出片镜头数（默认 3）
//   --duration <s>        单镜时长（默认 4，按模型能力钳制）
//   --resolution <r>      480p/720p/1080p（默认 480p）
//   --aspect <r>          宽高比（默认 16:9）
//   --no-ui               跳过 /__aivs__/ui/reload 与截图
//   --dry-run             只打印计划与模型，不建工程、不调用厂商
//
// 费用提示：每个镜头 = 1 次出帧 + 1 次出视频；角色三视图每个 3 张、影棚九宫每个 1 张、
// 道具图每个 1 张。先用 --max-scenes 控制支出。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const { values: args } = parseArgs({
  options: {
    story: { type: 'string' },
    name: { type: 'string' },
    project: { type: 'string' },
    'text-model': { type: 'string' },
    'image-model': { type: 'string' },
    'video-model': { type: 'string' },
    'max-scenes': { type: 'string' },
    duration: { type: 'string' },
    resolution: { type: 'string' },
    aspect: { type: 'string' },
    'no-ui': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
  allowPositionals: false,
});

if (args.help) {
  console.log(`
一键成片脚本（frontend/e2e/one-click-film.mjs，走应用开发者 API）

  node e2e/one-click-film.mjs --dry-run
  node e2e/one-click-film.mjs --project "已有工程名" --max-scenes 1
  node e2e/one-click-film.mjs --story "一句话故事" --max-scenes 2 --duration 4 --resolution 480p --no-ui

选项：--story --name --project --text-model --image-model --video-model --max-scenes --duration --resolution --aspect --no-ui --dry-run
`);
  process.exit(0);
}

const STORY = args.story
  || '深夜的旧书店里，一只流浪猫跳上柜台，把一本落灰的日记推到独居老人面前；老人翻开日记，窗外霓虹映出他已故妻子的名字，他沉默许久，轻轻合上书。';
const MAX_SCENES = Math.max(1, Number(args['max-scenes'] || 3));
const DURATION = Number(args.duration || 4);
const RESOLUTION = args.resolution || '480p';
const ASPECT = args.aspect || '16:9';
const NO_UI = args['no-ui'];
const PROJ_NAME = args.name || `一键成片-${new Date().toISOString().slice(5, 10).replace('-', '')}-${Date.now().toString(36).slice(-4)}`;

// ---------- 发现文件与 HTTP 客户端 ----------
function devApiFile() {
  if (process.env.AIVS_DEV_API_FILE) return process.env.AIVS_DEV_API_FILE;
  const env = process.env;
  let base;
  if (process.platform === 'win32') base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  else if (process.platform === 'darwin') base = path.join(os.homedir(), 'Library', 'Application Support');
  else base = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'AI-Video-Studio', 'dev_api.json');
}

function readInfo() {
  const file = devApiFile();
  if (!fs.existsSync(file)) {
    throw new Error(`开发者 API 未启用：找不到 ${file}（请先启动桌面应用）`);
  }
  const info = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!info?.port || !info?.token) throw new Error(`发现文件缺少 port/token：${file}`);
  return { ...info, file };
}

let info = readInfo();
const baseUrl = () => `http://127.0.0.1:${info.port}`;
const BASE = baseUrl();

async function request(pathname, method, body) {
  const res = await fetch(`${baseUrl()}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${info.token}`,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, ok: res.ok, data };
}

/** 应用重启会换端口与 token：失败时重读发现文件再试一次，避免脚本因重启中断 */
async function api(pathname, method = 'GET', body, retryFresh = true) {
  try {
    return await request(pathname, method, body);
  } catch (err) {
    if (!retryFresh) throw err;
    try { info = readInfo(); } catch { /* 应用可能正在写发现文件 */ }
    return await request(pathname, method, body);
  }
}

async function waitReady(timeoutMs = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      info = readInfo();
      const { data } = await api('/__aivs__/health', 'GET', undefined, false);
      if (data?.ready) return true;
    } catch { /* 应用重启中 */ }
    await sleep(1000);
  }
  throw new Error('应用未就绪（/__aivs__/health ready=false）');
}

async function screenshot(tag) {
  if (NO_UI) return '';
  try {
    const { data } = await api('/__aivs__/ui/screenshot', 'POST', {});
    if (data?.ok) {
      log(`截图 ${tag}:`, data.path);
      return data.path || '';
    }
  } catch (err) {
    log(`截图 ${tag} 失败（不影响流程）:`, err?.message || err);
  }
  return '';
}

// ---------- 模型选择 ----------
const IMG_RE = /seedream|image|t2i|i2i|dall-e/i;
const VID_RE = /seedance|video|kling|sora|i2v|t2v|cogvideo|vidu/i;
const TEXT_RE = /chat|reasoner|glm|qwen|deepseek|gpt|doubao-seed-1|moonshot|kimi/i;

function pickCheapest(models, kind) {
  const usable = models.filter((m) => m.enabled !== false && m.model && m.key_stored !== false);
  const tier = (name) => (/flash/i.test(name) ? 0 : /mini/i.test(name) ? 1 : /fast|air|lite/i.test(name) ? 2 : 3);
  if (kind === 'image') {
    return usable.filter((m) => IMG_RE.test(m.model)).sort((a, b) => tier(a.model) - tier(b.model))[0]?.model || '';
  }
  if (kind === 'video') {
    return usable.filter((m) => VID_RE.test(m.model)).sort((a, b) => tier(a.model) - tier(b.model))[0]?.model || '';
  }
  const list = usable.filter((m) => TEXT_RE.test(m.model) && !IMG_RE.test(m.model) && !VID_RE.test(m.model));
  return list.sort((a, b) => {
    const r = /chat/i.test(b.model) - /chat/i.test(a.model);
    return r !== 0 ? r : tier(a.model) - tier(b.model);
  })[0]?.model || '';
}

// ---------- 1. 环境与模型 ----------
await waitReady();
const modelsRes = await api('/api/ai-models');
const models = (modelsRes.data?.models || []).map((m) => ({ model: m.name, enabled: true, key_stored: true }));
const textModel = args['text-model'] || pickCheapest(models, 'text');
const imageModel = args['image-model'] || pickCheapest(models, 'image');
const videoModel = args['video-model'] || pickCheapest(models, 'video');

log('已配置模型:', models.map((m) => m.model).join(', '));
log('本次选用:', { textModel, imageModel, videoModel });
if (!textModel || !imageModel || !videoModel) throw new Error('缺少文本/图片/视频模型配置，请先在「设置 › 模型」中补齐');

if (args['dry-run']) {
  console.log(JSON.stringify({
    dryRun: true,
    api: BASE,
    plan: [
      NO_UI ? '（跳过界面刷新/截图）' : '建工程后刷新界面并截图',
      '生成剧本（1 次文本调用）',
      '智能拆分（1 次文本调用）',
      '角色三视图×N（每个 3 张图）',
      '影棚九宫×M（每个 1 张图）',
      '道具图×K（每个 1 张图）',
      `出帧×${MAX_SCENES}`,
      `出视频×${MAX_SCENES}（${DURATION}s ${RESOLUTION}）`,
      NO_UI ? '' : '打开首个分镜标签并截图',
    ].filter(Boolean),
    models: { textModel, imageModel, videoModel },
    story: STORY,
    maxScenes: MAX_SCENES,
  }, null, 2));
  process.exit(0);
}

async function waitJob(jobId, timeoutMs, label) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    const { status, data } = await api(`/api/workflows/${jobId}`);
    if (status !== 200) throw new Error(`${label} 查询失败 HTTP ${status}: ${JSON.stringify(data).slice(0, 200)}`);
    const st = data?.status;
    const prog = (data?.tasks || []).map((t) => t.progress ?? 0).join(',');
    if (`${st}:${prog}` !== last) { last = `${st}:${prog}`; log(`${label} ${jobId} ${st} ${prog || ''}`); }
    if (st === 'completed') return data;
    if (st === 'failed' || st === 'cancelled') throw new Error(`${label} 失败: ${data?.error_message || '未知'}`);
    await sleep(2000);
  }
  throw new Error(`${label} 超时（${Math.round(timeoutMs / 1000)}s）`);
}

// ---------- 2. 建工程/复用工程（自动激活 + 刷新界面） ----------
let projectId;
let projectName = PROJ_NAME;
if (args.project) {
  const list = await api('/__aivs__/projects');
  const hit = (list.data?.projects || []).find((p) => p.name === args.project);
  if (!hit?.path) throw new Error(`未找到工程「${args.project}」`);
  const opened = await api('/__aivs__/projects/open', 'POST', { path: hit.path });
  if (!opened.ok) throw new Error('打开工程失败: ' + JSON.stringify(opened.data).slice(0, 300));
  projectId = opened.data?.projectId;
  projectName = hit.name;
  log('复用工程:', projectName, 'projectId =', projectId);
} else {
  const created = await api('/__aivs__/projects', 'POST', { name: PROJ_NAME, open: true });
  if (!created.ok) throw new Error('建工程失败: ' + JSON.stringify(created.data).slice(0, 300));
  projectId = created.data?.projectId;
  log('工程已创建:', PROJ_NAME, 'projectId =', projectId);
}

const screenshots = [];
if (!NO_UI) {
  try { await api('/__aivs__/ui/reload', 'POST', {}); } catch { /* 页面会在回包前后重载 */ }
  await sleep(2500);
  await waitReady();
  await sleep(2500); // 等 WorkbenchProvider 恢复工程与分镜
  const shot = await screenshot('01-工程已打开');
  if (shot) screenshots.push(shot);
}

// ---------- 3. 生成剧本 ----------
log('生成剧本（文本模型，一次调用，可能需要 1-2 分钟）…');
const gen = await api('/api/scripts/generate', 'POST', {
  projectId,
  title: PROJ_NAME,
  description: STORY,
  length: '约 300 字，1-2 个场景',
  textModel,
  episodeNumber: 1,
});
if (!gen.ok || !gen.data?.scriptId) throw new Error('剧本生成失败: ' + JSON.stringify(gen.data).slice(0, 300));
const scriptId = gen.data.scriptId;
log('剧本完成: scriptId =', scriptId, '字符数 =', (gen.data.content || '').length);

// ---------- 4. 智能拆分 ----------
log('智能拆分分镜（文本模型，一次调用）…');
const split = await api(`/api/storyboards/auto-generate/${scriptId}`, 'POST', { textModel, appendMode: false });
if (!split.ok || !split.data?.success) throw new Error('拆分失败: ' + JSON.stringify(split.data).slice(0, 400));
const countOf = (v) => (Array.isArray(v) ? v.length : typeof v === 'number' ? v : '—');
log('拆分完成: 新增', split.data.count, '个分镜；资源补齐', {
  characters: countOf(split.data.createdCharacters),
  locations: countOf(split.data.createdLocations),
  props: countOf(split.data.createdProps),
});

const scenesRes = await api(`/api/storyboards/${scriptId}`);
const allScenes = (Array.isArray(scenesRes.data) ? scenesRes.data : []).sort((a, b) => a.index - b.index);
if (!allScenes.length) throw new Error('拆分后没有分镜');
const scenes = allScenes.slice(0, MAX_SCENES);
log('本次出片镜头:', scenes.map((s) => s.id).join(', '));

const namesOf = (v) => (Array.isArray(v) ? v : v ? [v] : [])
  .map((x) => String(typeof x === 'string' ? x : (x?.name ?? '')).trim()).filter(Boolean);
const chars = [...new Set(scenes.flatMap((s) => namesOf(s.variables?.characters)))];
const locs = [...new Set(scenes.map((s) => String(s.variables?.location || '').trim()).filter(Boolean))];
const props = [...new Set(scenes.flatMap((s) => namesOf(s.variables?.props)))];

// ---------- 5. 补齐资产（只补挡住出帧的） ----------
async function ensureCharacter(name) {
  const res = await api(`/api/characters?projectId=${projectId}`);
  const ch = (res.data?.characters || []).find((c) => String(c.name).trim() === name);
  if (!ch) throw new Error(`角色「${name}」不在角色库`);
  if (ch.front_view_url && ch.side_view_url && ch.back_view_url) return;
  log(`角色「${name}」补初始状态三视图（3 张图）…`);
  const r = await api(`/api/characters/${ch.id}/generate-views`, 'POST', { projectId, imageModel });
  if (!r.ok || !r.data?.jobId) throw new Error(`角色「${name}」三视图启动失败: ${JSON.stringify(r.data).slice(0, 200)}`);
  await waitJob(r.data.jobId, 10 * 60 * 1000, `角色三视图「${name}」`);
}

async function ensureLocation(name) {
  const st = await api(`/api/studios?projectId=${projectId}`);
  const studio = (st.data?.studios || []).find((s) => String(s.name).trim() === name);
  if (studio) {
    if (studio.nine_grid_image_url || studio.cover_image_url) return;
    log(`影棚「${name}」补九宫组装图（1 张图）…`);
    const r = await api(`/api/studios/${studio.id}/generate-nine-grid`, 'POST', { projectId, imageModel });
    if (!r.ok || !r.data?.jobId) throw new Error(`影棚「${name}」九宫图启动失败: ${JSON.stringify(r.data).slice(0, 200)}`);
    await waitJob(r.data.jobId, 10 * 60 * 1000, `影棚九宫「${name}」`);
    return;
  }
  const sc = await api(`/api/scenes?projectId=${projectId}`);
  const scene = (sc.data?.scenes || []).find((s) => String(s.name).trim() === name);
  if (scene?.image_url) return;
  if (scene) {
    log(`场景「${name}」补场景图（1 张图）…`);
    const r = await api(`/api/scenes/${scene.id}/generate-image`, 'POST', { projectId, imageModel, aspectRatio: ASPECT });
    if (!r.ok || !r.data?.jobId) throw new Error(`场景「${name}」出图启动失败`);
    await waitJob(r.data.jobId, 10 * 60 * 1000, `场景图「${name}」`);
    return;
  }
  throw new Error(`地点「${name}」既不在影棚库也不在场景库`);
}

async function ensureProp(name) {
  const res = await api('/api/props');
  const prop = (res.data?.props || []).find((p) => String(p.name).trim() === name);
  if (!prop || prop.image_url) return;
  log(`道具「${name}」补道具图（1 张图）…`);
  const r = await api(`/api/props/${prop.id}/generate-image`, 'POST', { projectId, imageModel });
  if (!r.ok || !r.data?.jobId) throw new Error(`道具「${name}」出图启动失败`);
  await waitJob(r.data.jobId, 10 * 60 * 1000, `道具图「${name}」`);
}

for (const name of chars) await ensureCharacter(name);
for (const name of locs) await ensureLocation(name);
for (const name of props) await ensureProp(name);
log('资产补齐完成');

// ---------- 6. 逐镜出帧 + 出视频 ----------
const results = [];
for (const scene of scenes) {
  const framePrompt = String(scene.first_frame_prompt || scene.prompt_template || scene.description || '').trim();
  const videoPrompt = String(scene.video_prompt || framePrompt).trim();
  const rec = { sceneId: scene.id, index: scene.index, frameUrl: '', videoUrl: '', error: '' };
  try {
    log(`镜头 ${scene.id} 出帧…`);
    const fr = await api('/api/workflows', 'POST', {
      workflowType: 'frame_generation',
      projectId,
      params: { storyboardId: scene.id, prompt: framePrompt, imageModel, aspectRatio: ASPECT },
    });
    if (!fr.ok || !fr.data?.jobId) throw new Error(`出帧启动失败: ${JSON.stringify(fr.data).slice(0, 200)}`);
    const fj = await waitJob(fr.data.jobId, 10 * 60 * 1000, `镜头${scene.id}首帧`);
    const fd = (fj.tasks || []).slice(-1)[0]?.result_data || {};
    rec.frameUrl = fd.imageUrl || fd.image_url || fd.first_frame_url || fd.url || '';
    if (!rec.frameUrl) throw new Error('首帧完成但无图片地址');
    await api(`/api/storyboards/${scene.id}/media`, 'PATCH', { projectId, imageUrl: rec.frameUrl, startFrame: rec.frameUrl });

    log(`镜头 ${scene.id} 出视频…`);
    const vr = await api('/api/workflows', 'POST', {
      workflowType: 'scene_video',
      projectId,
      params: {
        storyboardId: scene.id, prompt: videoPrompt, imageUrl: rec.frameUrl,
        videoModel, duration: DURATION, aspectRatio: ASPECT, resolution: RESOLUTION,
      },
    });
    if (!vr.ok || !vr.data?.jobId) throw new Error(`出视频启动失败: ${JSON.stringify(vr.data).slice(0, 200)}`);
    const vj = await waitJob(vr.data.jobId, 15 * 60 * 1000, `镜头${scene.id}视频`);
    const vd = (vj.tasks || []).slice(-1)[0]?.result_data || {};
    rec.videoUrl = vd.videoUrl || vd.video_url || vd.url || '';
    if (!rec.videoUrl) throw new Error('视频完成但无地址');
    await api(`/api/storyboards/${scene.id}/media`, 'PATCH', { projectId, videoUrl: rec.videoUrl });
    log(`镜头 ${scene.id} 完成`);
  } catch (err) {
    rec.error = err?.message || String(err);
    log(`镜头 ${scene.id} 失败:`, rec.error);
  }
  results.push(rec);
}

// ---------- 7. UI 核验：切到剧本分镜页并截图 ----------
const firstOk = results.find((r) => r.videoUrl);
if (!NO_UI && firstOk) {
  try {
    // 分镜工作台按 scriptId 加载；直接打开标签只在工作台已加载该分镜时有效，
    // 因此用路由导航到独立分镜页，稳定拿到可视证据。
    await api('/__aivs__/ui/navigate', 'POST', { hash: `#/storyboard?scriptId=${scriptId}` });
    await sleep(3000);
    const shot = await screenshot('02-分镜成片');
    if (shot) screenshots.push(shot);
  } catch (err) {
    log('分镜页截图失败（不影响成片）:', err?.message || err);
  }
}

// ---------- 8. 汇总 ----------
const okCount = results.filter((r) => r.videoUrl).length;
console.log(JSON.stringify({
  ok: okCount > 0,
  api: BASE,
  project: { name: projectName, projectId },
  scriptId,
  scenes: results.map((r) => ({ sceneId: r.sceneId, index: r.index, hasFrame: !!r.frameUrl, hasVideo: !!r.videoUrl, error: r.error || undefined })),
  screenshots,
  summary: `${okCount}/${results.length} 个镜头出片成功`,
}, null, 2));