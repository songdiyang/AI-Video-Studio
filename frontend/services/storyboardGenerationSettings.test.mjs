/** 工程设置 → 分镜生成链路回归：node --test services/storyboardGenerationSettings.test.mjs
 *
 * 守住三件事：
 *  1) 美术风格硬约束前置注入，并清洗提示词里与之冲突的「写实/胶片」存量词；
 *  2) 工程图片分辨率真正落到出图尺寸（不再恒为 1MP）；
 *  3) 分镜拆分在源头就把工程美术风格作为硬约束交给文本模型。
 * 做法与 localScripts.writer.test.mjs 一致：转译真实模块执行，只桩掉模型与持久化。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const MODS = {};
globalThis.__mods = MODS;
globalThis.window = { dispatchEvent: () => {} };
globalThis.CustomEvent = globalThis.CustomEvent
  || class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } };
globalThis.__store = {};
globalThis.__chats = [];

async function loadTs(file, { as, stubs = {}, remotes = {} } = {}) {
  let source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
  source = source.replace(
    /import\s*\{\s*toErrorMessage\s*\}\s*from\s*'\.\.\/utils\/errorMessage';/,
    `function toErrorMessage(err) {
  if (err instanceof Error) return err.message;
  if (err !== null && typeof err === 'object' && 'message' in err) return String(err.message);
  return String(err);
}`,
  );
  for (const [spec, code] of Object.entries(stubs)) {
    const re = new RegExp(`import\\s*\\{[^}]*\\}\\s*from\\s*'\\./${spec}';`, 'g');
    assert.ok(re.test(source), `${file} 未找到 ./${spec} 依赖（import 形态变了要同步改测试）`);
    let first = true;
    source = source.replace(re, () => { if (first) { first = false; return code; } return ''; });
  }
  for (const [spec, modName] of Object.entries(remotes)) {
    const re = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*'\\./${spec}';`, 'g');
    const matched = re.exec(source);
    assert.ok(matched, `${file} 未找到 ./${spec} 依赖（import 形态变了要同步改测试）`);
    const names = matched[1].split(',').map((r) => r.trim()).filter((r) => r && !r.startsWith('type '))
      .map((r) => r.split(/\s+as\s+/).pop().trim());
    let first = true;
    source = source.replace(re, () => { if (first) { first = false; return `const { ${names.join(', ')} } = globalThis.__mods.${modName};`; } return ''; });
  }
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));
  if (as) MODS[as] = mod;
  return mod;
}

const STORE_FOR_SETTINGS = `
  const readProjectDoc = async (id, name, def) => structuredClone(globalThis.__store['test://p' + Number(id) + '#' + name] ?? def);
  const writeProjectDoc = async (id, name, data) => { globalThis.__store['test://p' + Number(id) + '#' + name] = structuredClone(data); return true; };
`;
const STORE_FOR_STORYBOARDS = `
  const readDoc = async (p, name, def) => structuredClone(globalThis.__store[p + '#' + name] ?? def);
  const writeDoc = (p, name, data) => { globalThis.__store[p + '#' + name] = structuredClone(data); };
  const resolveLocalPath = async (id) => (Number(id) > 0 ? 'test://p' + Number(id) : null);
  const getActiveProjectPath = () => null;
`;
const LOCAL_API_FOR_AI = `
  const isTauri = () => false;
  const getApiBase = () => 'https://ark.test';
  const dashscopeRoot = (base) => base;
  const isQianwenMaas = () => false;
  const listAIModelConfigs = async () => [];
`;
const LOCAL_AI_FOR_STORYBOARDS = `
  const resolveModel = async () => ({ model_name: 'text-test', type: 'TEXT', api_key: 'k' });
  const getOfflineModels = async () => [{ model_name: 'text-test', type: 'TEXT', api_key: 'k' }];
  const chatText = async ({ messages }) => {
    globalThis.__chats.push({ system: String(messages?.[0]?.content || ''), user: String(messages?.[1]?.content || '') });
    return { content: JSON.stringify({ scenes: [{ title: 't', description: 'd', video_prompt: 'v', first_frame_prompt: 'f', last_frame_prompt: 'l', dialogues: [], characters: [], props: [], location: '书店', shotType: '中景', duration: 3 }] }) };
  };
`;

test('美术风格硬约束前置并清洗冲突词；工程风格自身含写实/胶片时不误伤', async () => {
  await loadTs('./writerStyle.ts', { as: 'writerStyle' });
  const settings = await loadTs('./projectSettings.ts', { as: 'settings', stubs: { localStore: STORE_FOR_SETTINGS }, remotes: { writerStyle: 'writerStyle' } });
  const anime = '日系动画赛璐璐上色，线条干净利落';
  const out = settings.applyArtStyleConstraint('旧书店内景，电影感写实画面，空气里有浮尘，35mm胶片质感', anime);
  assert.ok(out.startsWith(`【美术风格硬约束】${anime}。`), '风格必须前置而非末尾追加');
  assert.ok(!out.includes('写实'), '冲突的写实词必须被清洗');
  assert.ok(!out.includes('胶片质感'), '冲突的胶片词必须被清洗');
  assert.ok(out.includes('空气里有浮尘'), '非风格内容不得被误删');
  const realistic = settings.applyArtStyleConstraint('旧书店内景，写实画面', '写实电影质感，轻微胶片颗粒');
  assert.ok(realistic.includes('写实画面'), '工程风格本就是写实时不得清洗写实词');
  assert.equal(settings.applyArtStyleConstraint('原样', ''), '原样', '未限定风格时提示词保持原样');
});

test('工程图片分辨率落到出图尺寸：1080p/4K 不再恒为 1MP', async () => {
  const ai = await loadTs('./localAI.ts', { stubs: { localApi: LOCAL_API_FOR_AI } });
  const model = { model_name: 'seedream-test', type: 'IMAGE', api_key: 'k' };
  const sizeOf = async (resolution) => {
    const step = await ai.buildImageTaskStep(model, { prompt: 'p', aspectRatio: '16:9', resolution });
    return JSON.parse(step.submit.body).size;
  };
  assert.equal(await sizeOf('1080p'), '1920x1080');
  assert.equal(await sizeOf('4K'), '3840x2160');
  assert.equal(await sizeOf('720p'), '1280x720');
  assert.equal(await sizeOf(undefined), '1376x776', '未设置分辨率时保持原有 1MP 默认');
  const portrait = await ai.buildImageTaskStep(model, { prompt: 'p', aspectRatio: '9:16', resolution: '1080p' });
  assert.equal(JSON.parse(portrait.submit.body).size, '1080x1920');
});

test('分镜拆分注入工程画风语境：仅用于生成，禁止写进资源简述', async () => {
  await loadTs('./writerStyle.ts', { as: 'writerStyle' });
  await loadTs('./projectSettings.ts', { as: 'settings', stubs: { localStore: STORE_FOR_SETTINGS }, remotes: { writerStyle: 'writerStyle' } });
  await loadTs('./sceneDialogues.ts', { as: 'sceneDialogues' });
  globalThis.__store['test://p7#projectSettings'] = { artStyle: 'anime-japanese', artStylePrompt: '日系动画赛璐璐上色，低饱和暖褐与灰绿色调' };
  const sb = await loadTs('./localStoryboards.ts', {
    stubs: {
      localStore: STORE_FOR_STORYBOARDS,
      localAI: LOCAL_AI_FOR_STORYBOARDS,
      localScripts: `const resolveScriptReferences = async (list) => list;`,
      localRest: `const restStore = { loadDoc: async () => ({ items: [], nextId: 1 }), saveDoc: () => {} };`,
    },
    remotes: { projectSettings: 'settings', writerStyle: 'writerStyle', sceneDialogues: 'sceneDialogues' },
  });
  globalThis.__chats.length = 0;
  const res = await sb.routeAutoGenerate(new URL('http://local/api/storyboards/auto-generate/project/7'), 'POST', {
    referenceScriptContent: '老人走进深夜书店。', episodeNumber: 1,
  });
  assert.ok(res, '拆分路由必须命中');
  assert.equal(globalThis.__chats.length, 1);
  const user = globalThis.__chats[0].user;
  assert.ok(user.includes('【工程统一美术风格（仅用于生成，由系统注入）】日系动画赛璐璐上色'), '拆分提示词必须带工程画风语境');
  assert.ok(user.includes('不得写入画风'), '画风由系统生成时注入，资源简述不得携带画风词');
  assert.ok(!user.includes('必须体现该风格'), '旧版「必须体现」会把画风写进资源卡片');
});
