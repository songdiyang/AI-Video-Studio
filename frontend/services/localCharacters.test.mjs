/** 角色三视图生成本地端点回归：node --test services/localCharacters.test.mjs
 * 转译真实的 localCharacters.ts 执行，只把文档读写与出图作业换成可断言的桩。
 * 覆盖：失败终态必须落库（否则记录永远停在 generating，界面与智能体都没有重做依据）、
 * 按视图补齐不得冲掉已生成的好图、在途任务防重复提交、迟到失败不得接管新一轮生成。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const raw = readFileSync(fileURLToPath(new URL('./localCharacters.ts', import.meta.url)), 'utf8')
  // ../utils/errorMessage 无运行时依赖，直接内联：data: URL 模块解析不了相对路径
  .replace(
    /import\s*\{\s*toErrorMessage\s*\}\s*from\s*'\.\.\/utils\/errorMessage';/,
    `function toErrorMessage(err) {
  if (err instanceof Error) return err.message;
  if (err !== null && typeof err === 'object' && 'message' in err) return String(err.message);
  return String(err);
}`,
  );
// 用正则而非字面量匹配 import：仓库是 CRLF，多行字面量会静静匹配不上，桩失效后报错误导人
const stubbed = raw.replace(
  /import\s*\{[^}]*\}\s*from\s*'\.\/localAssetShared';/,
  `const activePath = () => (globalThis.__noProject ? null : 'test://proj');
   const resolvePath = async () => (globalThis.__noProject ? null : 'test://proj');
   const assertProject = () => true;
   const loadRestDoc = async (_p, name) => structuredClone(globalThis.__docs?.[name] ?? { items: [], nextId: 1 });
   const saveRestDoc = (_p, name, doc) => { globalThis.__docs = globalThis.__docs || {}; globalThis.__docs[name] = structuredClone(doc); };
   const findById = (items, id) => items.find((it) => Number(it?.id) === Number(id));
   const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status });
   const normalizeKeys = (value) => value;
   const pickTextModel = async () => ({ id: 'text', type: 'TEXT' });
   const chatJson = async () => ({});
   const genImageToUrl = async (opts) => {
     globalThis.__genCalls.push(opts);
     if (globalThis.__genFails) throw new Error(globalThis.__genFails);
     return String(opts.nameHint).split('_').pop() + '.png';
   };
   const submitGenJob = (opts) => { globalThis.__jobs.push(opts); return 'job-' + globalThis.__jobs.length; };
   const isAssetJobRunning = (jobId) => !!jobId && (globalThis.__runningJobs || []).includes(String(jobId));`,
);
assert.equal(stubbed.includes("'./localAssetShared'"), false, '未能替换 localCharacters.ts 的 localAssetShared 依赖');

const js = ts.transpileModule(stubbed, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));
const { routeCharacters, resolveTargetViews } = mod;

const stateUrl = new URL('http://local/api/characters/1/states/2/generate-views');
const characterUrl = new URL('http://local/api/characters/1/generate-views');
const now = () => new Date().toISOString();

/** 初始状态默认文档：三视图只有一张，另两张缺失（模拟上一轮半途失败） */
function docs(base = {}) {
  return {
    characters: { nextId: 2, items: [{ id: 1, name: '老李', project_id: 1, base_appearance: '黑发青年，身材瘦削', ...base.character }] },
    characterStates: {
      nextId: 5,
      items: [{
        id: 2, character_id: 1, project_id: 1, name: '初始状态', is_base_model: true,
        appearance: '黑发青年', front_view_url: 'front.png', side_view_url: '', back_view_url: '',
        image_url: 'front.png', generation_status: 'failed', generation_error: '厂商返回 503',
        generation_job_id: 'job-old', updated_at: now(), ...base.state,
      }],
    },
    referenceImages: {
      nextId: (base.references || []).reduce((max, ref) => Math.max(max, Number(ref?.id) + 1), 12),
      items: base.references || [],
    },
  };
}

