// 三镜 15 秒：为分镜 1/2/3 各生成 5 秒视频（补道具图与首帧），输出本地视频路径供拼接。
// 前提：桌面应用在线（固定 4318 端口），工程 2056667731 已拆好 15 个分镜。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROJECT_ID = 2056667731;
const SCRIPT_ID = 1;
const SHOT_IDS = [1, 2, 3];
const SHOT_SECONDS = 5;
const IMAGE_MODEL = 'doubao-seedream-5-0-flash-260915';
const VIDEO_MODEL = 'doubao-seedance-2-0-mini-260615';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function devApiFile() {
  const env = process.env;
  let base;
  if (process.platform === 'win32') base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  else if (process.platform === 'darwin') base = path.join(os.homedir(), 'Library', 'Application Support');
  else base = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'AI-Video-Studio', 'dev_api.json');
}

let info = JSON.parse(fs.readFileSync(devApiFile(), 'utf8'));
async function api(pathname, method = 'GET', body) {
  const run = () => fetch(`http://127.0.0.1:${info.port}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${info.token}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10 * 60 * 1000),
  }).then(async (r) => ({ status: r.status, ok: r.ok, data: await r.json().catch(() => null) }));
  try { return await run(); } catch { info = JSON.parse(fs.readFileSync(devApiFile(), 'utf8')); return run(); }
}

async function waitJob(jobId, timeoutMs, label) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    const { status, data } = await api(`/api/workflows/${jobId}`);
    if (status !== 200) throw new Error(`${label} 查询失败 HTTP ${status}`);
    const st = data?.status;
    const prog = (data?.tasks || []).map((t) => t.progress ?? 0).join(',');
    if (`${st}:${prog}` !== last) { last = `${st}:${prog}`; log(`${label} ${st} ${prog}`); }
    if (st === 'completed') return data;
    if (st === 'failed' || st === 'cancelled') throw new Error(`${label} 失败: ${data?.error_message || '未知'}`);
    await sleep(2000);
  }
  throw new Error(`${label} 超时`);
}

const toLocalPath = (url) => {
  const m = String(url || '').match(/media%5C([^?]+)$/i);
  if (!m) return '';
  return path.join('C:/Users/songd/Documents/AI-Video-Studio作品/一键成片-1121-tyl9/media', decodeURIComponent(m[1]));
};

const scenesRes = await api(`/api/storyboards/${SCRIPT_ID}`);
const scenes = (Array.isArray(scenesRes.data) ? scenesRes.data : []).filter((s) => SHOT_IDS.includes(s.id)).sort((a, b) => a.id - b.id);
if (scenes.length !== 3) throw new Error('未找到 1/2/3 号分镜');

// 1) 道具「日记」补图（scene 3 出帧门禁需要）
const propsRes = await api('/api/props');
const diary = (propsRes.data?.props || []).find((p) => p.name === '日记');
if (diary && !diary.image_url) {
  log('生成道具图「日记」…');
  const r = await api(`/api/props/${diary.id}/generate-image`, 'POST', { projectId: PROJECT_ID, imageModel: IMAGE_MODEL });
  if (!r.ok || !r.data?.jobId) throw new Error('道具图启动失败: ' + JSON.stringify(r.data).slice(0, 200));
  await waitJob(r.data.jobId, 5 * 60 * 1000, '道具图「日记」');
}

// 2) 首帧：scene 1 已有，补 2/3
for (const scene of scenes) {
  if (scene.first_frame_url) continue;
  const prompt = String(scene.first_frame_prompt || scene.prompt_template || scene.description || '').trim();
  log(`分镜 ${scene.id} 出首帧…`);
  const r = await api('/api/workflows', 'POST', {
    workflowType: 'frame_generation',
    projectId: PROJECT_ID,
    params: { storyboardId: scene.id, prompt, imageModel: IMAGE_MODEL, aspectRatio: '16:9' },
  });
  if (!r.ok || !r.data?.jobId) throw new Error(`分镜 ${scene.id} 出帧启动失败: ${JSON.stringify(r.data).slice(0, 200)}`);
  const job = await waitJob(r.data.jobId, 10 * 60 * 1000, `分镜${scene.id}首帧`);
  const rd = (job.tasks || []).slice(-1)[0]?.result_data || {};
  const imageUrl = rd.imageUrl || rd.image_url || rd.first_frame_url || rd.url;
  if (!imageUrl) throw new Error(`分镜 ${scene.id} 首帧无地址`);
  await api(`/api/storyboards/${scene.id}/media`, 'PATCH', { projectId: PROJECT_ID, imageUrl, startFrame: imageUrl });
  scene.first_frame_url = imageUrl;
}

// 3) 每镜 5 秒视频
const results = [];
for (const scene of scenes) {
  const prompt = String(scene.video_prompt || scene.first_frame_prompt || scene.description || '').trim();
  log(`分镜 ${scene.id} 出 5 秒视频…`);
  const r = await api('/api/workflows', 'POST', {
    workflowType: 'scene_video',
    projectId: PROJECT_ID,
    params: {
      storyboardId: scene.id,
      prompt,
      imageUrl: scene.first_frame_url,
      videoModel: VIDEO_MODEL,
      duration: SHOT_SECONDS,
      aspectRatio: '16:9',
      resolution: '480p',
    },
  });
  if (!r.ok || !r.data?.jobId) throw new Error(`分镜 ${scene.id} 出视频启动失败: ${JSON.stringify(r.data).slice(0, 200)}`);
  const job = await waitJob(r.data.jobId, 15 * 60 * 1000, `分镜${scene.id}视频`);
  const rd = (job.tasks || []).slice(-1)[0]?.result_data || {};
  const videoUrl = rd.videoUrl || rd.video_url || rd.url;
  if (!videoUrl) throw new Error(`分镜 ${scene.id} 视频无地址`);
  await api(`/api/storyboards/${scene.id}/media`, 'PATCH', { projectId: PROJECT_ID, videoUrl });
  results.push({ sceneId: scene.id, videoUrl, file: toLocalPath(videoUrl) });
}

console.log(JSON.stringify({ ok: true, projectId: PROJECT_ID, shots: results }, null, 2));