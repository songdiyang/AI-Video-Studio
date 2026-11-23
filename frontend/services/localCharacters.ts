// 角色域本地路由（localCharacters）
//
// 接管 /api/characters 下 routeRest 通用 CRUD 之外的所有特殊子路径：
//   状态（states）、按分类、激活、复制、历史、白膜图、三视图/概念图生成、状态视图生成、
//   提示词生成、上传参考图、视图删除、参考图开关、生成状态、项目绑定、装配（loadout）、
//   穿戴服装（equipped-costume / costumes）、标签分组（tag-groups）。
//
// 通用列表 / 详情 / 单条 CRUD / /project/:id 由 localRest.routeRest 处理，这里不重复匹配。

import {
  activePath,
  resolvePath,
  assertProject,
  loadRestDoc,
  saveRestDoc,
  findById,
  jsonResponse,
  normalizeKeys,
  pickTextModel,
  chatJson,
  genImageToUrl,
  submitGenJob,
  isAssetJobRunning,
} from './localAssetShared';
import { toErrorMessage } from '../utils/errorMessage';

// ==================== 生成任务：视图选择与失败回写 ====================
// 三视图键名：与 *_view_url 字段一一对应
const STATE_VIEWS = ['front', 'side', 'back'] as const;
type CharacterView = (typeof STATE_VIEWS)[number];

/** 请求带 regenerateOnly 时只重做指定视图（失败重试不应冲掉已生成的好图）；缺省或非法值退回全量三视图。 */
export function resolveTargetViews(requested: unknown): CharacterView[] {
  if (!Array.isArray(requested)) return [...STATE_VIEWS];
  const picked = requested.map((v) => String(v)).filter((v): v is CharacterView => (STATE_VIEWS as readonly string[]).includes(v));
  return picked.length ? [...new Set(picked)] : [...STATE_VIEWS];
}

/**
 * 把失败终态写回资产记录：run() 只覆盖成功路径，作业失败/超时若不落库，
 * 记录会永远停在 generating，界面与智能体都没有「重新生成」的判断依据。
 * 仅当记录仍属于本次任务时才回写（新任务提交时会把 generation_job_id 置空），
 * 避免上一个任务的迟到失败把新一轮「生成中」误标成失败。
 */
function markGenerationFailed(
  path: string,
  docName: 'characterStates' | 'characters',
  recordId: number,
  jobId: string,
  message: string,
): void {
  void loadRestDoc(path, docName)
    .then((doc) => {
      const record = findById(doc.items, recordId);
      if (!record || record.generation_status !== 'generating') return;
      if (String(record.generation_job_id ?? '') !== jobId) return;
      Object.assign(record, { generation_status: 'failed', generation_error: message, updated_at: new Date().toISOString() });
      saveRestDoc(path, docName, doc);
    })
    .catch((err) => console.warn(`[characters] ${docName} 生成失败回写异常:`, err));
}

// ==================== 视图提示词组装 ====================
// 白膜 = 角色默认参考素体：只锁定长相/体型/基础发型，提示词不引入服饰/道具描述，统一中性站姿。
// 它是后续派生状态图的基准网格，因此不能带入服饰/剧情等细节，也不叠加工程美术风格。
// 防审核注意：发往绘图模型的文案必须正向、明确着装（统一纯白素体衣），禁止"无服装/不着装"
// 这类负向裸体暗示表述——既往有过触发厂商 output sensitive information 拦截的事故。
// 服装/配饰/持物描述不能进入白膜提示词：拆分产出的 base_appearance 常混入「穿深灰色旧毛衣」这类文本，
// 旧规则只拦「身着/穿着」，拦不住单字「穿」与具体衣物名词，导致白膜正面被生成成穿便服。
const NON_BODY_CLAUSE = /冰镐|步枪|手枪|枪械|枪支|武器|匕首|刀具|铁钎|弹药|爆炸物|手持|持握|佩戴|携带|腰间|后腰|身着|穿着|穿|戴|防寒服|棉袄|棉袍|制服|毛衣|衬衫|外套|大衣|风衣|雨衣|斗篷|披风|长衫|长袍|上衣|T恤|裤子|长裤|短裤|牛仔裤|裙|连衣裙|鞋|靴|帽|围巾|领带|领结|手套|背包|挎包|书包|眼镜|墨镜|项链|戒指|手表|腰带|皮带|纽扣|衣领|袖口|口袋/i;

function cleanBaseAppearance(value: unknown): string {
  // 老数据可能把服装/道具混入体貌字段；只净化发给模型的提示词，不改工程原文。
  return String(value || '')
    .split(/[\n。；;，,]/)
    .map((clause) => clause.trim())
    .filter((clause) => clause && !NON_BODY_CLAUSE.test(clause))
    .join('，');
}