function reset(doc = docs(), opts = {}) {
  globalThis.__docs = structuredClone(doc);
  globalThis.__jobs = [];
  globalThis.__genCalls = [];
  globalThis.__genFails = opts.fails || '';
  globalThis.__noProject = false;
  globalThis.__runningJobs = opts.running || [];
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const savedState = () => globalThis.__docs.characterStates.items[0];

/** 真实作业注册表在 run() 抛错时调用 onFail 回写；桩必须复现这条链路 */
async function runJob(job) {
  try {
    return { ok: true, value: await job.run() };
  } catch (error) {
    job.onFail?.(error);
    await tick();
    return { ok: false, error };
  }
}

test('regenerateOnly 解析：缺省全量、按请求取视图、去重、非法值退回全量', () => {
  assert.deepEqual(resolveTargetViews(undefined), ['front', 'side', 'back']);
  assert.deepEqual(resolveTargetViews(['side']), ['side']);
  assert.deepEqual(resolveTargetViews(['side', 'side', 'front']), ['side', 'front']);
  assert.deepEqual(resolveTargetViews(['top']), ['front', 'side', 'back'], '未知视图名不应被当成有效请求');
  assert.deepEqual(resolveTargetViews('front'), ['front', 'side', 'back'], '非数组必须退回全量');
});

test('历史工程初始状态旧称「白膜」：读取列表时归一为初始状态，不改磁盘数据', async () => {
  reset(docs({ state: { name: '白膜' } }));
  const res = await routeCharacters(new URL('http://local/api/characters/1/states'), 'GET', null);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.states[0].name, '初始状态');
  assert.equal(globalThis.__docs.characterStates.items[0].name, '白膜', '读取归一不得回写磁盘');
});

test('失败后只补缺失视图：正面保留原图，只重做侧面，设定图不回到空图', async () => {
  reset();
  const res = await routeCharacters(stateUrl, 'POST', { imageModel: 'm', regenerateOnly: ['side'] });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).views, ['side'], '回执必须说明本次只做哪几张');
  const job = globalThis.__jobs[0];
  assert.equal(job.workflowType, 'character_state_views_generation');
  assert.deepEqual(job.inputParams.views, ['side']);

  const ran = await runJob(job);
  assert.equal(ran.ok, true, ran.error?.message);
  assert.deepEqual(ran.value, { front: 'front.png', side: 'side.png', back: '', views: ['side'] });
  assert.equal(globalThis.__genCalls.length, 1, '按视图重做不该把三张全部再付费生成一次');
  assert.notEqual(globalThis.__genCalls[0].skipArtStyle, true, '初始状态与初始状态变种图一样统一应用工程画风（画风由设置注入）');
  assert.equal(globalThis.__genCalls[0].refImageUrls, undefined, '初始状态自身不需要参考图');

  const saved = savedState();
  assert.equal(saved.front_view_url, 'front.png', '未请求的视图不得被覆盖');
  assert.equal(saved.side_view_url, 'side.png');
  assert.equal(saved.image_url, 'front.png', '本次没重做正面时设定图沿用原图');
  assert.equal(saved.generation_status, 'completed');
  assert.equal(saved.generation_error, null, '成功后必须清掉上一轮失败原因');
});

test('初始状态有参考图时自动传图：旧开关关闭或图片标记禁用也不影响实际调用', async () => {
  reset(docs({
    character: { use_reference_images: false },
    state: { use_reference_images: false },
    references: [{ id: 11, asset_type: 'character', asset_id: 1, image_url: 'reference.png', is_enabled: false }],
  }));
  const res = await routeCharacters(stateUrl, 'POST', { imageModel: 'm' });
  assert.equal(res.status, 200);
  const ran = await runJob(globalThis.__jobs[0]);
  assert.equal(ran.ok, true, ran.error?.message);
  assert.equal(globalThis.__genCalls.length, 3);
  for (const call of globalThis.__genCalls) assert.deepEqual(call.refImageUrls, ['reference.png']);
});

test('初始状态参考图优先于旧角色参考图', async () => {
  reset(docs({ references: [
    { id: 11, asset_type: 'character', asset_id: 1, image_url: 'character-reference.png' },
    { id: 12, asset_type: 'character_state', asset_id: 2, image_url: 'base-state-reference.png' },
  ] }));
  const res = await routeCharacters(stateUrl, 'POST', { imageModel: 'm' });
  assert.equal(res.status, 200);
  await runJob(globalThis.__jobs[0]);
  for (const call of globalThis.__genCalls) assert.deepEqual(call.refImageUrls, ['base-state-reference.png']);
});

