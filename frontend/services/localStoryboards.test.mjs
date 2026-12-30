/** 分镜拆分资源补齐回归：node --test services/localStoryboards.test.mjs
 *
 * 守住一个已发生的真实问题：AI 助手触发 auto_storyboard 时只带 scriptId + 参考正文，
 * 不带 projectId。若后端把「有正文」当成「无需读剧本元数据」，工程归属就为空，
 * 角色/影棚/环境/建筑/道具补齐会整段静默跳过，分镜里明明有资源引用，资源面板却是空的。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

globalThis.__store = {};
globalThis.__mods = {};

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
  if (as) globalThis.__mods[as] = mod;
  return mod;
}

const STORE = `
  const readDoc = async (p, name, def) => structuredClone(globalThis.__store[p + '#' + name] ?? def);
  const writeDoc = (p, name, data) => { globalThis.__store[p + '#' + name] = structuredClone(data); };
  const resolveLocalPath = async (id) => (Number(id) > 0 ? 'test://p' + Number(id) : null);
  const getActiveProjectPath = () => 'test://p7';
`;

const LOCAL_AI = `
  const resolveModel = async () => ({ model_name: 'text-test', type: 'TEXT', api_key: 'k' });
  const getOfflineModels = async () => [{ model_name: 'text-test', type: 'TEXT', api_key: 'k' }];
  const chatText = async (opts) => {
    (globalThis.__chatCalls ||= []).push(opts.messages);
    return { content: JSON.stringify({
    scenes: [
      { title: '门口', description: '吴敌在单元门口读守则', characters: ['吴敌'], props: ['守则'], location: '幸福里小区三号楼单元门口', dialogues: [], duration: 3 },
      { title: '办公室', description: '吴敌在办公室继续读守则', characters: ['吴敌'], props: ['守则'], location: '幸福里社区居委会办公室', dialogues: [], duration: 3 }
    ],
    characters: [{ name: '吴敌', description: '寸头，灰夹克，左手拎塑料袋' }],
    locations: [
      { name: '幸福里小区三号楼单元门口', description: '老小区单元门口，铁门绿漆起皮',
        environmentNames: ['老旧小区'], buildings: [{ name: '三号楼', view: 'exterior' }] },
      { name: '幸福里社区居委会办公室', description: '四张折叠桌拼在一起',
        environmentNames: ['社区办公室环境'], buildings: [{ name: '居委会', view: 'interior' }] }
    ],
    environments: [
      { name: '老旧小区', description: '九十年代老小区', terrainType: '城市' },
      { name: '社区办公室环境', description: '荧光灯室内', terrainType: '室内' }
    ],
    buildings: [
      { name: '三号楼', description: '六层砖混居民楼', interiorExterior: 'both' },
      { name: '居委会', description: '一层办公室', interiorExterior: 'both' }
    ],
    props: [{ name: '守则', description: 'A4纸打印的住户守则' }]
  }) } };
`;

const REST_STORE = `
  const restStore = {
    loadDoc: async (p, doc) => {
      const raw = (await readDoc(p, doc, {})) || {};
      const items = Array.isArray(raw.items) ? raw.items : [];
      const maxId = items.reduce((mx, it) => Math.max(mx, Number(it?.id) || 0), 0);
      return { nextId: Math.max(Number(raw.nextId) || 1, maxId + 1), items };
    },
    saveDoc: (p, doc, value) => { writeDoc(p, doc, value); },
  };
`;

async function loadStoryboardsModule() {
  await loadTs('./sceneDialogues.ts', { as: 'sceneDialogues' });
  return loadTs('./localStoryboards.ts', {
    stubs: {
      localStore: STORE,
      localAI: LOCAL_AI,
      localScripts: 'const resolveScriptReferences = async (list) => list;',
      projectSettings: "const loadEffectiveWriter = async () => ({ writer: null });\nconst loadEffectiveArtStylePrompt = async () => globalThis.__artStyle || '';",
      writerStyle: 'const writerVoiceDigest = () => \'\';',
      localRest: REST_STORE,
    },
    remotes: { sceneDialogues: 'sceneDialogues' },
  });
}

async function splitWithStoryboard(script) {
  globalThis.__store = {
    'test://p7#scripts': { nextId: 2, scripts: [script] },
  };
  const sb = await loadStoryboardsModule();
  const res = await sb.routeAutoGenerate(
    new URL('http://local/api/storyboards/auto-generate-by-scene/1'),
    'POST',
    { textModel: 'text-test', referenceScriptContent: '完整剧本正文', conflictStrategy: 'skip' },
  );
  assert.ok(res, '拆分路由必须命中');
  assert.equal(res.status, 200);
  return res.json();
}

function assertResourcesWritten(result) {
  assert.equal(result.success, true);
  assert.equal(result.count, 2);
  assert.equal(result.createdCharacters, 1, '角色必须入库');
  assert.equal(result.createdLocations, 2, '影棚必须入库');
  assert.equal(result.createdEnvironments, 2, '环境必须入库');
  assert.equal(result.createdBuildings, 2, '建筑必须入库');
  assert.equal(result.createdProps, 1, '重复出现的道具必须入库');

  const chars = globalThis.__store['test://p7#characters'].items;
  assert.equal(chars.length, 1);
  assert.equal(chars[0].name, '吴敌');
  assert.equal(chars[0].appearance, '寸头，灰夹克，左手拎塑料袋');
  assert.equal(String(chars[0].project_id), '7', '资源必须归属到剧本所在工程');

  const states = globalThis.__store['test://p7#characterStates'].items;
  assert.equal(states.length, 1, '拆分新建角色时必须同时建立初始状态');
  assert.equal(states[0].is_base_model, true, '初始状态必须标记基础层');
  assert.equal(states[0].name, '初始状态');
  assert.equal(String(states[0].character_id), String(chars[0].id));
  assert.equal(states[0].appearance, '寸头，灰夹克，左手拎塑料袋', '初始状态形象取拆分产出的日常描述');
  assert.equal(states[0].generation_status, 'idle', '拆分不得自动付费出图');

  const studios = globalThis.__store['test://p7#studios'].items;
  assert.equal(studios.length, 2);
  assert.equal(studios[0].environment_ids.length, 1, '影棚必须绑定拆分出的环境');
  assert.equal(studios[0].building_ids.length, 1, '影棚必须绑定拆分出的建筑');

  const propsDoc = globalThis.__store['test://p7#props'];
  assert.equal(propsDoc.props.length, 1);
  assert.equal(propsDoc.props[0].name, '守则');
  assert.equal(String(propsDoc.props[0].project_id), '7');
}

test('只传 scriptId + 参考正文（AI 助手路径）时，资源仍按剧本归属工程补齐', async () => {
  const result = await splitWithStoryboard({
    id: 1, title: '测试剧本', content: '完整剧本正文', project_id: 7,
  });
  assertResourcesWritten(result);
});

test('剧本缺少 project_id 时，用调用方 body.projectId 补齐资源', async () => {
  globalThis.__store = {};
  await loadTs('./sceneDialogues.ts', { as: 'sceneDialogues' });
  const sb = await loadTs('./localStoryboards.ts', {
    stubs: {
      localStore: STORE,
      localAI: LOCAL_AI,
      localScripts: 'const resolveScriptReferences = async (list) => list;',
      projectSettings: "const loadEffectiveWriter = async () => ({ writer: null });\nconst loadEffectiveArtStylePrompt = async () => globalThis.__artStyle || '';",
      writerStyle: 'const writerVoiceDigest = () => \'\';',
      localRest: REST_STORE,
    },
    remotes: { sceneDialogues: 'sceneDialogues' },
  });
  globalThis.__store = {
    'test://p7#scripts': { nextId: 2, scripts: [{ id: 1, title: '旧剧本', content: '完整剧本正文' }] },
  };
  const res = await sb.routeAutoGenerate(
    new URL('http://local/api/storyboards/auto-generate-by-scene/1'),
    'POST',
    { textModel: 'text-test', projectId: 7, referenceScriptContent: '完整剧本正文', conflictStrategy: 'skip' },
  );
  assert.equal(res.status, 200);
  assertResourcesWritten(await res.json());
});

test('工程画风只做生成期注入：拆分提示词明确禁止把画风写进资源简述', async () => {
  globalThis.__artStyle = '3D 动画渲染，PBR 材质，柔和的全局光照与体积雾';
  globalThis.__chatCalls = [];
  try {
    const result = await splitWithStoryboard({ id: 1, title: '测试剧本', content: '完整剧本正文', project_id: 7 });
    assert.equal(result.success, true);
    const messages = globalThis.__chatCalls.at(-1) || [];
    const userPrompt = String(messages.find((m) => m.role === 'user')?.content || '');
    const systemPrompt = String(messages.find((m) => m.role === 'system')?.content || '');
    assert.ok(userPrompt.includes('仅用于生成，由系统注入'), '画风必须声明为生成期注入');
    assert.ok(userPrompt.includes('不得写入画风'), '必须禁止把画风写进资源简述');
    assert.ok(!userPrompt.includes('必须体现该风格'), '旧版“必须体现”会让资源卡片暴露画风词');
    assert.ok(systemPrompt.includes('画风统一由工程设置注入'), '系统规则也须禁止模型自行声明画风');
  } finally {
    globalThis.__artStyle = '';
  }
});