// 每张图只允许一个视角：提示词写「三视图」会被模型画成三视角拼图，
// 正面参考图因此不是干净的正脸站姿，后续状态图与分镜一致性都会被带偏。
const SINGLE_VIEW = '单一视角，画面只包含一个完整人物，不要拼图、不要多视图';

export function buildBaseModelPrompts(src: any): { front: string; side: string; back: string } {
  // 只取体貌字段（不含 outfit/description 等服装剧情描述），服饰/道具描述只剔除、不写入。
  const body = cleanBaseAppearance(src.base_appearance || src.hairstyle || src.appearance);
  // 「人台模型」会被模型字面理解成纯白雕塑：侧面曾整张画成无肤色的人台。
  // 这里明确真人质感与自然肤色，白只约束衣服布料，不再描述人体为「白色」。
  const neutral = '写实真人模特，自然肤色，保留真实面部五官、皮肤纹理与毛发质感，'
    + '身穿简洁贴身的纯白素体衣（短袖连体款，衣料为白色哑光布），'
    + '固定同一长相、体型与基础发型，A-Pose 中性站姿、双臂约45度自然下斜，中性表情，双手空置；'
    + '人物为真人质感，不是白色雕塑、人台模型或陶瓷效果';
  const identity = body ? `${body}，` : '';
  return {
    front: src.front_prompt || `${identity}${neutral}，正面全身，${SINGLE_VIEW}，纯白背景`,
    side: src.side_prompt || `${identity}${neutral}，侧面全身，${SINGLE_VIEW}，纯白背景`,
    back: src.back_prompt || `${identity}${neutral}，背面全身，${SINGLE_VIEW}，纯白背景`,
  };
}

// 状态图 = 白膜体貌（身份锚定）+ 服饰 + 状态参数；代表角色在某分镜中的造型，套用工程美术风格。
export function buildStatePrompts(ch: any, state: any): { front: string; side: string; back: string } {
  // 身份锚定只取体貌：外貌字段可能混入服装描述，服装交给 outfit/状态参数表达，避免身份段重复带衣服。
  const identity = cleanBaseAppearance(state.appearance || state.base_appearance || ch.base_appearance || ch.appearance || '');
  const outfit = String(state.outfit || '').trim();
  const performance = String(state.personality || '').trim();
  const extras = [state.hairstyle, state.age_stage, state.body_elements, state.accessories, state.held_props]
    .map((v) => String(v || '').trim()).filter(Boolean).join('，');
  // 快捷参数（表情/姿态/光线/时间/天气）与自由补充都直接进入提示词
  const quick = [
    state.expression ? `表情：${String(state.expression).trim()}` : '',
    state.pose ? `姿态：${String(state.pose).trim()}` : '',
    state.lighting ? `光线：${String(state.lighting).trim()}` : '',
    state.time_of_day ? `时间：${String(state.time_of_day).trim()}` : '',
    state.weather ? `天气：${String(state.weather).trim()}` : '',
    state.prompt_extra ? `补充：${String(state.prompt_extra).trim()}` : '',
  ].filter(Boolean).join('，');
  const parts = [
    identity ? `角色长相与体型以白膜为基准：${identity}` : '角色长相与体型与白膜参考保持一致',
    performance ? `性格与表演方向：${performance}` : '',
    outfit ? `身着：${outfit}` : '',
    extras ? `状态特征：${extras}` : '',
    quick ? `状态参数：${quick}` : '',
    state.description ? `情境：${state.description}` : '',
  ].filter(Boolean);
  const core = parts.join('，');
  const pose: Record<'front' | 'side' | 'back', string> = {
    front: `正面全身，${SINGLE_VIEW}`, side: `侧面全身，${SINGLE_VIEW}`, back: `背面全身，${SINGLE_VIEW}`,
  };
  // 状态参数里出现光线/时间/天气/补充氛围时，白底会把氛围抹掉；改为呼应该状态的简洁背景。
  const hasSceneParams = !!(state.lighting || state.time_of_day || state.weather || state.prompt_extra);
  const background = hasSceneParams ? '背景简洁并呼应上述状态氛围，突出人物' : '白色背景';
  return {
    front: state.front_prompt || `${core}，${pose.front}，${background}`,
    side: state.side_prompt || `${core}，${pose.side}，${background}`,
    back: state.back_prompt || `${core}，${pose.back}，${background}`,
  };
}

// ==================== 处理器 ====================

async function handleStatesList(charId: number, byCategory: boolean, category?: string): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ states: [], grouped: {} });
  const doc = await loadRestDoc(path, 'characterStates');
  let states = doc.items.filter((s) => Number(s.character_id) === charId);
  if (byCategory && category) states = states.filter((s) => s.state_category === category);
  if (!byCategory) return jsonResponse({ states });
  const grouped: Record<string, any[]> = {};
  for (const s of states) {
    const key = s.state_category || 'other';
    (grouped[key] ||= []).push(s);
  }
  return jsonResponse({ states, grouped });
}