test('初始状态没有参考图时只走提示词：旧开关开启也不能凭空传图', async () => {
  reset(docs({ character: { use_reference_images: true }, state: { use_reference_images: true } }));
  await routeCharacters(stateUrl, 'POST', { imageModel: 'm' });
  await runJob(globalThis.__jobs[0]);
  assert.equal(globalThis.__genCalls.length, 3);
  for (const call of globalThis.__genCalls) assert.equal(call.refImageUrls, undefined);
});

test('角色本体降级生成同样自动使用已上传参考图', async () => {
  reset(docs({ references: [{ id: 11, asset_type: 'character', asset_id: 1, image_url: 'reference.png' }] }));
  const res = await routeCharacters(characterUrl, 'POST', { imageModel: 'm' });
  assert.equal(res.status, 200);
  await runJob(globalThis.__jobs[0]);
  assert.equal(globalThis.__genCalls.length, 3);
  for (const call of globalThis.__genCalls) assert.deepEqual(call.refImageUrls, ['reference.png']);
});

test('初始状态变种只按初始状态是否齐备调用参考图，不再受旧开关影响', async () => {
  const doc = docs({
    character: { use_reference_images: false },
    state: { front_view_url: 'front.png', side_view_url: 'side.png', back_view_url: 'back.png', generation_status: 'completed' },
  });
  doc.characterStates.items.push({
    id: 3, character_id: 1, project_id: 1, name: '战斗', is_base_model: false,
    appearance: '黑发青年', image_url: '', front_view_url: '', side_view_url: '', back_view_url: '',
    use_reference_images: false, generation_status: 'idle', updated_at: now(),
  });
  reset(doc);
  const res = await routeCharacters(new URL('http://local/api/characters/1/states/3/generate-views'), 'POST', { imageModel: 'm' });
  assert.equal(res.status, 200);
  await runJob(globalThis.__jobs[0]);
  assert.deepEqual(globalThis.__genCalls[0].refImageUrls, ['front.png']);
  assert.ok(globalThis.__genCalls[1].refImageUrls.includes('front.png'));
  assert.ok(globalThis.__genCalls[2].refImageUrls.includes('front.png'));
});

test('初始状态变种参考图优先并保留初始状态视角与正面一致性锚点', async () => {
  const doc = docs({
    state: { front_view_url: 'front.png', side_view_url: 'side.png', back_view_url: 'back.png', generation_status: 'completed' },
    references: [
      { id: 11, asset_type: 'character', asset_id: 1, image_url: 'character-reference.png' },
      { id: 12, asset_type: 'character_state', asset_id: 3, image_url: 'state-reference.png' },
    ],
  });
  doc.characterStates.items.push({
    id: 3, character_id: 1, project_id: 1, name: '战斗', is_base_model: false,
    appearance: '黑发青年', image_url: '', front_view_url: '', side_view_url: '', back_view_url: '',
    generation_status: 'idle', updated_at: now(),
  });
  reset(doc);
  const res = await routeCharacters(new URL('http://local/api/characters/1/states/3/generate-views'), 'POST', { imageModel: 'm' });
  assert.equal(res.status, 200);
  await runJob(globalThis.__jobs[0]);
  assert.deepEqual(globalThis.__genCalls[0].refImageUrls, ['state-reference.png', 'front.png']);
  assert.deepEqual(globalThis.__genCalls[1].refImageUrls, ['state-reference.png', 'side.png', 'front.png']);
  assert.deepEqual(globalThis.__genCalls[2].refImageUrls, ['state-reference.png', 'back.png', 'front.png']);
  assert.match(globalThis.__genCalls[1].prompt, /已上传的初始状态变种设定/);
  assert.ok(globalThis.__genCalls.every(call => !call.refImageUrls.includes('character-reference.png')));
});

