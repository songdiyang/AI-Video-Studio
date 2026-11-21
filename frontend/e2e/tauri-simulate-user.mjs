// 模拟用户：在真实 Tauri 桌面端里建工程 → 建场景资产 → 出场景图 → 建分镜 → 出首帧 → 出视频 → 界面查验
// 通过 WebView2 远程调试（--remote-debugging-port=9222）连接，页面内 fetch 走应用自身的本地路由。
// 用法：node e2e/tauri-simulate-user.mjs
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve('e2e-artifacts/tauri-sim');
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const IMAGE_MODEL = 'doubao-seedream-5-0-flash-260915';
const VIDEO_MODEL = 'doubao-seedance-2-0-mini-260615';
const SCENE_NAME = '雾林小径';
const PROJ_NAME = `AI短片测试-${new Date().toISOString().slice(5, 10).replace('-', '')}-${Date.now().toString(36).slice(-4)}`;

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
let page = null;
for (const ctx of browser.contexts()) {
  for (const p of ctx.pages()) {
    try {
      const ok = await p.evaluate(() => !!window.__TAURI__ && document.readyState === 'complete');
      if (ok) { page = p; break; }
    } catch { /* 陈旧 target */ }
  }
  if (page) break;
}
if (!page) throw new Error('未找到存活的 Tauri 页面（9222）');
page.on('console', (m) => { if (m.type() === 'error') log('[page error]', m.text().slice(0, 300)); });
await page.bringToFront().catch(() => {});
await page.setViewportSize?.({ width: 1400, height: 900 }).catch(() => {});
const shot = async (name) => { await page.screenshot({ path: path.join(OUT, `${name}.png`) }).catch(() => {}); };
log('已连接应用页面:', await page.title());

async function api(pathname, method = 'GET', body) {
  const res = await page.evaluate(async ({ pathname, method, body }) => {
    const r = await fetch(pathname, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  }, { pathname, method, body });
  return res;
}

async function waitJob(jobId, timeoutMs, label) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    const { status, data } = await api(`/api/workflows/${jobId}`);
    if (status !== 200) throw new Error(`${label} 查询失败 HTTP ${status}: ${JSON.stringify(data).slice(0, 200)}`);
    const st = data?.status;
    const tasks = data?.tasks || [];
    const prog = tasks.map((t) => t.progress ?? 0).join(',');
    if (`${st}:${prog}` !== last) { last = `${st}:${prog}`; log(`${label}`, jobId, st, `progress=${prog}`); }
    if (st === 'completed') return data;
    if (st === 'failed' || st === 'cancelled') throw new Error(`${label} 失败: ${data?.error_message || '未知'}`);
    await sleep(2000);
  }
  throw new Error(`${label} 超时（${Math.round(timeoutMs / 1000)}s）`);
}

// ---------- 1. 欢迎页：确认模型配置 ----------
await page.evaluate(() => { location.hash = '#/welcome'; });
await page.waitForSelector('text=最近工程', { timeout: 30000 });
await sleep(800);
await shot('01-welcome');
const models = await page.evaluate(() =>
  JSON.parse(localStorage.getItem('ai_model_configs') || '[]').map((m) => ({
    provider: m.provider, model: m.model_name, enabled: m.enabled, key_stored: m.key_stored,
  })),
);
log('已配置模型:', JSON.stringify(models));
if (!models.some((m) => m.model === IMAGE_MODEL) || !models.some((m) => m.model === VIDEO_MODEL)) {
  throw new Error('缺少所需图片/视频模型配置');
}

const framePrompt = '电影感广角镜头：薄雾中的山间石径向前延伸，一位披斗篷的旅人背影牵马缓行，金色晨光穿透松林，地面湿润反光，体积光，超清细节。';
const videoPrompt = '镜头缓慢向前推进，旅人牵马沿石径向雾中走去，斗篷与马尾被微风轻拂，薄雾流动，晨光粒子闪烁，电影感运镜，稳定画面。';