async function handleStateCreate(charId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  const now = new Date().toISOString();
  const incoming = normalizeKeys(body);
  const state = {
    ...incoming,
    id: doc.nextId++,
    character_id: charId,
    state_category: incoming.state_category || 'daily',
    is_base_model: !!incoming.is_base_model,
    is_active: !!incoming.is_active,
    created_at: now,
    updated_at: now,
  };
  doc.items.push(state);
  saveRestDoc(path, 'characterStates', doc);
  return jsonResponse({ state });
}

async function handleStateUpdate(charId: number, stateId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  const state = findById(doc.items, stateId);
  if (!state || !assertProject(state, path)) return jsonResponse({ message: '状态不存在' }, 404);
  const incoming = normalizeKeys(body);
  delete incoming.id;
  Object.assign(state, incoming, { updated_at: new Date().toISOString() });
  saveRestDoc(path, 'characterStates', doc);
  return jsonResponse({ state });
}

async function handleStateDelete(charId: number, stateId: number): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  doc.items = doc.items.filter((s) => !(Number(s.id) === stateId && Number(s.character_id) === charId));
  saveRestDoc(path, 'characterStates', doc);
  return jsonResponse({ message: 'deleted' });
}

async function handleStateActivate(charId: number, stateId: number): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  let activated: any = null;
  for (const s of doc.items) {
    if (Number(s.character_id) !== charId) continue;
    const on = Number(s.id) === stateId;
    s.is_active = on;
    if (on) activated = s;
  }
  if (!activated) return jsonResponse({ message: '状态不存在' }, 404);
  activated.updated_at = new Date().toISOString();
  saveRestDoc(path, 'characterStates', doc);
  // 同步角色激活状态指针
  const cdoc = await loadRestDoc(path, 'characters');
  const ch = findById(cdoc.items, charId);
  if (ch) {
    ch.active_state_id = stateId;
    saveRestDoc(path, 'characters', cdoc);
  }
  return jsonResponse({ state: activated });
}

async function handleStateDuplicate(charId: number, stateId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  const src = findById(doc.items, stateId);
  if (!src || !assertProject(src, path)) return jsonResponse({ message: '状态不存在' }, 404);
  const now = new Date().toISOString();
  const clone = {
    ...src,
    id: doc.nextId++,
    name: body?.newName || `${src.name || '状态'} 副本`,
    is_active: false,
    created_at: now,
    updated_at: now,
  };
  doc.items.push(clone);
  saveRestDoc(path, 'characterStates', doc);
  return jsonResponse({ state: clone });
}

async function handleStateBaseModelImageDelete(charId: number, stateId: number): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  const state = findById(doc.items, stateId);
  if (!state || !assertProject(state, path)) return jsonResponse({ message: '状态不存在' }, 404);
  for (const f of ['image_url', 'front_view_url', 'side_view_url', 'back_view_url']) state[f] = null;
  // 图片清空后不能保留「已生成/生成失败」，否则界面状态与实际媒体矛盾，也看不出需要重新生成。
  state.generation_status = 'idle';
  state.generation_error = null;
  state.updated_at = new Date().toISOString();
  saveRestDoc(path, 'characterStates', doc);
  return jsonResponse({ state });
}