test('复制初始状态变种会复制初始状态变种参考图且保留原记录', async () => {
  const doc = docs({ references: [
    { id: 11, asset_type: 'character', asset_id: 1, image_url: 'character-reference.png' },
    { id: 12, asset_type: 'character_state', asset_id: 2, image_url: 'state-reference.png' },
  ] });
  reset(doc);
  const res = await routeCharacters(new URL('http://local/api/characters/1/states/2/duplicate'), 'POST', { newName: '初始状态副本' });
  assert.equal(res.status, 200);
  const cloneId = (await res.json()).state.id;
  const refs = globalThis.__docs.referenceImages.items;
  assert.equal(refs.length, 3);
  assert.equal(refs.filter(ref => ref.asset_type === 'character').length, 1);
  assert.equal(refs.filter(ref => ref.asset_type === 'character_state' && ref.asset_id === 2).length, 1);
  const copied = refs.find(ref => ref.asset_type === 'character_state' && ref.asset_id === cloneId);
  assert.equal(copied.image_url, 'state-reference.png');
  assert.notEqual(copied.id, 12);
});

test('删除初始状态变种只清理该初始状态变种参考图，不碰角色图和其他初始状态变种图', async () => {
  reset(docs({ references: [
    { id: 11, asset_type: 'character', asset_id: 1, image_url: 'character-reference.png' },
    { id: 12, asset_type: 'character_state', asset_id: 2, image_url: 'delete-me.png' },
    { id: 13, asset_type: 'character_state', asset_id: 3, image_url: 'keep-me.png' },
  ] }));
  const res = await routeCharacters(new URL('http://local/api/characters/1/states/2'), 'DELETE', null);
  assert.equal(res.status, 200);
  assert.deepEqual(globalThis.__docs.referenceImages.items.map(ref => ref.id), [11, 13]);
});

test('作业失败必须落库：写入 failed 与失败原因，界面和智能体才有重新生成的依据', async () => {
  reset(docs({ state: { front_view_url: '', generation_status: 'generating', generation_job_id: '' } }), { fails: '出图超时' });
  const res = await routeCharacters(stateUrl, 'POST', { imageModel: 'm' });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.deepEqual(payload.views, ['front', 'side', 'back'], '三张都缺时按整套重做');

  const ran = await runJob(globalThis.__jobs[0]);
  assert.equal(ran.ok, false);
  const saved = savedState();
  assert.equal(saved.generation_status, 'failed', '失败终态若不落库，记录会永远停在生成中');
  assert.match(saved.generation_error, /出图超时/, '失败原因必须可读，不能只剩一个红色标签');
});

test('提交即登记本次任务号并清空上一轮失败原因：秒失败也能把原因写回记录', async () => {
  reset(docs({ state: { generation_status: 'idle', generation_error: '厂商返回 503', generation_job_id: 'job-old' } }));
  await routeCharacters(stateUrl, 'POST', { imageModel: 'm' });
  const saved = savedState();
  assert.equal(saved.generation_status, 'generating');
  assert.equal(saved.generation_job_id, 'job-1', '任务号必须同步登记，异步补登记会让秒失败认领不上');
  assert.equal(saved.generation_error, null, '新一轮开始前必须清掉上一轮失败原因');
});

test('在途任务挡住重复提交：返回 409 且不再排第二个作业', async () => {
  reset(docs({ state: { generation_status: 'generating', generation_job_id: 'job-1', generation_error: null } }), { running: ['job-1'] });
  const res = await routeCharacters(stateUrl, 'POST', { imageModel: 'm' });
  assert.equal(res.status, 409);
  const payload = await res.json();
  assert.equal(payload.code, 'GENERATION_IN_PROGRESS');
  assert.equal(globalThis.__jobs.length, 0, '并发出图会双倍付费且互相覆盖回写，必须一次都不提交');
  assert.equal(savedState().generation_status, 'generating', '被拦住时不得把在途任务改成失败');
});

test('迟到的失败不得接管新一轮生成：任务号不匹配就不回写', async () => {
  reset(docs({ state: { generation_status: 'generating', generation_job_id: '', generation_error: null } }));
  await routeCharacters(stateUrl, 'POST', { imageModel: 'm' });
  const staleJob = globalThis.__jobs[0];
  assert.ok(staleJob);
  // 模拟新一轮任务已接管同一记录后，旧任务的失败回调迟到抵达
  globalThis.__docs.characterStates.items[0].generation_job_id = 'job-2';
  staleJob.onFail(new Error('上一轮超时'));
  await tick();
  const saved = savedState();
  assert.equal(saved.generation_status, 'generating', '迟到失败不得改写新一轮生成中');
  assert.equal(saved.generation_error || '', '', '迟到失败不得写入失败原因');
});

