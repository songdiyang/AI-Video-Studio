// 角色域本地路由（localCharacters）
//
// 接管 /api/characters 下 routeRest 通用 CRUD 之外的所有特殊子路径：
//   初始状态变种（states）、按分类、激活、复制、历史、初始状态图、三视图/概念图生成、初始状态变种三视图生成、
//   提示词生成、上传参考图、视图删除、参考图开关、生成状态、项目绑定、装配（loadout）、
//   穿戴服装（equipped-costume / costumes）、标签分组（tag-groups）。
//
// 通用列表 / 详情 / 单条 CRUD / /project/:id 由 localRest.routeRest 处理，这里不重复匹配。

import {
  activePath,
  resolvePath,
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
// 初始状态 = 角色默认参考素体：只锁定长相/体型/基础发型，提示词不引入服饰/道具描述，统一中性站姿。
// 它是后续初始状态变种图的基准网格，因此不能带入服饰/剧情等细节，也不叠加工程美术风格。
// 防审核注意：发往绘图模型的文案必须正向、明确着装（统一纯白素体衣），禁止"无服装/不着装"
// 这类负向裸体暗示表述——既往有过触发厂商 output sensitive information 拦截的事故。
// 服装/配饰/持物描述不能进入初始状态提示词：拆分产出的 base_appearance 常混入「穿深灰色旧毛衣」这类文本，
// 旧规则只拦「身着/穿着」，拦不住单字「穿」与具体衣物名词，导致初始状态正面被生成成穿便服。
const NON_BODY_CLAUSE = /冰镐|步枪|手枪|枪械|枪支|武器|匕首|刀具|铁钎|弹药|爆炸物|手持|持握|佩戴|携带|腰间|后腰|身着|穿着|穿|戴|防寒服|棉袄|棉袍|制服|毛衣|衬衫|外套|大衣|风衣|雨衣|斗篷|披风|长衫|长袍|上衣|T恤|裤子|长裤|短裤|牛仔裤|裙|连衣裙|鞋|靴|帽|围巾|领带|领结|手套|背包|挎包|书包|眼镜|墨镜|项链|戒指|手表|腰带|皮带|纽扣|衣领|袖口|口袋/i;

function cleanBaseAppearance(value: unknown): string {
  // 老数据可能把服装/道具混入体貌字段；只净化发给模型的提示词，不改工程原文。
  return String(value || '')
    .split(/[\n。；;，,]/)
    .map((clause) => clause.trim())
    .filter((clause) => clause && !NON_BODY_CLAUSE.test(clause))
    .join('，');
}

// 初始状态 = 角色日常形象三视图：发型/体型/日常服饰全部保留（剧本中的常见形象），
// 只剔除武器与手持剧情道具，避免持物破坏基准形象的一致性。
const NON_DAILY_CLAUSE = /冰镐|步枪|手枪|枪械|枪支|武器|匕首|刀具|铁钎|弹药|爆炸物|手持|持握|扛着|提着|握着|挥舞|端着/i;
// 画风归工程设置统一管理（生成时注入）；存量角色描述里混入的画风/渲染/材质词在提示词里剥离，避免重复注入。
const STYLE_NOISE_CLAUSE = /(3D|三维|二维)?动画渲染|PBR|渲染风格|赛璐璐|写实电影|照片级|超写实|胶片质感|35mm胶片|水彩|水墨|赛博朋克|体积雾|全局光照|材质质感|风格化渲染/i;

function cleanDailyAppearance(value: unknown): string {
  return String(value || '')
    .split(/[\n。；;，,]/)
    .map((clause) => clause.trim())
    .filter((clause) => clause && !NON_DAILY_CLAUSE.test(clause) && !STYLE_NOISE_CLAUSE.test(clause))
    .join('，');
}

// 每张图只允许一个视角：提示词写「三视图」会被模型画成三视角拼图，
// 正面参考图因此不是干净的正脸站姿，后续初始状态变种图与分镜一致性都会被带偏。
const SINGLE_VIEW_HUMAN = '单一视角，画面只包含一个完整人物，不要拼图、不要多视图';
const SINGLE_VIEW_ANIMAL = '单一视角，画面只包含一只完整动物，不要拼图、不要多视图，不要出现人物、人形角色或其他动物';
const ANIMAL_BACK_VIEW = '严格正背面全身，相机位于动物正后方，动物背对镜头，完整显示头部背面、背部与身体轮廓；不要出现眼睛、面部或胸口，禁止回眸、侧脸、3/4侧身与侧逆视角';
const ANIMAL_BACK_HIDDEN_IDENTITY_RE = /(眼|瞳|瞳孔|胡须|口鼻|鼻|嘴|面部|脸|表情|胸口)/;

// 背面不可见的面部线索会与严格背视角冲突，只净化提示词，不改工程原文。
function withoutAnimalBackFacialFeatures(value: string): string {
  return value.split(/[\n。；;，,]/).map((clause) => clause.trim())
    .filter((clause) => clause && !ANIMAL_BACK_HIDDEN_IDENTITY_RE.test(clause)).join('，');
}

// ==================== 角色形态判定 ====================
// 初始状态提示词曾把「真人模特 + 纯白素体衣 + A-Pose」写死，动物角色（如“猫”）的
// 物种描述会被拼到人类素体上，生成穿初始状态的人形猫娘外加一只猫。
// 判定顺序：显式物种字段 > 动物标签 > 拟人/人形描述（按人形处理）> 外貌文本里的物种词。
const ANIMAL_SPECIES_RE = /(动物|宠物|猫科|猫|犬科|犬|狗|狼|狐狸|狐|虎|狮|豹|熊|熊猫|鹿|马|驴|牛|羊|猪|兔|鼠|猴|猩猩|猿|大象|长颈鹿|斑马|河马|犀牛|袋鼠|考拉|鲸|海豚|鲨|鱼|蛇|蜥蜴|鳄鱼|龟|蛙|鸟|乌鸦|麻雀|鹦鹉|猫头鹰|鹰|隼|鹤|天鹅|鸭|鹅|鸡|孔雀|企鹅|昆虫|蝴蝶|蜘蛛|龙|麒麟|凤凰|独角兽|怪兽)/;
const ANIMAL_TAG_RE = /(^|[,，、\s])(动物|宠物|兽类)(?=$|[,，、\s])/;
const HUMANOID_SUBJECT_RE = /(人形|拟人|兽人|半兽人|人鱼|猫娘|猫女|犬娘|狐娘|狐女|兔女郎|妖精|精灵|机器人|仿生人|人偶|人类|凡人|男|女|老人|老头|老太|老汉|老妇|孩童|儿童|青年|中年|店员|工人|医生|护士|教师|老师|学生|警察|士兵|匠人|职员|村民|大叔|阿姨|爷爷|奶奶|叔叔|哥|姐|弟|妹)/;

export type CharacterKind = 'human' | 'animal';

export function detectCharacterKind(src: any): CharacterKind {
  const explicit = String(src?.species || src?.character_species || '').trim().toLowerCase();
  if (explicit) {
    if (/(人|human|person|anthro)/.test(explicit)) return 'human';
    if (/(动物|宠物|兽|animal|cat|dog|wolf|fox|bird|beast|creature|dragon)/.test(explicit)) return 'animal';
  }
  if (ANIMAL_TAG_RE.test(String(src?.tags || ''))) return 'animal';
  const text = [src?.name, src?.base_appearance, src?.appearance, src?.description]
    .map((v) => String(v || '').trim()).filter(Boolean).join('，');
  if (!text) return 'human';
  // 「猫娘/兽人/拟人」等属于人形角色，继续走人形素体，避免被画成四足动物。
  if (HUMANOID_SUBJECT_RE.test(text)) return 'human';
  return ANIMAL_SPECIES_RE.test(text) ? 'animal' : 'human';
}

function storedPromptFor(src: any, view: CharacterView): string {
  return String(src?.[`${view}_prompt`] || '').trim();
}

export function buildBaseModelPrompts(src: any): { front: string; side: string; back: string } {
  // 初始状态取角色的日常形象（含服装）：旧版「纯白素体衣」概念已废弃，服装属于初始状态本身。
  const body = cleanDailyAppearance(src.base_appearance || src.appearance || src.description);
  const kind = detectCharacterKind({ ...src, base_appearance: body || src.base_appearance });
  const backBody = kind === 'animal' ? withoutAnimalBackFacialFeatures(body) : body;
  const identityFor = (view: CharacterView): string => {
    const text = view === 'back' ? backBody : body;
    return text ? `${text}，` : '';
  };
  const build = (view: CharacterView): string => {
    // 动物初始状态就是写实动物本身：不叠人类形象，否则会被画成人形猫娘。
    if (kind === 'animal') {
      const neutral = view === 'back'
        ? '写实动物摄影，真实毛发与皮肤质感，保持该物种自然的解剖结构与体态，'
          + '固定同一物种、品种、毛色花纹与体型，自然站姿或坐姿；'
          + '动物保持自然形态，不拟人化、不直立行走、不添加人类服饰与配饰；'
          + '主体是真实的动物，不是人偶、雕塑或人形角色'
        : '写实动物摄影，真实毛发、皮肤与眼睛质感，保持该物种自然的解剖结构与体态，'
          + '固定同一物种、品种、毛色花纹、体型、五官与瞳色，自然站姿或坐姿，表情中性，'
          + '动物保持自然形态，不拟人化、不直立行走、不添加人类服饰与配饰；'
          + '主体是真实的动物，不是人偶、雕塑或人形角色';
      const pose = { front: '正面全身，面向镜头', side: '严格 90 度正侧面全身', back: ANIMAL_BACK_VIEW }[view];
      return `${identityFor(view)}${neutral}，${pose}，${SINGLE_VIEW_ANIMAL}，纯白背景`;
    }
    // 初始状态 = 角色日常服饰三视图：发型、服装与配饰完整保留，只要求中性姿态与纯白背景，
    // 作为初始状态变种图生图的基准形象；防雕塑表述保留，避免被画成纯白人台。
    const neutral = '全身角色设定图，完整呈现角色的日常形象：发型、体型、服装与配饰严格按照上述描述，'
      + '不更换、不增减任何衣物；自然站姿，自然表情，双手自然下垂，不持武器与剧情道具；'
      + '人物比例真实、质感自然，不是白色雕塑、人台模型或陶瓷效果';
    const pose = { front: '正面全身', side: '侧面全身', back: '背面全身' }[view];
    return `${identityFor(view)}${neutral}，${pose}，${SINGLE_VIEW_HUMAN}，纯白背景`;
  };
  return {
    front: storedPromptFor(src, 'front') || build('front'),
    side: storedPromptFor(src, 'side') || build('side'),
    back: storedPromptFor(src, 'back') || build('back'),
  };
}

// 初始状态变种图 = 初始状态体貌（身份锚定）+ 服饰 + 初始状态变种参数；代表角色在某分镜中的造型，套用工程美术风格。
export function buildStatePrompts(ch: any, state: any): { front: string; side: string; back: string } {
  // 身份锚定只取体貌：外貌字段可能混入服装描述，服装交给 outfit/初始状态变种参数表达，避免身份段重复带衣服。
  const identity = cleanBaseAppearance(state.appearance || state.base_appearance || ch.base_appearance || ch.appearance || '');
  const animal = detectCharacterKind({
    species: ch?.species,
    name: ch?.name,
    tags: ch?.tags,
    base_appearance: identity || ch?.base_appearance || ch?.appearance,
    appearance: identity,
  }) === 'animal';
  const outfit = String(state.outfit || '').trim();
  const performance = String(state.personality || '').trim();
  const extras = [state.hairstyle, state.age_stage, state.body_elements, state.accessories, state.held_props]
    .map((v) => String(v || '').trim()).filter(Boolean).join('，');
  // 用户自定义属性变量：工程文档里以 JSON 字符串存储，也兼容直接传数组。
  const customAttributes = (() => {
    const raw = state.custom_attributes;
    const list = Array.isArray(raw) ? raw : (() => {
      try { const parsed = JSON.parse(String(raw || '[]')); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
    })();
    return list.map((item: any) => {
      const key = String(item?.key ?? '').trim();
      const value = String(item?.value ?? '').trim();
      return key ? (value ? `${key}：${value}` : key) : '';
    }).filter(Boolean).join('，');
  })();
  // 快捷参数（表情/姿态/光线/时间/天气）、自定义属性与自由补充都直接进入提示词
  const quick = [
    state.expression ? `表情：${String(state.expression).trim()}` : '',
    state.pose ? `姿态：${String(state.pose).trim()}` : '',
    state.lighting ? `光线：${String(state.lighting).trim()}` : '',
    state.time_of_day ? `时间：${String(state.time_of_day).trim()}` : '',
    state.weather ? `天气：${String(state.weather).trim()}` : '',
    customAttributes ? `属性：${customAttributes}` : '',
    state.prompt_extra ? `补充：${String(state.prompt_extra).trim()}` : '',
  ].filter(Boolean).join('，');
  const buildCore = (body: string): string => [
    animal
      ? (body ? `角色外观以初始状态为基准：${body}` : '角色外观与初始状态参考保持一致')
      : (body ? `角色长相与体型以初始状态为基准：${body}` : '角色长相与体型与初始状态参考保持一致'),
    performance ? `性格与表演方向：${performance}` : '',
    outfit ? (animal ? `服饰与配饰：${outfit}` : `身着：${outfit}`) : '',
    extras ? `初始状态变种特征：${extras}` : '',
    quick ? `初始状态变种参数：${quick}` : '',
    animal ? '保持写实动物形态与自然体态，不拟人化、不直立行走' : '',
    state.description ? `情境：${state.description}` : '',
  ].filter(Boolean).join('，');
  const core = buildCore(identity);
  const backCore = animal ? buildCore(withoutAnimalBackFacialFeatures(identity)) : core;
  const pose: Record<'front' | 'side' | 'back', string> = animal
    ? {
        front: `正面全身，${SINGLE_VIEW_ANIMAL}`, side: `侧面全身，${SINGLE_VIEW_ANIMAL}`, back: `${ANIMAL_BACK_VIEW}，${SINGLE_VIEW_ANIMAL}`,
      }
    : {
        front: `正面全身，${SINGLE_VIEW_HUMAN}`, side: `侧面全身，${SINGLE_VIEW_HUMAN}`, back: `背面全身，${SINGLE_VIEW_HUMAN}`,
      };
  // 初始状态变种参数里出现光线/时间/天气/补充氛围时，白底会把氛围抹掉；改为呼应该初始状态变种的简洁背景。
  const hasSceneParams = !!(state.lighting || state.time_of_day || state.weather || state.prompt_extra)
    || /(天气|光线|灯光|时间|氛围|场景|环境|背景)/.test(customAttributes);
  const background = hasSceneParams
    ? (animal ? '背景简洁并呼应上述初始状态变种氛围，突出动物主体' : '背景简洁并呼应上述初始状态变种氛围，突出人物')
    : '白色背景';
  return {
    front: storedPromptFor(state, 'front') || `${core}，${pose.front}，${background}`,
    side: storedPromptFor(state, 'side') || `${core}，${pose.side}，${background}`,
    back: storedPromptFor(state, 'back') || `${backCore}，${pose.back}，${background}`,
  };
}

// ==================== 处理器 ====================

/** 历史工程把初始状态命名为旧称「白膜」，读取时归一为现名（不改磁盘数据） */
function normalizeBaseStateName(state: any): any {
  return state && state.is_base_model && state.name === '白膜' ? { ...state, name: '初始状态' } : state;
}

async function handleStatesList(charId: number, byCategory: boolean, category?: string): Promise<Response> {
  const path = activePath();
  if (!path) return jsonResponse({ states: [], grouped: {} });
  const doc = await loadRestDoc(path, 'characterStates');
  let states = doc.items.filter((s) => Number(s.character_id) === charId).map(normalizeBaseStateName);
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
  if (!state) return jsonResponse({ message: '初始状态变种不存在' }, 404);
  const incoming = normalizeKeys(body);
  delete incoming.id;
  Object.assign(state, incoming, { updated_at: new Date().toISOString() });
  saveRestDoc(path, 'characterStates', doc);
  return jsonResponse({ state });
}

async function handleStateDelete(charId: number, stateId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  const exists = doc.items.some((s) => Number(s.id) === stateId && Number(s.character_id) === charId);
  doc.items = doc.items.filter((s) => !(Number(s.id) === stateId && Number(s.character_id) === charId));
  saveRestDoc(path, 'characterStates', doc);
  if (exists) {
    const refs = await loadRestDoc(path, 'referenceImages');
    refs.items = refs.items.filter((item: any) => !(item?.asset_type === 'character_state' && Number(item?.asset_id) === stateId));
    saveRestDoc(path, 'referenceImages', refs);
  }
  return jsonResponse({ message: 'deleted' });
}

async function handleStateActivate(charId: number, stateId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  let activated: any = null;
  for (const s of doc.items) {
    if (Number(s.character_id) !== charId) continue;
    const on = Number(s.id) === stateId;
    s.is_active = on;
    if (on) activated = s;
  }
  if (!activated) return jsonResponse({ message: '初始状态变种不存在' }, 404);
  activated.updated_at = new Date().toISOString();
  saveRestDoc(path, 'characterStates', doc);
  // 同步角色激活的初始状态变种指针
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
  if (!src) return jsonResponse({ message: '初始状态变种不存在' }, 404);
  const now = new Date().toISOString();
  const clone = {
    ...src,
    id: doc.nextId++,
    name: body?.newName || `${src.name || '初始状态变种'} 副本`,
    is_active: false,
    created_at: now,
    updated_at: now,
  };
  doc.items.push(clone);
  saveRestDoc(path, 'characterStates', doc);
  const refs = await loadRestDoc(path, 'referenceImages');
  const sourceRefs = refs.items.filter((ref: any) => ref?.asset_type === 'character_state' && Number(ref?.asset_id) === stateId);
  for (const ref of sourceRefs) {
    refs.items.push({
      ...ref,
      id: refs.nextId++,
      asset_id: clone.id,
      created_at: now,
      updated_at: now,
    });
  }
  saveRestDoc(path, 'referenceImages', refs);
  return jsonResponse({ state: clone });
}

async function handleStateBaseModelImageDelete(charId: number, stateId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  const state = findById(doc.items, stateId);
  if (!state) return jsonResponse({ message: '初始状态变种不存在' }, 404);
  for (const f of ['image_url', 'front_view_url', 'side_view_url', 'back_view_url']) state[f] = null;
  // 图片清空后不能保留「已生成/生成失败」，否则界面状态与实际媒体矛盾，也看不出需要重新生成。
  state.generation_status = 'idle';
  state.generation_error = null;
  state.updated_at = new Date().toISOString();
  saveRestDoc(path, 'characterStates', doc);
  return jsonResponse({ state });
}

async function loadCharacterReferenceUrls(path: string, characterId: number): Promise<string[]> {
  const doc = await loadRestDoc(path, 'referenceImages');
  const items = Array.isArray(doc.items) ? doc.items : [];
  return items
    .filter((item: any) => item?.asset_type === 'character' && Number(item?.asset_id) === characterId)
    .map((item: any) => String(item?.image_url || '').trim())
    .filter(Boolean);
}

async function loadStateReferenceUrls(path: string, stateId: number): Promise<string[]> {
  const doc = await loadRestDoc(path, 'referenceImages');
  const items = Array.isArray(doc.items) ? doc.items : [];
  return items
    .filter((item: any) => item?.asset_type === 'character_state' && Number(item?.asset_id) === stateId)
    .map((item: any) => String(item?.image_url || '').trim())
    .filter(Boolean);
}

// 初始状态变种三视图生成（作用于 characterStates）
async function handleStateGenerateViews(charId: number, stateId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characterStates');
  const state = findById(doc.items, stateId);
  if (!state) return jsonResponse({ message: '初始状态变种不存在' }, 404);
  const cdoc = await loadRestDoc(path, 'characters');
  const ch = findById(cdoc.items, charId) || {};
  const projectId = Number(ch.project_id) || 0;
  const isBase = !!state.is_base_model;
  const prompts = isBase
    ? buildBaseModelPrompts({ ...ch, ...state, base_appearance: state.appearance || state.base_appearance || ch.base_appearance })
    : buildStatePrompts(ch, state);
  // 初始状态优先使用初始状态变种参考图并回退角色参考图；初始状态变种参考图优先，再补初始状态对应视角作为身份锚点。
  const baseState = isBase ? null : doc.items.find((s) => Number(s.character_id) === charId && s.is_base_model);
  const baseReady = !!(baseState?.front_view_url && baseState?.side_view_url && baseState?.back_view_url);
  const stateRefs = await loadStateReferenceUrls(path, stateId);
  const characterRefs = isBase && !stateRefs.length ? await loadCharacterReferenceUrls(path, charId) : [];
  const baseRefs = stateRefs.length ? stateRefs : characterRefs;
  const refFor = (view: 'front' | 'side' | 'back'): string[] | undefined => {
    if (isBase) return baseRefs.length ? [...baseRefs] : undefined;
    const refs = [...stateRefs];
    if (baseReady && baseState) {
      const url = String(baseState[`${view}_view_url`] || '').trim();
      if (url && !refs.includes(url)) refs.push(url);
    }
    return refs.length ? refs : undefined;
  };
  const views = resolveTargetViews(body?.regenerateOnly);
  // 上一轮任务仍在跑时直接拦住：重复提交会双倍付费，两个任务还会互相覆盖同一记录的回写。
  if (state.generation_status === 'generating' && isAssetJobRunning(state.generation_job_id)) {
    return jsonResponse({ message: '该初始状态变种的三视图仍在生成中，请等当前任务结束（可在站内信查看进度）', code: 'GENERATION_IN_PROGRESS' }, 409);
  }
  state.generation_status = 'generating';
  // 提交时先清空上一轮的任务号与失败原因：失败回写靠任务号认领本次任务，迟到失败不能接管新一轮生成。
  state.generation_job_id = null;
  state.generation_error = null;
  saveRestDoc(path, 'characterStates', doc);
  let jobId = '';
  jobId = submitGenJob({
    workflowType: 'character_state_views_generation',
    workflowName: '初始状态变种三视图生成',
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
        // 初始状态变种图：侧/背以刚生成的正面图为一致性锚点，初始状态对应视角只做体型/角度参考。
        // 否则三张图各自独立生成，服装、体型与道具很容易各画一套（用户反馈的“视角差距过大”）。
        if (!isBase && view !== 'front') {
          const anchor = anchorFront();
          if (anchor && !refs.includes(anchor)) {
            refs.push(anchor);
            const angle = view === 'side' ? '严格 90 度正侧面（不要 3/4 侧身）' : '严格正背面（不要回眸或侧逆视角）';
            const isAnimal = detectCharacterKind({
              species: ch?.species,
              name: ch?.name,
              tags: ch?.tags,
              base_appearance: state.appearance || state.base_appearance || ch.base_appearance || ch.appearance,
            }) === 'animal';
            const supportingRefs = stateRefs.length ? '其余参考图用于确认初始状态体型、视角与已上传的初始状态变种设定' : '其余参考图仅用于体型与视角';
            // 动物没有人物服装与鞋子的概念：一致性锚点改锁毛色花纹与自然体态，避免“不得赤脚”这类人形要求。
            prompt = isAnimal
              ? `${prompt}；图片${refs.length}为当前初始状态变种正面图（动物外观、毛色花纹、配饰、道具与氛围的一致性基准），${supportingRefs}；要求同一只动物、同一毛色花纹与配饰、同一道具与光线，仅视角不同，不得出现人物或人形化；视角要求：${angle}`
              : `${prompt}；图片${refs.length}为当前初始状态变种正面图（人物、服装、发型、道具与氛围的一致性基准），${supportingRefs}；要求同一人物、同一套服装与配饰（含鞋子与脚部，不得赤脚、不得增减或更换任何衣物）、同一道具与光线，仅视角不同；视角要求：${angle}`;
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

// 角色三视图生成（作用于 character 本体，初始状态降级路径）
async function handleGenerateViews(charId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const doc = await loadRestDoc(path, 'characters');
  const ch = findById(doc.items, charId);
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
  const projectId = Number(ch.project_id) || 0;
  const prompts = buildBaseModelPrompts(ch);
  const referenceUrls = await loadCharacterReferenceUrls(path, charId);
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
      // 三视图按工程统一画风生成（画风由工程设置注入，素材描述本身不带画风词）
      const refImageUrls = referenceUrls.length ? referenceUrls : undefined;
      const front = await genImageToUrl({ imageModel: body?.imageModel, prompt: prompts.front, projectId, nameHint: `char${charId}_front`, refImageUrls });
      const side = await genImageToUrl({ imageModel: body?.imageModel, prompt: prompts.side, projectId, nameHint: `char${charId}_side`, refImageUrls });
      const back = await genImageToUrl({ imageModel: body?.imageModel, prompt: prompts.back, projectId, nameHint: `char${charId}_back`, refImageUrls });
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
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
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
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
  const model = await pickTextModel(body?.textModel);
  if (!model) return jsonResponse({ message: '请先配置可用的文本模型' }, 400);
  const animal = detectCharacterKind(ch) === 'animal';
  const sys = animal
    ? '你是专业的 AI 绘画提示词工程师。为“角色初始状态（默认参考态）”产出正面/侧面/背面提示词。' +
      '角色为动物：只锁定物种/品种、毛色花纹、体型、五官与瞳色，保持写实动物形态，自然站姿（四足动物四足着地）、中性表情、纯白背景；' +
      '不得拟人化、不得直立行走、不得添加人类服饰，画面中不出现人物；' +
      '只保留动物本身（毛色、瞳色、体型、五官等），不得引入服饰、道具与剧情细节。' +
      '严格只输出 JSON：{"style":"画风","front":"正面提示词","side":"侧面提示词","back":"背面提示词"}，全部中文。'
    : '你是专业的 AI 绘画提示词工程师。为“角色初始状态（日常形象参考态）”产出正面/侧面/背面三视图提示词。' +
      '初始状态是角色的日常服饰三视图：锁定长相、体型、发型与日常服装配饰（剧本中的常见形象），自然站姿、自然表情、纯白背景；' +
      '必须保留日常服饰的完整描述（衣、裤/裙、鞋、帽、围巾等），不得剔除服装；只剔除武器与手持剧情道具；' +
      '发型、服装与配饰在三张视图中必须完全一致，画面中不出现场景、道具与文字；' +
      '不得写画风、渲染风格、材质或引擎类描述（画风由工程设置统一注入）。' +
      '严格只输出 JSON：{"style":"画风","front":"正面提示词","side":"侧面提示词","back":"背面提示词"}，全部中文。';
  const user = `角色名称：${ch.name || ''}\n角色日常形象（含服装）：${ch.base_appearance || ch.appearance || ''}\n用户补充：${body?.userNote || ''}`;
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
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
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
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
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
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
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
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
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
  if (!ch) return jsonResponse({ message: '角色不存在' }, 404);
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

/**
 * 删除角色：级联清理其初始状态变种、服装与参考图（分镜绑定由调用方删除前解除）。
 * 与资源面板确认文案一致；外部智能体 delete_character 也走这条路由。
 */
async function handleCharacterDelete(charId: number, body: any): Promise<Response> {
  const path = await resolvePath(body?.project_id ?? body?.projectId);
  if (!path) return jsonResponse({ message: '未打开本地工程' }, 400);
  const chDoc = await loadRestDoc(path, 'characters');
  const character = findById(chDoc.items, charId);
  if (!character) return jsonResponse({ message: '角色不存在' }, 404);

  const stateDoc = await loadRestDoc(path, 'characterStates');
  const stateIds = stateDoc.items.filter((s) => Number(s.character_id) === charId).map((s) => Number(s.id));
  if (stateIds.length) {
    stateDoc.items = stateDoc.items.filter((s) => Number(s.character_id) !== charId);
    saveRestDoc(path, 'characterStates', stateDoc);
  }

  const costumeDoc = await loadRestDoc(path, 'costumes');
  const costumeIds = costumeDoc.items.filter((c) => Number(c.character_id) === charId).map((c) => Number(c.id));
  if (costumeIds.length) {
    costumeDoc.items = costumeDoc.items.filter((c) => Number(c.character_id) !== charId);
    saveRestDoc(path, 'costumes', costumeDoc);
  }

  const stateIdSet = new Set(stateIds);
  const refDoc = await loadRestDoc(path, 'referenceImages');
  const beforeRefs = refDoc.items.length;
  refDoc.items = refDoc.items.filter((item: any) => !(
    (item?.asset_type === 'character' && Number(item?.asset_id) === charId)
    || (item?.asset_type === 'character_state' && stateIdSet.has(Number(item?.asset_id)))
  ));
  if (refDoc.items.length !== beforeRefs) saveRestDoc(path, 'referenceImages', refDoc);

  // 分镜绑定由调用方移除（资源面板/AI 桥接在删除前 PATCH storyboards），
  // 这里只保证角色域内的衍生数据不残留。
  chDoc.items = chDoc.items.filter((c) => Number(c.id) !== charId);
  saveRestDoc(path, 'characters', chDoc);
  return jsonResponse({ message: 'deleted', statesRemoved: stateIds.length, costumesRemoved: costumeIds.length });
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

  // 初始状态变种：by-category
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/by-category$/))) {
    if (m === 'GET') return handleStatesList(Number(mt[1]), true, url.searchParams.get('category') || undefined);
  }
  // 初始状态变种：历史（回放空历史）
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/history$/))) {
    if (m === 'GET') return jsonResponse({ history: [], total: 0 });
  }
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/history$/))) {
    if (m === 'GET') return jsonResponse({ history: [], total: 0 });
  }
  // 状态：base-model-image 清除
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/base-model-image$/)) && m === 'DELETE') {
    return handleStateBaseModelImageDelete(Number(mt[1]), Number(mt[2]), body || {});
  }
  // 初始状态变种：activate
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/activate$/)) && m === 'PUT') {
    return handleStateActivate(Number(mt[1]), Number(mt[2]), body || {});
  }
  // 初始状态变种：duplicate
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/duplicate$/)) && m === 'POST') {
    return handleStateDuplicate(Number(mt[1]), Number(mt[2]), body || {});
  }
  // 初始状态变种：generate-views
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/generate-views$/)) && m === 'POST') {
    return handleStateGenerateViews(Number(mt[1]), Number(mt[2]), body || {});
  }
  // 状态：analyze（文本，返回中性摘要）
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)\/analyze$/)) && m === 'POST') {
    return jsonResponse({ message: 'ok', analysis: '' });
  }
  // 初始状态变种：列表 / 创建
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states$/))) {
    if (m === 'GET') return handleStatesList(Number(mt[1]), false);
    if (m === 'POST') return handleStateCreate(Number(mt[1]), body || {});
  }
  // 初始状态变种：更新 / 删除
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/states\/(\d+)$/))) {
    if (m === 'PUT' || m === 'PATCH') return handleStateUpdate(Number(mt[1]), Number(mt[2]), body || {});
    if (m === 'DELETE') return handleStateDelete(Number(mt[1]), Number(mt[2]), body || {});
  }
  // 激活初始状态变种
  if ((mt = p.match(/^\/api\/characters\/(\d+)\/active-state$/)) && m === 'GET') {
    const path = activePath();
    const doc = path ? await loadRestDoc(path, 'characterStates') : { items: [] };
    const active = doc.items.find((s) => Number(s.character_id) === Number(mt![1]) && s.is_active) || null;
    return jsonResponse({ state: active ? normalizeBaseStateName(active) : null });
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

  // 单条角色 DELETE：级联清理初始状态变种/服装/参考图，并解除分镜里的角色绑定。
  // 确认文案承诺了「同步移除初始状态、初始状态变种、服装等衍生资源」，只删角色本体就会留下孤儿数据。
  if ((mt = p.match(/^\/api\/characters\/(\d+)$/)) && m === 'DELETE') return handleCharacterDelete(Number(mt[1]), body || {});

  return null;
}