// 状态三视图生成（作用于 characterStates）
async function handleStateGenerateViews(charId: number, stateId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  const state = findById(doc.items, stateId);
  if (!state || !assertProject(state, path)) return jsonResponse({ message: '状态不存在' }, 404);
  const cdoc = await loadRestDoc(path, 'characters');
  const ch = findById(cdoc.items, charId) || {};
  if (!assertProject(ch, path)) return jsonResponse({ message: '角色不存在' }, 404);
  const projectId = Number(ch.project_id) || 0;
  const isBase = !!state.is_base_model;
  const prompts = isBase
    ? buildBaseModelPrompts({ ...ch, ...state, base_appearance: state.appearance || state.base_appearance || ch.base_appearance })
    : buildStatePrompts(ch, state);
  // 状态图以白膜三视图作参考图保持同一角色一致；白膜自身不用参考。
  // 未显式配置时默认开启（白膜三视图齐备即作为身份参考），显式 false 才关闭。
  const baseState = isBase ? null : doc.items.find((s) => Number(s.character_id) === charId && s.is_base_model);
  const baseReady = !!(baseState?.front_view_url && baseState?.side_view_url && baseState?.back_view_url);
  const refSetting = state.use_reference_images ?? ch.use_reference_images;
  const useRef = !isBase && (refSetting === undefined ? baseReady : Boolean(refSetting));
  const refFor = (view: 'front' | 'side' | 'back'): string[] | undefined => {
    if (!useRef || !baseState) return undefined;
    const url = baseState[`${view}_view_url`];
    return url ? [String(url)] : undefined;
  };
  const views = resolveTargetViews(body?.regenerateOnly);
  // 上一轮任务仍在跑时直接拦住：重复提交会双倍付费，两个任务还会互相覆盖同一记录的回写。
  if (state.generation_status === 'generating' && isAssetJobRunning(state.generation_job_id)) {
    return jsonResponse({ message: '该角色状态的三视图仍在生成中，请等当前任务结束（可在站内信查看进度）', code: 'GENERATION_IN_PROGRESS' }, 409);
  }
  state.generation_status = 'generating';
  // 提交时先清空上一轮的任务号与失败原因：失败回写靠任务号认领本次任务，迟到失败不能接管新一轮生成。
  state.generation_job_id = null;
  state.generation_error = null;
  saveRestDoc(path, 'characterStates', doc);
  let jobId = '';
  jobId = submitGenJob({
    workflowType: 'character_state_views_generation',
    workflowName: '角色状态三视图生成',
    projectId,
    inputParams: { characterId: charId, stateId, imageModel: body?.imageModel, characterName: ch.name, stateName: state.name, views },
    onFail: (err) => markGenerationFailed(path, 'characterStates', stateId, jobId, err?.message || '生成失败'),
    run: async () => {
      const gen = (view: 'front' | 'side' | 'back', prompt: string, refs?: string[]) => genImageToUrl({
        imageModel: body?.imageModel,
        prompt,
        projectId,
        nameHint: `char${charId}_state${stateId}_${view}`,
        refImageUrls: refs,
        skipArtStyle: isBase,
      });
      // 只重做请求的视图，其余视图沿用已有图（失败重试不把已生成的三视图一并冲掉）。
      const fresh = await loadRestDoc(path, 'characterStates');
      const current = findById(fresh.items, stateId) || state;
      const urls: Record<'front' | 'side' | 'back', string> = {
        front: String(current.front_view_url || ''),
        side: String(current.side_view_url || ''),
        back: String(current.back_view_url || ''),
      };
      const anchorFront = () => String(urls.front || current.front_view_url || '');
      for (const view of views) {
        const refs = refFor(view) ? [...refFor(view)!] : [];
        let prompt = prompts[view];
        // 状态图：侧/背以刚生成的正面图为一致性锚点，白膜对应视角只做体型/角度参考。
        // 否则三张图各自独立生成，服装、体型与道具很容易各画一套（用户反馈的“视角差距过大”）。
        if (!isBase && view !== 'front') {
          const anchor = anchorFront();
          if (anchor && !refs.includes(anchor)) {
            refs.push(anchor);
            const angle = view === 'side' ? '严格 90 度正侧面（不要 3/4 侧身）' : '严格正背面（不要回眸或侧逆视角）';
            prompt = `${prompt}；图片${refs.length}为当前状态正面图（人物、服装、发型、道具与氛围的一致性基准），其余参考图仅用于体型与视角；要求同一人物、同一套服装与配饰（含鞋子与脚部，不得赤脚、不得增减或更换任何衣物）、同一道具与光线，仅视角不同；视角要求：${angle}`;
          }
        }
        urls[view] = await gen(view, prompt, refs.length ? refs : undefined);
      }
      const d2 = await loadRestDoc(path, 'characterStates');
      const st = findById(d2.items, stateId);
      if (st) {
        Object.assign(st, { front_view_url: urls.front, side_view_url: urls.side, back_view_url: urls.back,
          // image_url 以正面为准；本次未重做正面时保留原设定图，不回到空图。
          image_url: views.includes('front') ? urls.front : String(st.image_url || urls.front || ''),
          generation_status: 'completed', generation_error: null, updated_at: new Date().toISOString() });
        saveRestDoc(path, 'characterStates', d2);
      }
      return { ...urls, views };
    },
  });
  // 任务号必须同步落到刚保存的文档上：异步补登记会让“秒失败”的作业在登记前就回调 onFail，
  // 比对不上任务号，失败原因就永远写不进记录。
  state.generation_job_id = jobId;
  saveRestDoc(path, 'characterStates', doc);
  return jsonResponse({ message: 'generating', jobId, characterId: charId, stateId, status: 'generating', views });
}