test('删除初始状态图后回到未生成：不能保留已生成/失败，否则界面状态与实际媒体矛盾', async () => {
  reset();
  const res = await routeCharacters(new URL('http://local/api/characters/1/states/2/base-model-image'), 'DELETE', null);
  assert.equal(res.status, 200);
  const saved = savedState();
  assert.equal(saved.generation_status, 'idle');
  assert.equal(saved.generation_error, null);
  assert.equal(saved.front_view_url, null);
});

test('删除角色级联清理状态/服装/参考图，不留下孤儿资产', async () => {
  const doc = docs({
    references: [
      { id: 11, asset_type: 'character', asset_id: 1, image_url: 'ref.png' },
      { id: 12, asset_type: 'character_state', asset_id: 2, image_url: 'state.png' },
      { id: 13, asset_type: 'prop', asset_id: 5, image_url: 'prop.png' },
    ],
  });
  doc.costumes = { nextId: 3, items: [{ id: 1, character_id: 1, name: '棉袄' }, { id: 2, character_id: 9, name: '别人的' }] };
  reset(doc);
  const res = await routeCharacters(new URL('http://local/api/characters/1'), 'DELETE', { project_id: 1 });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.statesRemoved, 1);
  assert.equal(payload.costumesRemoved, 1);
  const saved = globalThis.__docs;
  assert.equal(saved.characters.items.length, 0);
  assert.equal(saved.characterStates.items.length, 0);
  assert.deepEqual(saved.costumes.items.map((c) => c.id), [2], '只删该角色的服装');
  assert.deepEqual(saved.referenceImages.items.map((r) => r.id), [13], '只删角色与初始状态变种参考图');
});

test('删除不存在的角色返回 404，不误删其他数据', async () => {
  const doc = docs();
  doc.costumes = { nextId: 1, items: [] };
  reset(doc);
  const res = await routeCharacters(new URL('http://local/api/characters/99'), 'DELETE', {});
  assert.equal(res.status, 404);
  assert.equal(globalThis.__docs.characters.items.length, 1);
  assert.equal(globalThis.__docs.characterStates.items.length, 1);
});

test('角色本体降级路径同样落库失败原因并挡住并发提交', async () => {
  reset(docs({ character: { generation_status: 'idle', generation_error: null, generation_job_id: '' } }), { fails: '额度不足' });
  await routeCharacters(characterUrl, 'POST', { imageModel: 'm' });
  const ran = await runJob(globalThis.__jobs[0]);
  assert.equal(ran.ok, false);
  assert.equal(globalThis.__docs.characters.items[0].generation_status, 'failed');
  assert.match(globalThis.__docs.characters.items[0].generation_error, /额度不足/);

  reset(docs({ character: { generation_status: 'generating', generation_job_id: 'job-7' } }), { running: ['job-7'] });
  const blocked = await routeCharacters(characterUrl, 'POST', { imageModel: 'm' });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, 'GENERATION_IN_PROGRESS');
  assert.equal(globalThis.__jobs.length, 0, '本体降级路径同样不能重复提交第二个作业');
});

test('没有本地工程时返回 400，绝不静默丢弃请求', async () => {
  reset();
  globalThis.__noProject = true;
  const res = await routeCharacters(stateUrl, 'POST', { imageModel: 'm' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).message, /未打开本地工程/);
});

test('初始状态变种快捷参数（表情/姿态/光线/时间/天气/补充）都会进入三视图提示词', () => {
  const prompts = mod.buildStatePrompts(
    { base_appearance: '七十岁老人' },
    {
      appearance: '', outfit: '灰色长衫',
      expression: '平静', pose: '站立', lighting: '霓虹',
      time_of_day: '深夜', weather: '雨', prompt_extra: '手持油灯',
    },
  );
  for (const view of ['front', 'side', 'back']) {
    for (const keyword of ['平静', '站立', '霓虹', '深夜', '雨', '手持油灯']) {
      assert.ok(prompts[view].includes(keyword), `${view} 提示词缺少「${keyword}」`);
    }
  }
});

