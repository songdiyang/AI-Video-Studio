import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// 无浏览器/付费依赖：执行真实草稿控制器和组件函数，模拟 Hook 生命周期、API、计时器及 Portal。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function environment() {
  let active;
  const api = {};
  const calls = [];
  const timers = new Map();
  let timerId = 0;
  const windows = new Map();
  const jsx = (type, props, key) => ({ type, props: props || {}, key });
  const same = (a, b) => a && b && a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
  const react = {
    useState(init) {
      const runner = active, index = runner.index++;
      if (!(index in runner.hooks)) {
        const record = { value: typeof init === 'function' ? init() : init };
        record.set = value => { const next = typeof value === 'function' ? value(record.value) : value; if (!Object.is(next, record.value)) { record.value = next; runner.changed = true; } };
        runner.hooks[index] = record;
      }
      const record = runner.hooks[index]; return [record.value, record.set];
    },
    useRef(value) { const runner = active, index = runner.index++; return runner.hooks[index] ||= { current: value }; },
    useCallback(value, deps) { const runner = active, index = runner.index++; if (!same(runner.hooks[index]?.deps, deps)) runner.hooks[index] = { value, deps }; return runner.hooks[index].value; },
    useEffect(fn, deps) {
      const runner = active, index = runner.index++;
      if (!same(runner.hooks[index]?.deps, deps)) { const old = runner.hooks[index]; runner.hooks[index] = { deps, cleanup: old?.cleanup }; runner.effects.push(() => { old?.cleanup?.(); runner.hooks[index].cleanup = fn(); }); }
    },
    useReducer(reducer, initial) { const [value, set] = react.useState(initial); const dispatch = react.useCallback(action => set(prev => reducer(prev, action)), []); return [value, dispatch]; },
  };
  react.useLayoutEffect = react.useEffect;
  react.default = react;
  const cache = new Map();
  const mockApi = new Proxy(api, { get(object, key) {
    if (key === '__esModule') return true;
    if (key === 'COSTUME_CATEGORIES') return ['日常', '战斗'];
    if (key === 'AGE_STAGES') return ['童年', '青年'];
    if (key === 'STATE_CATEGORIES') return [{ key: 'daily', label: '日常' }, { key: 'costume', label: '服装' }, { key: 'effect', label: '效果' }];
    if (key === 'getAuthToken') return () => 'mock-token';
    return (...args) => { calls.push([key, ...args]); return object[key] ? object[key](...args) : Promise.resolve({}); };
  } });
  function load(relative) {
    const filename = path.resolve(root, relative);
    if (cache.has(filename)) return cache.get(filename);
    const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
    const module = { exports: {} };
    const require = name => {
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (name === 'react-dom') return { createPortal: (child, target) => jsx('Portal', { children: child, target }) };
      if (name === '@heroui/react') return new Proxy({}, { get: (_, key) => key === 'useDisclosure'
        ? () => ({ isOpen: false, onOpen() {}, onOpenChange() {} })
        : key });
      if (name === 'lucide-react') return new Proxy({}, { get: (_, key) => key });
      if (name.includes('/services/')) return mockApi;
      // 本地 API 层依赖的统一异常文案工具：无需真加载，给同名实现即可
      if (name.includes('utils/errorMessage')) return { toErrorMessage: (err) => (err instanceof Error ? err.message : String(err?.message ?? err)) };
      if (name.includes('useWorkflow')) return { getActiveWorkflows: async () => ({ jobs: [] }), consumeWorkflow: async () => ({}) };
      if (name.includes('ToastContext')) return { useToast: () => ({ showToast() {} }) };
      if (name.includes('ConfirmContext')) return { useConfirm: () => ({ confirm: async () => true }) };
      if (name.includes('PreviewProvider')) return { usePreview: () => ({ openPreview() {} }) };
      if (name.includes('useAIModels')) return { useAIModels: () => ({ models: [], selected: { image: 'mock-image', text: 'mock-text' }, setSelected() {} }) };
      if (name.endsWith('resourceDraft') || name.endsWith('useResourceDraft')) return load(path.relative(root, path.resolve(path.dirname(filename), `${name}.ts`)));
      return { __esModule: true, default: name.split('/').at(-1) };
    };
    const context = { module, exports: module.exports, require, console, Promise, Set, Map, Object, JSON, Number, String, Array, Error,
      setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearTimeout: id => timers.delete(id),
      window: { addEventListener: (key, fn) => windows.set(key, fn), removeEventListener: key => windows.delete(key), dispatchEvent() {} },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
      fetch: async (...args) => { calls.push(['fetch', ...args]); return api.fetch ? api.fetch(...args) : { ok: true, json: async () => ({}) }; },
    };
    vm.runInNewContext(source, context, { filename }); cache.set(filename, module.exports); return module.exports;
  }
  class Runner {
    constructor(component, props) { this.component = component; this.props = props; this.hooks = []; this.effects = []; this.changed = true; }
    render() {
      let count = 0;
      do {
        if (++count > 30) throw new Error('组件重复注册或状态回传导致渲染循环');
        this.changed = false; this.index = 0; active = this;
        this.tree = this.component(this.props); active = undefined;
        const effects = this.effects.splice(0); effects.forEach(effect => effect());
      } while (this.changed);
      return this.tree;
    }
    unmount() { this.hooks.forEach(record => record.cleanup?.()); }
  }
  function mount(file, props) { const wrapper = load(file).default; const element = wrapper(props); const runner = new Runner(element.type, element.props); runner.render(); return runner; }
  function mountComponent(component, props) { const runner = new Runner(component, props); runner.render(); return runner; }
  return { load, mount, mountComponent, api, calls, timers };
}
const nodes = (node, predicate) => {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(child => nodes(child, predicate));
  return [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
};
/** HeroUI 按钮里多个插值子节点会被编译成数组，断言文本需先拼接 */
const label = node => Array.isArray(node.props?.children) ? node.props.children.map(String).join('') : String(node.props?.children ?? '');
const button = (runner, text) => nodes(runner.tree, node => node.type === 'Button' && label(node) === text)[0];
const panel = runner => nodes(runner.tree, node => node.type === 'ContentEditorPanel')[0];
const input = (runner, label) => nodes(runner.tree, node => node.props?.label === label && typeof node.props.onValueChange === 'function')[0];
const plain = value => JSON.parse(JSON.stringify(value));
const assetFile = 'components/AssetEditor/index.tsx';
const stateFile = 'views/AssetsManager/AssetModel/CharacterStateEditor.tsx';
const initial = { id: 7, project_id: 9, name: '旧名', description: '旧描述', image_url: 'media', unknown: { retained: true } };

for (const type of ['character', 'prop', 'studio', 'environment', 'building', 'costume', 'scene', 'script']) {
  test(`${type}：唯一底部面板、真实标签、稳定注册和白名单保存`, async () => {
    const env = environment(); let handle; const registrations = []; const saved = [];
    const props = { tabId: `asset-${type}-7`, assetType: type, initialData: initial, onClose() {}, editorPortalTarget: {}, onSaved: value => saved.push(value), onRegisterEditor: value => { handle = value; registrations.push(value); } };
    env.api.fetchCostume = async () => ({ ...initial, front_view_url: 'front', side_view_url: 'side', back_view_url: 'back' });
    const runner = env.mount(assetFile, props);
    const p = panel(runner);
    assert.ok(p); assert.equal(nodes(runner.tree, node => node.type === 'ContentEditorPanel').length, 1);
    assert.equal(p.props.tabs.some(tab => tab.id === 'prompts'), type === 'costume');
    assert.equal(p.props.tabs.some(tab => tab.id === 'states'), type === 'character');
    assert.equal(p.props.tabs.some(tab => tab.id === 'references'), type === 'prop');
    assert.equal(p.props.tabs.some(tab => tab.id === 'assembly'), ['scene', 'studio'].includes(type));
    assert.equal(input(runner, type === 'script' ? '剧本标题' : '名称'), undefined);
    panel(runner).props.onTitleChange('新名'); runner.render();
    assert.equal(panel(runner).props.title, '新名');
    const a = handle.flush(), b = handle.flush(); assert.equal(a, b); assert.equal(await a, true); runner.render();
    assert.equal(registrations.length, 1);
    assert.equal(saved.at(-1).id, 7); assert.equal(saved.at(-1).project_id, 9); assert.equal(saved.at(-1).image_url, 'media');
    const writes = env.calls.filter(([name]) => String(name).startsWith('update'));
    assert.ok(writes.length); assert.equal(writes[0][1], 7);
    if (type !== 'script') { assert.equal(writes[0][2].unknown, undefined); assert.equal(writes[0][2].name, '新名'); }
    if (!['costume', 'script'].includes(type)) assert.equal(writes[0][2].image_url, undefined);
    if (type === 'costume') assert.equal(writes[0][2].front_view_url, 'front');
    runner.unmount(); assert.equal(registrations.at(-1), null);
  });
}

test('角色内容与状态合并单页：无内容标签，角色描述/标签与状态编辑同屏', async () => {
  const env = environment(); let handle;
  env.api.fetchCharacter = async () => initial;
  env.api.fetchCharacterStates = async () => [{ ...initial, character_id: 7, name: '初始状态', is_base_model: true }];
  env.api.fetchCharacterCostumes = async () => ({ costumes: [] });
  const runner = env.mount(assetFile, { tabId: 'asset-character-7', assetType: 'character', initialData: initial, onClose() {}, editorPortalTarget: {}, onRegisterEditor: value => { handle = value; } });
  await tick(); runner.render();
  // 模拟 DOM ref 回调：Portal 宿主在真实浏览器里由 ref 注入，vm 环境需手动触发（含操作栏槽）。
  const injectRefs = tree => nodes(tree, node => node.type === 'div' && typeof node.props?.ref === 'function').forEach(node => node.props.ref({}));
  injectRefs(runner.tree); injectRefs(panel(runner).props.actions);
  runner.render(); await tick(); runner.render();
  const p = panel(runner);
  assert.deepEqual(plain(p.props.tabs.map(tab => tab.id)), ['states', 'scenes']);
  assert.equal(p.props.activeTab, 'states');
  const stateNode = nodes(runner.tree, node => node.props?.characterId === 7)[0];
  assert.ok(stateNode, '合并视图必须内嵌状态编辑器');
  assert.ok(stateNode.props.editorPortalTarget, '状态工作区必须挂进合并视图同屏滚动');
  assert.equal(stateNode.props.actionsPortalTarget, null, '状态操作已内置于工作区头部');
  const meta = stateNode.props.characterMeta;
  assert.ok(nodes(meta, node => node.props?.label === '角色描述').length, '角色描述作为角色分段注入');
  assert.ok(nodes(meta, node => node.props?.label === '角色标签（逗号分隔）').length, '角色标签作为角色分段注入');
  const desc = nodes(meta, node => node.props?.label === '角色描述' && typeof node.props.onValueChange === 'function')[0];
  desc.props.onValueChange('合并后的角色描述'); runner.render();
  assert.equal(await handle.flush(), true); runner.render();
  const write = env.calls.find(([name]) => name === 'updateCharacter');
  assert.equal(write[2].description, '合并后的角色描述');
  runner.unmount();
});

test('参考图不再显示启用开关，上传后始终可见删除入口并可删除', async () => {
  const env = environment();
  let images = [{ id: 11, asset_type: 'character', asset_id: 7, image_url: 'reference.png', is_enabled: false }];
  env.api.fetchReferenceImages = async () => images;
  env.api.deleteReferenceImage = async id => { assert.equal(id, 11); images = []; };
  const component = env.load('views/AssetsManager/AssetModel/ReferenceImageManager.tsx').default;
  const runner = env.mountComponent(component, { assetType: 'character', assetId: 7 });
  await tick(); runner.render();
  assert.equal(nodes(runner.tree, node => node.type === 'Switch').length, 0);
  assert.equal(nodes(runner.tree, node => node.props?.children === '使用参考图生成初始状态三视图').length, 0);
  assert.equal(nodes(runner.tree, node => node.props?.['aria-label'] === '禁用参考图').length, 0);
  const remove = nodes(runner.tree, node => node.props?.['aria-label'] === '删除设定图')[0];
  assert.ok(remove, '删除按钮必须常驻，不能只在悬停后出现');
  remove.props.onClick({ stopPropagation() {} });
  await tick(); runner.render();
  assert.equal(env.calls.some(([name, id]) => name === 'deleteReferenceImage' && id === 11), true);
  assert.ok(nodes(runner.tree, node => node.props?.['aria-label'] === '上传角色设定图')[0], '删除后应回到上传态');
  runner.unmount();
});

test('角色参考图并入状态编辑器：初始状态管理角色图，初始状态变种管理自己的初始状态变种图', async () => {
  const env = environment();
  const rows = [
    { ...initial, character_id: 3, name: '初始状态', is_base_model: true },
    { ...initial, id: 8, character_id: 3, name: '战斗', is_base_model: false },
  ];
  env.api.fetchCharacter = async () => initial;
  env.api.fetchCharacterStates = async () => rows;
  env.api.fetchCharacterCostumes = async () => ({ costumes: [] });
  const runner = env.mount(stateFile, { characterId: 3, projectId: 9, editorPortalTarget: {}, actionsPortalTarget: {} });
  await tick(); runner.render();

  const refsTab = nodes(runner.tree, node => node.type === 'button' && node.props?.children === '参考图')[0];
  assert.ok(refsTab, '参考图作为独立分段可达');
  refsTab.props.onClick(); runner.render();
  let manager = nodes(runner.tree, node => node.type === 'ReferenceImageManager')[0];
  assert.ok(manager, '状态编辑区内必须直接管理参考图');
  assert.equal(manager.props.assetType, 'character');
  assert.equal(manager.props.assetId, 3);

  const rail = nodes(runner.tree, node => node.props?.['aria-label'] === '切换到初始状态变种「战斗」')[0];
  assert.ok(rail, '左栏缩略图必须能一键切换初始状态变种');
  rail.props.onClick(); await tick(); runner.render();
  manager = nodes(runner.tree, node => node.type === 'ReferenceImageManager')[0];
  assert.equal(manager.props.assetType, 'character_state');
  assert.equal(manager.props.assetId, 8);
  assert.equal(nodes(runner.tree, node => String(node.props?.children ?? '').includes('自动分类')).length, 0, '自动分类芯片属冗余信息');
  assert.equal(nodes(runner.tree, node => String(node.props?.children ?? '').includes('在下方编辑区修改属性')).length, 0, '预览区重复标题栏应删除');
  runner.unmount();
});

test('null 宿主不挂旧表单；undefined 保留独立入口', () => {
  const env = environment();
  const props = { tabId: 'asset-prop-7', assetType: 'prop', initialData: initial, onClose() {} };
  const pending = env.mount(assetFile, { ...props, editorPortalTarget: null });
  assert.equal(panel(pending), undefined);
  const independent = env.mount(assetFile, props);
  assert.ok(panel(independent)); assert.equal(nodes(independent.tree, node => node.type === 'Portal').length, 0);
  pending.unmount(); independent.unmount();
});

test('在途回包不得覆盖后续输入，手动/自动 flush 串行排空且不覆盖媒体/未知字段', async () => {
  const env = environment(); const { ResourceDraft } = env.load('components/AssetEditor/resourceDraft.ts');
  const first = deferred(); const second = deferred(); const writes = [];
  const session = new ResourceDraft(initial, ['name', 'description'], async payload => { writes.push(plain(payload)); return writes.length === 1 ? first.promise : second.promise; });
  session.edit({ name: '第一稿', image_url: '非法修改' });
  const promise = session.flush(); assert.equal(promise, session.flush()); await tick();
  session.edit({ name: '第二稿' }); session.media({ image_url: 'new-media' });
  first.resolve({ name: '第一稿', image_url: 'old-response', unknown: 'bad' }); await tick();
  assert.equal(session.data.name, '第二稿'); assert.equal(writes.length, 2);
  second.resolve({ name: '第二稿' }); assert.equal(await promise, true);
  assert.equal(session.data.image_url, 'new-media'); assert.deepEqual(plain(session.data.unknown), initial.unknown);
  assert.equal(session.dirty, false); assert.equal(session.status, 'saved');
});

test('失败保留草稿、错误和重试，不触发生成，也不允许内部标签切换', async () => {
  const env = environment(); let handle;
  env.api.updateProp = async () => { throw new Error('offline'); };
  const runner = env.mount(assetFile, { tabId: 'asset-prop-7', assetType: 'prop', initialData: initial, onClose() {}, editorPortalTarget: {}, onRegisterEditor: value => { handle = value; } });
  panel(runner).props.onTitleChange('失败稿'); runner.render();
  assert.equal(await handle.flush(), false); runner.render();
  assert.equal(panel(runner).props.status, 'error'); assert.equal(panel(runner).props.title, '失败稿');
  panel(runner).props.onTabChange('properties'); await tick(); runner.render(); assert.equal(panel(runner).props.activeTab, 'content');
  const button = nodes(panel(runner).props.actions, node => node.props?.children === '生成道具设定图')[0];
  button.props.onPress(); await tick(); assert.equal(env.calls.some(([name]) => name === 'fetch'), false);
  env.api.updateProp = async () => ({ name: '失败稿' }); assert.equal(await handle.flush(), true); runner.render(); assert.equal(panel(runner).props.status, 'saved'); runner.unmount();
});

test('两秒自动保存使用最新输入，同目标父级 echo 不重置草稿', async () => {
  const env = environment();
  const props = { tabId: 'asset-prop-7', assetType: 'prop', initialData: initial, onClose() {}, editorPortalTarget: {} };
  const runner = env.mount(assetFile, props);
  panel(runner).props.onTitleChange('自动稿'); runner.render();
  runner.props = { ...props, initialData: { ...initial, image_url: 'remote-media' } }; runner.render();
  assert.equal(panel(runner).props.title, '自动稿');
  const autosave = [...env.timers.values()].filter(timer => timer.ms === 2000); assert.equal(autosave.length, 1);
  autosave[0].fn(); await tick(); runner.render();
  assert.equal(env.calls.find(([name]) => name === 'updateProp')[2].name, '自动稿'); runner.unmount();
});

test('环境/建筑 snake_case 回填、空字符串优先、保存回传双命名兼容', () => {
  const env = environment(); const { normalizeAsset, assetSavedData } = env.load('components/AssetEditor/resourceDraft.ts');
  assert.equal(normalizeAsset('environment', { time_of_day: '', timeOfDay: '旧值' }).timeOfDay, '');
  assert.equal(normalizeAsset('environment', { terrain_type: '山地' }).terrainType, '山地');
  assert.equal(normalizeAsset('building', { interior_exterior: 'interior', structure_type: '古建筑' }).interiorExterior, 'interior');
  assert.equal(assetSavedData('building', { structureType: '新建筑' }).structure_type, '新建筑');
});

test('延迟详情响应不能覆盖编辑后甚至已保存的新值', async () => {
  const env = environment(); const { ResourceDraft } = env.load('components/AssetEditor/resourceDraft.ts');
  const session = new ResourceDraft(initial, ['name', 'description'], async value => value);
  const revision = session.revision; session.edit({ name: '新名' }); await session.flush();
  session.receive({ name: '旧名', description: '迟到', image_url: 'fresh' }, revision);
  assert.equal(session.data.name, '新名'); assert.equal(session.data.image_url, 'fresh');
});

test('独立资源对象不共享会话或保存回传', async () => {
  const env = environment(); const wait = deferred(); const firstSaved = [], secondSaved = [];
  env.api.updateProp = async () => wait.promise;
  let firstHandle;
  const a = env.mount(assetFile, { tabId: 'asset-prop-7', assetType: 'prop', initialData: initial, onClose() {}, editorPortalTarget: {}, onRegisterEditor: value => { firstHandle = value; }, onSaved: value => firstSaved.push(value) });
  panel(a).props.onTitleChange('前一个对象'); a.render(); const pending = firstHandle.flush(); await tick(); a.unmount();
  const b = env.mount(assetFile, { tabId: 'asset-prop-8', assetType: 'prop', initialData: { ...initial, id: 8 }, onClose() {}, editorPortalTarget: {}, onSaved: value => secondSaved.push(value) });
  wait.resolve({ name: '前一个对象' }); await pending; b.render();
  assert.equal(firstSaved.length, 0); assert.equal(secondSaved.length, 0); assert.equal(panel(b).props.title, initial.name); b.unmount();
});

test('初始状态变种 body_elements 回填、白名单和分类推断保留', async () => {
  const env = environment(); const { ResourceDraft, normalizeState, statePayload, STATE_FIELDS } = env.load('components/AssetEditor/resourceDraft.ts');
  const source = { ...initial, character_id: 10, body_elements: '左臂纹身', costume_id: 5, voice_config: '{"pitch":1}', equipped_props: [{ prop_id: 4 }] };
  const value = normalizeState(source); assert.equal(value.body_elements, '左臂纹身'); assert.equal(value.voice_config.pitch, 1);
  const payload = statePayload(value); assert.deepEqual(plain(payload.state_category), ['costume', 'effect']);
  assert.equal(payload.image_url, undefined); assert.equal(payload.equipped_props, undefined);
  assert.throws(() => statePayload({ name: ' ' }), /初始状态变种名称不能为空/);
  const session = new ResourceDraft(value, STATE_FIELDS, async (_, snapshot) => statePayload(snapshot)); session.edit({ description: '状态新描述' }); await session.flush();
  assert.equal(session.data.body_elements, '左臂纹身');
});

test('初始状态变种属性变量与工程归属随保存请求提交', async () => {
  const env = environment(); const { ResourceDraft, normalizeState, statePayload, STATE_FIELDS } = env.load('components/AssetEditor/resourceDraft.ts');
  const value = normalizeState({ ...initial, name: '雨夜', project_id: 9, custom_attributes: '[{"key":"情绪","value":"紧张"},"湿透"]' });
  assert.deepEqual(plain(value.custom_attributes), [{ key: '情绪', value: '紧张' }, { key: '湿透', value: '' }], '数组与字符串混存都要归一');
  const payload = statePayload(value);
  assert.equal(payload.project_id, 9, '新建/保存状态必须带工程归属，否则会落到当前活动工程');
  assert.equal(payload.custom_attributes, '[{"key":"情绪","value":"紧张"},{"key":"湿透","value":""}]');
  const session = new ResourceDraft(value, STATE_FIELDS, async (_, snapshot) => normalizeState(statePayload(snapshot)));
  session.edit({ description: '状态新描述' }); assert.equal(await session.flush(), true);
  assert.equal(session.data.custom_attributes.length, 2, '保存回包不能把属性变量冲成字符串或丢失');
});

test('初始状态变种单实例 Portal：内部切换失败保留最新草稿与稳定 flush', async () => {
  const env = environment(); let handle; const registrations = [];
  const rows = [{ ...initial, character_id: 3, is_base_model: true, body_elements: '纹身', front_view_url: 'base' }, { ...initial, id: 8, name: '战斗', character_id: 3 }];
  env.api.fetchCharacter = async () => initial; env.api.fetchCharacterStates = async () => rows; env.api.fetchCharacterCostumes = async () => ({ costumes: [] });
  env.api.updateCharacterState = async () => { throw new Error('offline'); };
  const runner = env.mount(stateFile, { characterId: 3, projectId: 9, editorPortalTarget: {}, actionsPortalTarget: {}, onRegisterEditor: value => { handle = value; registrations.push(value); } });
  await tick(); runner.render();
  assert.equal(input(runner, '身体元素（纹身、疤痕等）').props.value, '纹身');
  input(runner, '初始状态变种描述').props.onValueChange('新描述'); runner.render();
  const rail = nodes(runner.tree, node => node.props?.['aria-label'] === '切换到初始状态变种「战斗」')[0];
  assert.ok(rail, '左栏必须提供状态一键切换');
  rail.props.onClick(); await tick(); runner.render();
  assert.equal(input(runner, '初始状态变种描述').props.value, '新描述'); assert.equal(await handle.flush(), false); assert.equal(registrations.length, 1);
  assert.equal(nodes(runner.tree, node => node.type === 'Portal').length, 1); runner.unmount();
});

test('生成前成功 flush，mock 参数绑定对象 ID 且连续点击只启动一次', async () => {
  const env = environment(); const pending = deferred();
  env.api.generateEnvironmentImage = async () => pending.promise;
  const runner = env.mount(assetFile, { tabId: 'asset-environment-7', assetType: 'environment', initialData: initial, onClose() {}, editorPortalTarget: {} });
  panel(runner).props.onTitleChange('生成前草稿'); runner.render();
  const generate = nodes(panel(runner).props.actions, node => node.props?.children === '生成环境背面图')[0];
  generate.props.onPress(); generate.props.onPress(); await tick();
  const relevant = env.calls.filter(([name]) => ['updateEnvironment', 'generateEnvironmentImage'].includes(name));
  assert.deepEqual(relevant.map(item => item[0]), ['updateEnvironment', 'generateEnvironmentImage']);
  assert.equal(relevant[1][1], 7); assert.equal(relevant[1][2].mode, 'back'); assert.equal(relevant[1][2].imageModel, 'mock-image');
  pending.resolve({}); await tick(); runner.unmount();
});

test('服装生成中阻止破坏性的全量 PUT，保留失败草稿', async () => {
  const env = environment(); let handle;
  env.api.fetchCostume = async () => ({ ...initial, generation_status: 'generating' });
  const runner = env.mount(assetFile, { tabId: 'asset-costume-7', assetType: 'costume', initialData: initial, onClose() {}, editorPortalTarget: {}, onRegisterEditor: value => { handle = value; } });
  panel(runner).props.onTitleChange('新服装'); runner.render();
  assert.equal(await handle.flush(), false); assert.equal(env.calls.some(([name]) => name === 'updateCostume'), false); runner.unmount();
});

test('初始状态生成失败：预览区摊开失败原因并给出可点的「重新生成初始状态三视图」', async () => {
  const env = environment();
  const rows = [{ ...initial, character_id: 3, name: '初始状态', is_base_model: true, image_url: '', front_view_url: '', side_view_url: '', back_view_url: '',
    generation_status: 'failed', generation_error: '厂商返回 503' }];
  env.api.fetchCharacter = async () => ({ ...initial, image_url: 'role.png' });
  env.api.fetchCharacterStates = async () => rows;
  env.api.fetchCharacterCostumes = async () => ({ costumes: [] });
  const runner = env.mount(stateFile, { characterId: 3, projectId: 9, editorPortalTarget: {}, actionsPortalTarget: {} });
  await tick(); runner.render();

  const alert = nodes(runner.tree, node => node.props?.role === 'alert' && label(node).includes('503'))[0];
  assert.ok(alert, '失败原因必须直接可读，不能只留一个红色初始状态变种标签');
  const retry = button(runner, '重新生成初始状态三视图');
  assert.ok(retry, '失败态必须出现重新生成入口');
  assert.equal(retry.props.isDisabled, false, '失败态不得把按钮锁死');
  assert.ok(button(runner, '生成初始状态三视图') === undefined, '失败态不能还写“生成”');

  retry.props.onPress(); retry.props.onPress(); await tick();
  const submitted = env.calls.filter(([name]) => name === 'generateCharacterStateViews');
  assert.equal(submitted.length, 1, '连点不得重复提交付费作业');
  assert.equal(submitted[0][1], 3); assert.equal(submitted[0][2], 7);
  assert.equal(submitted[0][3].regenerateOnly, undefined, '三张全缺时整套重做，不传局部视图');
  runner.unmount();
});

test('过期但三视图齐备的初始状态恢复为完成，不误报失败或缺失', async () => {
  const env = environment();
  const stale = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const rows = [{ ...initial, character_id: 3, name: '初始状态', is_base_model: true, image_url: 'front.png',
    front_view_url: 'front.png', side_view_url: 'side.png', back_view_url: 'back.png',
    generation_status: 'generating', generation_error: null, created_at: stale, updated_at: stale }];
  env.api.fetchCharacter = async () => ({ ...initial, image_url: 'role.png' });
  env.api.fetchCharacterStates = async () => rows;
  env.api.fetchCharacterCostumes = async () => ({ costumes: [] });
  const runner = env.mount(stateFile, { characterId: 3, projectId: 9, editorPortalTarget: {}, actionsPortalTarget: {} });
  await tick(); runner.render();

  assert.ok(nodes(runner.tree, node => node.props?.['aria-label'] === '新建初始状态变种')[0], '三图齐备应恢复为可初始状态变种的基础层');
  assert.equal(nodes(runner.tree, node => node.props?.role === 'alert' && label(node).includes('还缺'))[0], undefined, '齐备初始状态不能显示缺失视图');
  assert.equal(button(runner, '重新生成初始状态三视图'), undefined, '任务收尾丢失不能把已完成初始状态变成失败重试');
  runner.unmount();
});

test('过期且确实缺视图的初始状态仍标记失败，并指出缺少哪一面', async () => {
  const env = environment();
  const stale = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const rows = [{ ...initial, character_id: 3, name: '初始状态', is_base_model: true, image_url: 'front.png',
    front_view_url: 'front.png', side_view_url: '', back_view_url: 'back.png',
    generation_status: 'generating', generation_error: null, created_at: stale, updated_at: stale }];
  env.api.fetchCharacter = async () => ({ ...initial, image_url: 'role.png' });
  env.api.fetchCharacterStates = async () => rows;
  env.api.fetchCharacterCostumes = async () => ({ costumes: [] });
  const runner = env.mount(stateFile, { characterId: 3, projectId: 9, editorPortalTarget: {}, actionsPortalTarget: {} });
  await tick(); runner.render();

  const alert = nodes(runner.tree, node => node.props?.role === 'alert' && label(node).includes('还缺侧面'))[0];
  assert.ok(alert, '过期缺图任务必须保留失败提示并明确缺失视图');
  assert.ok(button(runner, '重新生成初始状态三视图'), '过期缺图任务必须允许重试');
  runner.unmount();
});

test('初始状态只缺部分视图：只补生成缺的那一张，保留已生成的好图', async () => {
  const env = environment();
  const rows = [{ ...initial, character_id: 3, name: '初始状态', is_base_model: true, image_url: 'front.png',
    front_view_url: 'front.png', side_view_url: 'side.png', back_view_url: '', generation_status: 'completed', generation_error: null }];
  env.api.fetchCharacter = async () => ({ ...initial, image_url: 'role.png' });
  env.api.fetchCharacterStates = async () => rows;
  env.api.fetchCharacterCostumes = async () => ({ costumes: [] });
  const runner = env.mount(stateFile, { characterId: 3, projectId: 9, editorPortalTarget: {}, actionsPortalTarget: {} });
  await tick(); runner.render();

  const patch = button(runner, '补生成背面');
  assert.ok(patch, '缺哪面就应该能单独补哪面');
  patch.props.onPress(); await tick();
  const submitted = env.calls.filter(([name]) => name === 'generateCharacterStateViews');
  assert.equal(submitted.length, 1);
  assert.deepEqual(plain(submitted[0][3].regenerateOnly), ['back'], '只重做缺的背面，不能再把三张全重生成');
  assert.ok(button(runner, '生成初始状态三视图'), '主按钮仍保留整套重做入口');
  runner.unmount();
});

test('新建初始状态变种：默认名称可用，属性变量与工程归属随保存/生成提交', async () => {
  const env = environment();
  const rows = [{ ...initial, id: 7, character_id: 3, name: '初始状态', is_base_model: true, appearance: '四十岁男人',
    front_view_url: 'front.png', side_view_url: 'side.png', back_view_url: 'back.png', generation_status: 'completed' }];
  env.api.fetchCharacter = async () => ({ id: 3, project_id: 9, name: '何守方' });
  env.api.fetchCharacterStates = async () => rows;
  env.api.fetchCharacterCostumes = async () => ({ costumes: [] });
  env.api.createCharacterState = async (id, payload) => ({ ...payload, id: 11, character_id: id });
  const runner = env.mount(stateFile, { characterId: 3, projectId: 9, editorPortalTarget: {}, actionsPortalTarget: {} });
  await tick(); runner.render();

  const create = nodes(runner.tree, node => node.type === 'Button' && node.props?.['aria-label'] === '新建初始状态变种')[0];
  assert.ok(create, '初始状态就绪后必须能新建初始状态变种');
  create.props.onPress(); await tick(); runner.render();

  const name = nodes(runner.tree, node => node.props?.['aria-label'] === '初始状态变种名称')[0];
  assert.equal(name.props.value, '新初始状态变种', '默认名称要能直接保存/生成，不能被空名称卡住');

  const actTab = nodes(runner.tree, node => node.type === 'button' && node.props?.children === '表演')[0];
  assert.ok(actTab, '新初始状态变种必须能进入表演分段添加属性');
  actTab.props.onClick(); runner.render();
  const attribute = nodes(runner.tree, node => node.props?.['aria-label'] === '添加属性变量')[0];
  assert.ok(attribute, '表演分段必须提供自定义属性变量输入');
  attribute.props.onChange({ target: { value: '情绪=紧张' } }); runner.render();
  nodes(runner.tree, node => node.props?.['aria-label'] === '添加属性变量')[0]
    .props.onKeyDown({ key: 'Enter', preventDefault() {} }); runner.render();
  assert.ok(nodes(runner.tree, node => String(node.props?.children ?? '').includes('情绪：紧张')).length, '属性变量要以芯片展示');

  const generate = button(runner, '生成初始状态变种三视图');
  assert.ok(generate && !generate.props.isDisabled, '新初始状态变种保存后即可生成三视图');
  generate.props.onPress(); await tick(); await tick(); runner.render();

  const written = env.calls.filter(([name]) => name === 'createCharacterState');
  assert.equal(written.length, 1);
  assert.equal(written[0][2].project_id, 9, '新建初始状态变种必须提交工程归属，不能落到当前活动工程');
  assert.equal(written[0][2].name, '新初始状态变种');
  assert.ok(JSON.parse(written[0][2].custom_attributes).some(item => item.key === '情绪' && item.value === '紧张'),
    '属性变量必须随新建初始状态变种入库');
  const generated = env.calls.filter(([name]) => name === 'generateCharacterStateViews');
  assert.equal(generated.length, 1);
  assert.equal(generated[0][1], 3); assert.equal(generated[0][2], 11);
  assert.equal(generated[0][3].project_id, 9, '出图请求也要带工程归属');
  runner.unmount();
});