// 角色三视图生成（作用于 character 本体，白膜降级路径）
async function handleGenerateViews(charId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch || !assertProject(ch, path)) return jsonResponse({ message: '角色不存在' }, 404);
  const projectId = Number(ch.project_id) || 0;
  const prompts = buildBaseModelPrompts(ch);
  if (ch.generation_status === 'generating' && isAssetJobRunning(ch.generation_job_id)) {
    return jsonResponse({ message: '该角色的三视图仍在生成中，请等当前任务结束（可在站内信查看进度）', code: 'GENERATION_IN_PROGRESS' }, 409);
  }
  ch.generation_status = 'generating';
  ch.generation_job_id = null;
  ch.generation_error = null;
  saveRestDoc(path, 'characters', doc);
  let jobId = '';
  jobId = submitGenJob({
    workflowType: 'character_views_generation',
    workflowName: '角色三视图生成',
    projectId,
    inputParams: { characterId: charId, imageModel: body?.imageModel, characterName: ch.name },
    onFail: (err) => markGenerationFailed(path, 'characters', charId, jobId, err?.message || '生成失败'),
    run: async () => {
      // 白膜/基础三视图保持中性网格，不叠加工程美术风格
      const front = await genImageToUrl({ imageModel: body?.imageModel, prompt: prompts.front, projectId, nameHint: `char${charId}_front`, skipArtStyle: true });
      const side = await genImageToUrl({ imageModel: body?.imageModel, prompt: prompts.side, projectId, nameHint: `char${charId}_side`, skipArtStyle: true });
      const back = await genImageToUrl({ imageModel: body?.imageModel, prompt: prompts.back, projectId, nameHint: `char${charId}_back`, skipArtStyle: true });
      const d2 = await loadRestDoc(path, 'characters');
      const c = findById(d2.items, charId);
      if (c) {
        Object.assign(c, { front_view_url: front, side_view_url: side, back_view_url: back, image_url: front, generation_status: 'completed', generation_error: null, updated_at: new Date().toISOString() });
        saveRestDoc(path, 'characters', d2);
      }
      return { front_view_url: front, side_view_url: side, back_view_url: back, image_url: front };
    },
  });
  ch.generation_job_id = jobId;
  saveRestDoc(path, 'characters', doc);
  return jsonResponse({ message: 'generating', jobId, characterId: charId, status: 'generating' });
}

async function handleGenerateConcept(charId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch || !assertProject(ch, path)) return jsonResponse({ message: '角色不存在' }, 404);
  const projectId = Number(ch.project_id) || 0;
  const prompt = String(ch.generation_prompt || ch.concept_prompt || ch.base_appearance || ch.description || ch.name || '角色概念分解图');
  ch.concept_status = 'generating';
  saveRestDoc(path, 'characters', doc);
  const jobId = submitGenJob({
    workflowType: 'character_concept_generation',
    workflowName: '角色概念分解图生成',
    projectId,
    inputParams: { characterId: charId, imageModel: body?.imageModel, characterName: ch.name },
    run: async () => {
      const url = await genImageToUrl({ imageModel: body?.imageModel, prompt, projectId, nameHint: `char${charId}_concept` });
      const d2 = await loadRestDoc(path, 'characters');
      const c = findById(d2.items, charId);
      if (c) {
        Object.assign(c, { concept_image_url: url, concept_status: 'completed', updated_at: new Date().toISOString() });
        saveRestDoc(path, 'characters', d2);
      }
      return { concept_image_url: url };
    },
  });
  return jsonResponse({ message: 'generating', jobId, characterId: charId, status: 'generating' });
}

// 角色三视图提示词生成（纯文本）
async function handleGenerateImagePrompt(charId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch || !assertProject(ch, path)) return jsonResponse({ message: '角色不存在' }, 404);
  const model = await pickTextModel(body?.textModel);
  if (!model) return jsonResponse({ message: '请先配置可用的文本模型' }, 400);
  const sys =
    '你是专业的 AI 绘画提示词工程师。为“角色白膜素体（默认参考态）”产出正面/侧面/背面三视图提示词。' +
    '白膜只锁定长相、体型、基础发型，统一穿着简洁贴身的纯白素体衣（短袖连体款），A-Pose 中性站姿、双臂约45度自然下斜、中性表情、纯白背景；' +
    '只保留身体本身（如发色、瞳色、体型、肤色等体貌），不得引入服饰、道具与剧情细节；' +
    '提示词必须正向描述着装，严禁出现“裸体/无服装/不着装/无配饰”等敏感表述。' +
    '严格只输出 JSON：{"style":"画风","front":"正面提示词","side":"侧面提示词","back":"背面提示词"}，全部中文。';
  const user = `角色名称：${ch.name || ''}\n基础体貌（不含服装）：${ch.base_appearance || ch.appearance || ''}\n用户补充：${body?.userNote || ''}`;
  const parsed = await chatJson(model, sys, user);
  const promptFront = body?.basePromptFront || parsed?.front || '';
  const promptSide = body?.basePromptSide || parsed?.side || '';
  const promptBack = body?.basePromptBack || parsed?.back || '';
  const views = ['front', 'side', 'back'];
  if (parsed) {
    Object.assign(ch, {
      front_prompt: promptFront, side_prompt: promptSide, back_prompt: promptBack,
      style: parsed.style || ch.style, updated_at: new Date().toISOString(),
    });
    saveRestDoc(path, 'characters', doc);
  }
  return jsonResponse({ message: 'ok', characterId: charId, style: parsed?.style || ch.style || '', views, promptFront, promptSide, promptBack });
}