test('用户自定义属性变量进入三视图提示词，数组与 JSON 字符串都能解析', () => {
  const prompts = mod.buildStatePrompts(
    { base_appearance: '七十岁老人' },
    { appearance: '', custom_attributes: [{ key: '情绪', value: '紧张' }, { key: '积雪', value: '' }] },
  );
  for (const view of ['front', 'side', 'back']) {
    assert.ok(prompts[view].includes('情绪：紧张'), `${view} 缺少自定义属性内容`);
    assert.ok(prompts[view].includes('积雪'), `${view} 缺少无值属性名`);
  }
  const stored = mod.buildStatePrompts(
    { base_appearance: '七十岁老人' },
    { appearance: '', custom_attributes: '[{"key":"天气","value":"暴雨"}]' },
  );
  assert.ok(stored.front.includes('天气：暴雨'), '工程文档里以 JSON 字符串存储的属性也要拼进提示词');
  assert.ok(!stored.front.includes('白色背景'), '天气类属性应改成呼应氛围的简洁背景');
});

test('初始状态提示词保留日常服饰，只清洗武器与手持剧情道具', () => {
  const prompts = mod.buildBaseModelPrompts({
    base_appearance: '七十岁老人，瘦，穿深灰色旧毛衣，袖口松垮起球，手上青筋明显，腰里别着一把匕首',
  });
  for (const view of ['front', 'side', 'back']) {
    assert.ok(prompts[view].includes('旧毛衣'), `${view} 应保留日常服饰（初始状态=日常服饰三视图）`);
    assert.ok(prompts[view].includes('七十岁老人'), `${view} 应保留体貌`);
    assert.ok(!prompts[view].includes('匕首'), `${view} 不应包含武器`);
  }
});

test('初始状态/初始状态变种提示词强调单一视角，不再出现「三视图」拼图指令', () => {
  const base = mod.buildBaseModelPrompts({ base_appearance: '七十岁老人' });
  for (const view of ['front', 'side', 'back']) {
    assert.ok(!base[view].includes('三视图'), `初始状态 ${view} 不应包含三视图`);
    assert.ok(base[view].includes('单一视角'), `初始状态 ${view} 应包含单一视角`);
  }
  const state = mod.buildStatePrompts({ base_appearance: '七十岁老人' }, { name: '测试' });
  for (const view of ['front', 'side', 'back']) {
    assert.ok(!state[view].includes('三视图'), `状态 ${view} 不应包含三视图`);
    assert.ok(state[view].includes('单一视角'), `状态 ${view} 应包含单一视角`);
  }
});

test('初始状态提示词呈现日常形象，仍排除白人台/雕塑效果', () => {
  const prompts = mod.buildBaseModelPrompts({ base_appearance: '七十岁老人' });
  for (const view of ['front', 'side', 'back']) {
    assert.ok(prompts[view].includes('日常形象'), `${view} 应强调日常形象`);
    assert.ok(prompts[view].includes('人台模型'), `${view} 应排除人台模型效果`);
    assert.ok(!prompts[view].includes('素体衣'), `${view} 不应再出现旧素体衣概念`);
  }
});

test('存量描述里的画风词不进初始状态提示词：画风由工程设置统一注入', () => {
  const prompts = mod.buildBaseModelPrompts({
    base_appearance: '3D动画渲染角色，PBR材质，柔和全局光照与体积雾；二十六七岁女人，薄羽绒服，齐耳短发，常用浅色棉被把幼儿包在怀里。',
  });
  for (const view of ['front', 'side', 'back']) {
    assert.ok(!/3D|PBR|体积雾|全局光照/.test(prompts[view]), `${view} 不应携带存量画风词`);
    assert.ok(prompts[view].includes('薄羽绒服'), `${view} 应保留日常服饰`);
    assert.ok(prompts[view].includes('齐耳短发'), `${view} 应保留体貌`);
  }
});