let projectId;
let storyboardId;
if (process.env.RESUME_PROJECT_ID) {
  // 续跑模式：复用已建工程/分镜，跳过建工程与场景图
  projectId = Number(process.env.RESUME_PROJECT_ID);
  storyboardId = Number(process.env.RESUME_STORYBOARD_ID || 1);
  await page.reload();
  await page.waitForSelector('body', { timeout: 30000 });
  await sleep(3000);
  log('续跑工程:', projectId, '分镜:', storyboardId);
  await shot('03-workbench');
} else {
  // ---------- 2. UI 新建工程 ----------
  const prevId = await page.evaluate(() => localStorage.getItem('nanostory_last_project_id'));
  await page.getByRole('button', { name: '新建工程', exact: true }).first().click();
  await page.waitForSelector('input[placeholder="例如：我的第一部漫剧"]', { timeout: 10000 });
  await page.locator('input[placeholder="例如：我的第一部漫剧"]').fill(PROJ_NAME);
  await sleep(300);
  await shot('02-create-modal');
  await page.getByRole('button', { name: '创建', exact: true }).click();
  await page.waitForFunction(
    (prev) => localStorage.getItem('nanostory_last_project_id') && localStorage.getItem('nanostory_last_project_id') !== prev,
    prevId,
    { timeout: 60000 },
  );
  projectId = await page.evaluate(() => Number(localStorage.getItem('nanostory_last_project_id')));
  log('工程已创建:', PROJ_NAME, 'projectId=', projectId);
  await sleep(1500);
  await shot('03-workbench');

  // ---------- 3. 场景资产 + 场景图（最便宜图片模型） ----------
  const sceneRes = await api('/api/scenes', 'POST', {
    projectId,
    name: SCENE_NAME,
    description: '清晨薄雾笼罩的山间石径，两侧是低饱和的墨绿松林，石阶湿润反光，远处有淡金色晨光穿透树梢。',
    generationPrompt: '电影感镜头：清晨薄雾中的山间石径，松林墨绿，湿润石阶反光，金色晨光穿透树梢，空气中有细微光尘，超清细节，16:9。',
  });
  if (sceneRes.status !== 200) throw new Error('创建场景失败: ' + JSON.stringify(sceneRes.data).slice(0, 300));
  const sceneId = sceneRes.data?.scene?.id;
  log('场景资产已建:', sceneId);
  const genScene = await api(`/api/scenes/${sceneId}/generate-image`, 'POST', {
    projectId, imageModel: IMAGE_MODEL, aspectRatio: '16:9',
  });
  if (genScene.status !== 200) throw new Error('场景图启动失败: ' + JSON.stringify(genScene.data).slice(0, 300));
  await waitJob(genScene.data.jobId, 5 * 60 * 1000, '场景图');
  const sceneList = await api(`/api/scenes?projectId=${projectId}`);
  const sceneImg = (sceneList.data?.scenes || []).find((s) => Number(s.id) === Number(sceneId))?.image_url || '';
  log('场景图完成:', sceneImg ? '有图' : '无图');

  // ---------- 4. 分镜（无角色 / 有地点） ----------
  const sceneAdd = await api('/api/storyboards/add', 'POST', {
    projectId,
    episodeNumber: 1,
    prompt_template: framePrompt,
    description: framePrompt,
    first_frame_prompt: framePrompt,
    video_prompt: videoPrompt,
    variables: { location: SCENE_NAME, characters: [], props: [], duration: 4, cameraMovement: '缓慢推进' },
  });
  if (sceneAdd.status !== 200) throw new Error('创建分镜失败: ' + JSON.stringify(sceneAdd.data).slice(0, 300));
  storyboardId = sceneAdd.data?.id;
  log('分镜已建:', storyboardId);
}

// ---------- 5. 首帧（最便宜图片模型） ----------
const frameReq = await api('/api/workflows', 'POST', {
  workflowType: 'frame_generation',
  projectId,
  params: { storyboardId, prompt: framePrompt, imageModel: IMAGE_MODEL, aspectRatio: '16:9' },
});
if (frameReq.status !== 200 || !frameReq.data?.jobId) {
  throw new Error('首帧启动失败: ' + JSON.stringify(frameReq.data).slice(0, 400));
}
const frameJob = await waitJob(frameReq.data.jobId, 6 * 60 * 1000, '首帧');
const frameTask = (frameJob.tasks || []).slice(-1)[0];
const frameUrl = frameTask?.result_data?.imageUrl || frameTask?.result_data?.image_url
  || frameTask?.result_data?.first_frame_url || frameTask?.result_data?.url || '';
if (!frameUrl) throw new Error('首帧完成但无图片地址: ' + JSON.stringify(frameTask?.result_data).slice(0, 300));
log('首帧完成:', frameUrl.slice(0, 80));
await api(`/api/storyboards/${storyboardId}/media`, 'PATCH', { projectId, imageUrl: frameUrl, startFrame: frameUrl });

// ---------- 6. 视频（最便宜视频模型，4s 480p） ----------
const videoReq = await api('/api/workflows', 'POST', {
  workflowType: 'scene_video',
  projectId,
  params: {
    storyboardId, prompt: videoPrompt, imageUrl: frameUrl,
    videoModel: VIDEO_MODEL, duration: 4, aspectRatio: '16:9', resolution: '480p',
  },
});
if (videoReq.status !== 200 || !videoReq.data?.jobId) {
  throw new Error('视频启动失败: ' + JSON.stringify(videoReq.data).slice(0, 400));
}
const videoJob = await waitJob(videoReq.data.jobId, 12 * 60 * 1000, '视频');
const videoTask = (videoJob.tasks || []).slice(-1)[0];
const videoUrl = videoTask?.result_data?.videoUrl || videoTask?.result_data?.video_url || videoTask?.result_data?.url || '';
if (!videoUrl) throw new Error('视频完成但无地址: ' + JSON.stringify(videoTask?.result_data).slice(0, 300));
log('视频完成:', videoUrl.slice(0, 100));
await api(`/api/storyboards/${storyboardId}/media`, 'PATCH', { projectId, videoUrl });

// ---------- 7. 界面查验 ----------
await page.evaluate(() => { location.hash = '#/storyboard'; });
await sleep(2500);
await shot('04-storyboard');
// 打开分镜卡片的预览（点击第一个场景卡片）
try {
  const card = page.locator('[data-scene-id], .scene-card').first();
  if (await card.count()) { await card.click({ timeout: 3000 }); await sleep(2000); }
} catch { /* 预览打开失败不阻断 */ }
await shot('05-preview');

const finalList = await api(`/api/storyboards?projectId=${projectId}`);
const scenes = Array.isArray(finalList.data?.scenes) ? finalList.data.scenes
  : Array.isArray(finalList.data) ? finalList.data : [];
const finalScene = scenes.find((s) => Number(s.id) === Number(storyboardId)) || {};
console.log(JSON.stringify({
  ok: true,
  projectId,
  projectName: PROJ_NAME,
  sceneAsset: SCENE_NAME,
  storyboardId,
  firstFrameUrl: finalScene.first_frame_url || frameUrl,
  videoUrl: finalScene.video_url || videoUrl,
  screenshots: fs.readdirSync(OUT).filter((f) => f.endsWith('.png')),
}, null, 2));
await browser.close();