async function handleUploadImage(charId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch || !assertProject(ch, path)) return jsonResponse({ message: '角色不存在' }, 404);
  const dataUrl = body?.image || body?.image_url || '';
  let imageUrl = String(dataUrl);
  if (/^(data:|https?:)/i.test(imageUrl)) {
    // 落地硬约束：失败时不得回填厂商临时 URL（必过期）或内联 base64（膨胀文档），直接显式报错
    try {
      imageUrl = await genPersistFromSrc(Number(ch.project_id) || 0, imageUrl);
    } catch (e) {
      return jsonResponse({ message: '图片保存到工程媒体目录失败：' + (toErrorMessage(e) || e) }, 500);
    }
  }
  ch.image_url = imageUrl;
  ch.updated_at = new Date().toISOString();
  saveRestDoc(path, 'characters', doc);
  return jsonResponse({ image_url: imageUrl });
}

async function genPersistFromSrc(projectId: number, src: string): Promise<string> {
  // 复用出图落地：直接把已有 URL/data 落地到工程 media/
  const { persistGeneratedMedia } = await import('./localMedia');
  return persistGeneratedMedia(projectId, src, 'upload');
}

async function handleDeleteView(charId: number, viewType: string): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch || !assertProject(ch, path)) return jsonResponse({ message: '角色不存在' }, 404);
  const field = `${viewType}_view_url`;
  if (['front', 'side', 'back'].includes(viewType)) ch[field] = null;
  ch.image_url = ch.front_view_url || ch.side_view_url || ch.back_view_url || null;
  ch.updated_at = new Date().toISOString();
  saveRestDoc(path, 'characters', doc);
  return jsonResponse({
    message: 'deleted',
    front_view_url: ch.front_view_url || null,
    side_view_url: ch.side_view_url || null,
    back_view_url: ch.back_view_url || null,
    image_url: ch.image_url || null,
  });
}

async function handleGenerationStatus(charId: number): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ status: 'idle' });
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId) || {};
  return jsonResponse({
    status: ch.generation_status || 'idle',
    conceptStatus: ch.concept_status || 'idle',
    conceptImageUrl: ch.concept_image_url || null,
    useReferenceImages: !!ch.use_reference_images,
  });
}

async function handleUseReferenceImages(charId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch || !assertProject(ch, path)) return jsonResponse({ message: '角色不存在' }, 404);
  ch.use_reference_images = !!(body?.use_reference_images ?? body?.useReferenceImages);
  saveRestDoc(path, 'characters', doc);
  return jsonResponse({ message: 'updated', useReferenceImages: ch.use_reference_images });
}

// 绑定：把角色暴露到更多项目
async function handleBindingsGet(charId: number): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ characterId: charId, bindings: [] });
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch) return jsonResponse({ characterId: charId, bindings: [] });
  const bindings = Array.isArray(ch.bindings) && ch.bindings.length
    ? ch.bindings
    : [{ project_id: Number(ch.project_id) || 0, role: 'owner' }];
  return jsonResponse({ characterId: charId, bindings });
}

async function handleBindingAdd(charId: number, body: any): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
  const pid = Number(body?.projectId ?? body?.project_id);
  if (!Number.isFinite(pid)) return jsonResponse({ message: '缺少 projectId' }, 400);
  ch.bindings = Array.isArray(ch.bindings) ? ch.bindings : [{ project_id: Number(ch.project_id) || 0, role: 'owner' }];
  if (!ch.bindings.some((b: any) => Number(b.project_id) === pid)) ch.bindings.push({ project_id: pid, role: 'member' });
  saveRestDoc(path, 'characters', doc);
  return jsonResponse({ message: 'bound' });
}

async function handleBindingRemove(charId: number, projectId: number): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
  const arr = Array.isArray(ch.bindings) ? ch.bindings : [];
  const target = arr.find((b: any) => Number(b.project_id) === projectId);
  if (target && target.role === 'owner') return jsonResponse({ message: '不能解除 owner 绑定' }, 400);
  ch.bindings = arr.filter((b: any) => Number(b.project_id) !== projectId);
  saveRestDoc(path, 'characters', doc);
  return jsonResponse({ message: 'unbound' });
}