test('动物角色初始状态走动物分支：不套真人模特/素体衣', () => {
  const prompts = mod.buildBaseModelPrompts({
    name: '猫',
    base_appearance: '灰白花色的短毛猫，体型中等偏瘦，四爪与胸口为白色，背与头为灰色虎斑纹，黄绿色眼睛，胡须长而向前，尾巴细长',
  });
  for (const view of ['front', 'side', 'back']) {
    assert.ok(prompts[view].includes('灰白花色的短毛猫'), `${view} 应保留物种体貌`);
    assert.ok(prompts[view].includes('写实动物摄影'), `${view} 应使用动物初始状态`);
    assert.ok(prompts[view].includes('不拟人化'), `${view} 应禁止拟人化`);
    assert.ok(!prompts[view].includes('真人模特'), `${view} 不应套人形模板`);
    assert.ok(!prompts[view].includes('素体衣'), `${view} 不应穿人类素体衣`);
    assert.ok(!prompts[view].includes('一个完整人物'), `${view} 不应要求单个人物`);
  }
});

test('动物背面提示词锁定正背面，并移除会把视角带回正面的五官线索', () => {
  const appearance = '灰白花色的短毛猫，体型中等偏瘦，四爪与胸口为白色，背与头为灰色虎斑纹，黄绿色眼睛，胡须长而向前，尾巴细长';
  const base = mod.buildBaseModelPrompts({ name: '猫', base_appearance: appearance });
  const state = mod.buildStatePrompts({ name: '猫', base_appearance: appearance }, { name: '初始状态', appearance });
  for (const [name, prompts] of [['初始状态', base], ['状态', state]]) {
    for (const keyword of ['严格正背面', '相机位于动物正后方', '背对镜头', '不要出现眼睛', '面部或胸口', '禁止回眸', '3/4侧身']) {
      assert.ok(prompts.back.includes(keyword), `${name}背面提示词缺少「${keyword}」`);
    }
  }
  assert.ok(!base.back.includes('黄绿色眼睛'), '初始状态背面不应出现正面瞳色线索');
  assert.ok(!base.back.includes('胡须长而向前'), '初始状态背面不应出现正面胡须线索');
  assert.ok(!base.back.includes('眼睛质感'), '初始状态背面不应强调正面眼睛质感');
  assert.ok(!base.back.includes('五官与瞳色'), '初始状态背面不应强调正面五官与瞳色');
  assert.ok(!base.back.includes('表情中性'), '初始状态背面不应要求可见面部表情');
  assert.ok(!state.back.includes('黄绿色眼睛'), '状态背面不应出现正面瞳色线索');
  assert.ok(!state.back.includes('胡须长而向前'), '状态背面不应出现正面胡须线索');
  assert.ok(base.front.includes('黄绿色眼睛'), '初始状态正面仍应保留瞳色特征');
  assert.ok(state.front.includes('黄绿色眼睛'), '状态正面仍应保留瞳色特征');
});

test('动物标签/动物状态走动物分支', () => {
  const tagged = mod.buildBaseModelPrompts({ name: '小白', tags: '主角,动物', base_appearance: '圆脸短耳' });
  for (const view of ['front', 'side', 'back']) {
    assert.ok(tagged[view].includes('写实动物摄影'), `${view} 动物标签应触发动物分支`);
  }
  const states = mod.buildStatePrompts({ name: '猫', base_appearance: '短毛猫' }, { name: '雨夜', outfit: '' });
  for (const view of ['front', 'side', 'back']) {
    assert.ok(states[view].includes('不拟人化'), `${view} 动物状态应禁止拟人化`);
    assert.ok(!states[view].includes('突出人物'), `${view} 动物状态不应突出人物`);
    assert.ok(!states[view].includes('一个完整人物'), `${view} 动物状态不应要求单个人物`);
  }
});

test('拟人角色（猫娘/兽人）仍走人形分支，人类外貌里出现动物比喻不误判', () => {
  const anthro = mod.buildBaseModelPrompts({ name: '阿狸', base_appearance: '猫娘，兽耳少女，猫尾巴' });
  assert.ok(anthro.front.includes('日常形象'));
  assert.ok(!anthro.front.includes('写实动物摄影'));
  assert.equal(mod.detectCharacterKind({ name: '林晚', base_appearance: '二十多岁女性，猫眼般锐利的眼睛' }), 'human');
});