// 装配 loadout
async function handleLoadoutGet(charId: number): Promise<Response> {
  const path = activePath();
  const doc = path ? await loadRestDoc(path, 'characters') : { items: [] };
  const ch = findById(doc.items, charId) || {};
  return jsonResponse({ characterId: charId, loadout: ch.loadout || { costumeStateId: null, expressionStateId: null } });
}

async function handleLoadoutPut(charId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch || !assertProject(ch, path)) return jsonResponse({ message: '角色不存在' }, 404);
  const loadout = {
    costumeStateId: body?.costumeStateId ?? body?.costume_state_id ?? null,
    expressionStateId: body?.expressionStateId ?? body?.expression_state_id ?? null,
  };
  ch.loadout = loadout;
  saveRestDoc(path, 'characters', doc);
  return jsonResponse({ message: 'updated', characterId: charId, loadout });
}

// 服装穿戴
async function handleCharacterCostumesGet(charId: number): Promise<Response> {
  const path = activePath();
  const cdoc = path ? await loadRestDoc(path, 'characters') : { items: [] };
  const ch = findById(cdoc.items, charId) || {};
  const gender = ch.gender || 'unisex';
  if (!path) return jsonResponse({ costumes: [], characterGender: gender });
  const codoc = await loadRestDoc(path, 'costumes');
  const owned = codoc.items.filter((c) => Number(c.character_id) === charId);
  const costumes = owned.map((c) => ({ ...c, is_equipped: Number(ch.equipped_costume_id) === Number(c.id), equipped_at: c.equipped_at }));
  return jsonResponse({ costumes, characterGender: gender });
}

async function handleCostumeEquip(charId: number, costumeId: number): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const cdoc = await loadRestDoc(path, 'characters');
  const ch = findById(cdoc.items, charId);
  if (!ch || !assertProject(ch, path)) return jsonResponse({ message: '角色不存在' }, 404);
  ch.equipped_costume_id = costumeId;
  saveRestDoc(path, 'characters', cdoc);
  const codoc = await loadRestDoc(path, 'costumes');
  const costume = findById(codoc.items, costumeId) || null;
  return jsonResponse({ costume });
}

async function handleCostumeUnequip(charId: number, costumeId: number): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const cdoc = await loadRestDoc(path, 'characters');
  const ch = findById(cdoc.items, charId);
  if (ch && Number(ch.equipped_costume_id) === costumeId) ch.equipped_costume_id = null;
  saveRestDoc(path, 'characters', cdoc);
  return jsonResponse({ message: 'unequipped' });
}

async function handleEquippedCostume(charId: number): Promise<Response> {
  const path = activePath();
  const cdoc = path ? await loadRestDoc(path, 'characters') : { items: [] };
  const ch = findById(cdoc.items, charId) || {};
  if (!path || !ch.equipped_costume_id) return jsonResponse({ costume: null });
  const codoc = await loadRestDoc(path, 'costumes');
  return jsonResponse({ costume: findById(codoc.items, ch.equipped_costume_id) || null });
}

// 标签分组
async function handleTagGroupsGet(): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ tagGroups: [] });
  const doc = await loadRestDoc(path, 'tagGroups');
  return jsonResponse({ tagGroups: doc.items });
}

async function handleTagGroupCreate(body: any): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'tagGroups');
  const now = new Date().toISOString();
  const incoming = normalizeKeys(body);
  const group = { ...incoming, id: doc.nextId++, created_at: now, updated_at: now };
  doc.items.push(group);
  saveRestDoc(path, 'tagGroups', doc);
  return jsonResponse({ tagGroup: group });
}

async function handleTagGroupUpdate(id: number, body: any): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'tagGroups');
  const g = findById(doc.items, id);
  if (!g) return jsonResponse({ message: '标签分组不存在' }, 404);
  Object.assign(g, normalizeKeys(body), { id, updated_at: new Date().toISOString() });
  saveRestDoc(path, 'tagGroups', doc);
  return jsonResponse({ tagGroup: g });
}

async function handleTagGroupDelete(id: number): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'tagGroups');
  doc.items = doc.items.filter((g) => Number(g.id) !== id);
  saveRestDoc(path, 'tagGroups', doc);
  return jsonResponse({ message: 'deleted' });
}

// ==================== 路由入口 ====================
export async function routeCharacters(url: URL, method: string, body: any): Promise<Response | null> {
  const p = url.pathname;
  const m = method.toUpperCase();
  let mt: RegExpMatchArray | null;

  // 标签分组（固定段，先于 :id）
  if (p === '/api/characters/tag-groups') {
    if (m === 'GET') return handleTagGroupsGet();
    if (m === 'POST') return handleTagGroupCreate(body || {});
  }
  if ((mt = p.match(/^\/api\/characters\/tag-groups\/(\d+)$/))) {
    if (m === 'PUT' || m === 'PATCH') return handleTagGroupUpdate(Number(mt[1]), body || {});
    if (m === 'DELETE') return handleTagGroupDelete(Number(mt[1]));
  }

  // 状态：by-category
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/by-category$/))) {
    if (m === 'GET') return handleStatesList(Number(mt[1]), true, url.searchParams.get('category') || undefined);
  }
  // 状态：历史（回放空历史）
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/history$/))) {
    if (m === 'GET') return jsonResponse({ history: [], total: 0 });
  }
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/history$/))) {
    if (m === 'GET') return jsonResponse({ history: [], total: 0 });
  }
  // 状态：base-model-image 清除
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/base-model-image$/)) && m === 'DELETE') {
    return handleStateBaseModelImageDelete(Number(mt[1]), Number(mt[2]));
  }
  // 状态：activate
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/activate$/)) && m === 'PUT') {
    return handleStateActivate(Number(mt[1]), Number(mt[2]));
  }
  // 状态：duplicate
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/duplicate$/)) && m === 'POST') {
    return handleStateDuplicate(Number(mt[1]), Number(mt[2]), body || {});
  }
  // 状态：generate-views
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/generate-views$/)) && m === 'POST') {
    return handleStateGenerateViews(Number(mt[1]), Number(mt[2]), body || {});
  }
  // 状态：analyze（文本，返回中性摘要）
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/analyze$/)) && m === 'POST') {
    return jsonResponse({ message: 'ok', analysis: '' });
  }
  // 状态：列表 / 创建
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states$/))) {
    if (m === 'GET') return handleStatesList(Number(mt[1]), false);
    if (m === 'POST') return handleStateCreate(Number(mt[1]), body || {});
  }
  // 状态：更新 / 删除
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)$/))) {
    if (m === 'PUT' || m === 'PATCH') return handleStateUpdate(Number(mt[1]), Number(mt[2]), body || {});
    if (m === 'DELETE') return handleStateDelete(Number(mt[1]), Number(mt[2]));
  }
  // 激活状态
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/active-state$/)) && m === 'GET') {
    const path = activePath();
    const doc = path ? await loadRestDoc(path, 'characterStates') : { items: [] };
    const active = doc.items.find((s) => Number(s.character_id) === Number(mt![1]) && s.is_active) || null;
    return jsonResponse({ state: active });
  }

  // 服装：equip / unequip / 关系 / 穿戴
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/costumes\/(\d+)\/equip$/)) && m === 'POST') return handleCostumeEquip(Number(mt[1]), Number(mt[2]));
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/costumes\/(\d+)\/unequip$/)) && m === 'POST') return handleCostumeUnequip(Number(mt[1]), Number(mt[2]));
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/costumes\/(\d+)$/)) && m === 'DELETE') return handleCostumeUnequip(Number(mt[1]), Number(mt[2]));
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/costumes$/)) && m === 'GET') return handleCharacterCostumesGet(Number(mt[1]));
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/equipped-costume$/)) && m === 'GET') return handleEquippedCostume(Number(mt[1]));

  // 绑定
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/bindings\/(\d+)$/)) && m === 'DELETE') return handleBindingRemove(Number(mt[1]), Number(mt[2]));
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/bindings$/))) {
    if (m === 'GET') return handleBindingsGet(Number(mt[1]));
    if (m === 'POST') return handleBindingAdd(Number(mt[1]), body || {});
  }

  // loadout
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/loadout$/))) {
    if (m === 'GET') return handleLoadoutGet(Number(mt[1]));
    if (m === 'PUT' || m === 'PATCH') return handleLoadoutPut(Number(mt[1]), body || {});
  }

  // composite（合成图：本地回退取角色主图）
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/composite$/)) && m === 'GET') {
    const path = activePath();
    const doc = path ? await loadRestDoc(path, 'characters') : { items: [] };
    const ch = findById(doc.items, Number(mt[1])) || {};
    return jsonResponse({ imageUrl: ch.image_url || null, compositeImageUrl: ch.image_url || null });
  }

  // 生成类
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/generate-views$/)) && m === 'POST') return handleGenerateViews(Number(mt[1]), body || {});
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/generate-concept$/)) && m === 'POST') return handleGenerateConcept(Number(mt[1]), body || {});
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/generate-image-prompt$/)) && m === 'POST') return handleGenerateImagePrompt(Number(mt[1]), body || {});
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/upload-image$/)) && m === 'POST') return handleUploadImage(Number(mt[1]), body || {});
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/views\/(front|side|back)$/)) && m === 'DELETE') return handleDeleteView(Number(mt[1]), mt[2]);
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/generation-status$/)) && m === 'GET') return handleGenerationStatus(Number(mt[1]));
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/use-reference-images$/)) && m === 'PUT') return handleUseReferenceImages(Number(mt[1]), body || {});

  return null;
}
