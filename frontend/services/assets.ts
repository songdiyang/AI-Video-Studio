/**
 * 将内网 MinIO URL 规范化为 /storage/ 相对路径
 * 例: http://39.105.158.61:9000/nanostory/images/xxx.png → /storage/images/xxx.png
 */
function normalizeStorageUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  // 已经是 /storage/ 开头的相对路径，直接返回
  if (url.startsWith('/storage/')) return url;
  // 匹配 http(s)://{minio-host}:{port}/{bucket}/xxx 格式
  const match = url.match(/^https?:\/\/[^/]+\/nanostory\/(.+)$/);
  if (match) return `/storage/${match[1]}`;
  return url;
}

/** 规范化角色数据中的所有 MinIO URL */
function normalizeCharacterUrls<T extends Record<string, any>>(char: T): T {
  if (!char) return char;
  const urlFields = ['image_url', 'front_view_url', 'side_view_url', 'back_view_url', 'character_sheet_url', 'concept_image_url', 'base_model_image_url', 'active_state_image_url', 'first_state_front_view_url'];
  const result: Record<string, any> = { ...char };
  for (const field of urlFields) {
    if (result[field]) {
      result[field] = normalizeStorageUrl(result[field]);
    }
  }
  return result as T;
}

/** 规范化场景数据中的所有 MinIO URL */
function normalizeSceneUrls<T extends Record<string, any>>(scene: T): T {
  if (!scene) return scene;
  const urlFields = ['image_url', 'reverse_image_url', 'reference_image_url'];
  const result: Record<string, any> = { ...scene };
  for (const field of urlFields) {
    if (result[field]) {
      result[field] = normalizeStorageUrl(result[field]);
    }
  }
  return result as T;
}

/** 规范化初始状态变种数据中的所有 MinIO URL */
function normalizeStateUrls<T extends Record<string, any>>(state: T): T {
  if (!state) return state;
  const urlFields = ['image_url', 'front_view_url', 'side_view_url', 'back_view_url'];
  const result: Record<string, any> = { ...state };
  for (const field of urlFields) {
    if (result[field]) {
      result[field] = normalizeStorageUrl(result[field]);
    }
  }
  // 规范化 equipped_props 中每个道具的 image_url
  if (Array.isArray(result.equipped_props)) {
    result.equipped_props = result.equipped_props.map((ep: any) => ({
      ...ep,
      image_url: ep.image_url ? normalizeStorageUrl(ep.image_url) : ep.image_url,
    }));
  }
  // 历史工程把初始状态存成了旧称「白膜」，读取时归一为现名（不改磁盘数据）
  if (result.is_base_model && result.name === '白膜') result.name = '初始状态';
  return result as T;
}

// 标签分组接口
export interface TagGroup {
  id: number;
  user_id: number;
  name: string;
  color: string;
  sort_order: number;
  created_at?: string;
  updated_at?: string;
}

// 角色标签分组条目
export interface CharacterTagGroupEntry {
  groupId: number;
  groupName: string;
  tags: string[];
}

export interface Character {
  id: number;
  user_id: number;
  project_id?: number;
  name: string;
  description: string;
  appearance: string;
  base_appearance?: string;   // 初始状态体貌描述（不含服装的身体特征）
  outfit_appearance?: string; // 服装外貌描述（服装、配饰等可更换装饰）
  personality: string;
  gender?: 'male' | 'female' | 'unknown';
  image_url: string;
  front_view_url?: string;
  side_view_url?: string;
  back_view_url?: string;
  character_sheet_url?: string;
  concept_image_url?: string;
  concept_generation_status?: 'idle' | 'generating' | 'completed' | 'failed';
  generation_status?: 'idle' | 'generating' | 'completed' | 'failed';
  /** 上一次生成失败的原因（服务层回写），用于界面与智能体给出可重试的提示 */
  generation_error?: string | null;
  /** 本次生成任务号；失败回写靠它认领，避免迟到失败覆盖新一轮生成 */
  generation_job_id?: string | null;
  generation_prompt?: string;
  tags: string;
  tag_groups_json?: CharacterTagGroupEntry[] | null;
  project_name?: string;
  states_count?: number;
  use_reference_images?: boolean;
  // 初始状态/服装/初始状态变种概要（来自 getByProject API 的 LEFT JOIN）
  base_model_image_url?: string;     // 初始状态正面图 URL
  has_base_model_views?: number; // 是否已生成初始状态三视图（0/1）
  active_state_name?: string;        // 当前激活初始状态变种名称
  active_state_outfit?: string;      // 当前激活初始状态变种服装描述
  active_state_image_url?: string;   // 当前激活初始状态变种正面图
  first_state_front_view_url?: string; // 第一个初始状态变种的正面图（初始状态优先，列表预览用）
  created_at: string;
  updated_at: string;
}

export interface SpatialLayout {
  foreground?: string;
  midground?: string;
  background?: string;
  depthNotes?: string;
}

export interface CameraDefaults {
  angle?: string;      // 平视/仰视/俑视
  distance?: string;   // 远景/中景/近景/特写
  height?: string;     // 低角度/水平/高角度
  movement?: string;   // 固定/推拉/环绕
}

export interface Scene {
  id: number;
  user_id: number;
  project_id?: number | null;
  script_id?: number | null;
  name: string;
  description: string;
  environment: string;
  lighting: string;
  mood: string;
  image_url: string;
  reverse_image_url?: string;
  sketch_url?: string | null;
  reference_image_url?: string | null;
  tags: string;
  project_name?: string;
  studio_id?: number | null;
  studio_name?: string | null;
  spatial_layout?: SpatialLayout | null;
  camera_defaults?: CameraDefaults | null;
  source?: string;
  created_at: string;
  updated_at: string;
}

export interface Prop {
  id: number;
  user_id: number;
  project_id: number;
  name: string;
  description: string;
  category: string;
  image_url: string;
  tags: string;
  generation_status?: 'idle' | 'generating' | 'completed' | 'failed';
  generation_prompt?: string;
  style_config?: PropStyleConfig | null;
  // 道具系统扩展字段
  prop_type?: 'permanent' | 'interactive' | 'held';
  is_equipped?: boolean;
  front_view_url?: string;
  side_view_url?: string;
  back_view_url?: string;
  created_at: string;
  updated_at: string;
}

export interface HeldPropsRef {
  held_props: string;
  state_name: string;
  state_id: number;
  character_name: string;
  character_id: number;
  project_id: number;
}

// 初始状态变种关联的道具信息
export interface EquippedProp {
  prop_id: number;
  name: string;
  image_url: string;
  prop_type: 'permanent' | 'interactive' | 'held';
  hand_position: string;
  usage_mode: string;
}

// 道具样式配置接口
export interface PropStyleConfig {
  material?: string;
  primaryColor?: string;
  secondaryColor?: string;
  texture?: string;
  size?: string;
  condition?: string;
  style?: string;
  era?: string;
  details?: string;
}

// 道具状态接口
export interface PropState {
  id: number;
  prop_id: number;
  name: string;
  description: string;
  image_url: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

// 道具生成状态响应
export interface PropGenerationStatusResponse {
  status: 'idle' | 'generating' | 'completed' | 'failed';
  imageUrl?: string;
  prompt?: string;
  job?: {
    jobId: string;
    status: string;
    currentStep: number;
    error?: string;
  } | null;
}

// ============================================================
// 初始状态变种接口
// ============================================================

/** 音色配置（参考 Seedance 1.5 + TTS 参数体系） */
export interface VoiceConfig {
  voice_description: string;     // 音色描述，如"清脆甜美的少女音"
  gender: 'male' | 'female' | 'neutral';
  age_group: 'child' | 'teen' | 'young' | 'middle' | 'elder';
  language: string;              // 语言，如 zh-CN
  emotion: 'neutral' | 'cheerful' | 'sad' | 'angry' | 'excited' | 'calm' | 'shy' | 'brave';
  style: 'gentle' | 'lively' | 'serious' | 'playful' | 'elegant' | 'rough' | 'soft';
  speed: number;                 // 语速 0.5~2.0
  pitch: number;                 // 音高 -10~10
  volume: number;                // 音量 0.5~2.0
  dialect?: string;              // 方言
  seedance_prompt?: string;      // Seedance 1.5 英文音色提示词
}

/** 用户在初始状态变种里自由添加的属性变量：key 为属性名，value 为内容，拼进初始状态变种提示词。 */
export interface StateAttribute {
  key: string;
  value: string;
}

export interface CharacterState {
  id: number;
  character_id: number;
  /** 工程归属：本地路由靠它定位工程文档，缺省时退回当前活动工程 */
  project_id?: number | null;
  is_base_model?: boolean;    // 是否为初始状态
  costume_id?: number | null; // 关联的服装ID
  name: string;
  description: string;
  appearance: string;
  /** 当前初始状态变种的性格与表演方向，创建时可从初始状态继承并独立调整 */
  personality?: string;
  gender?: 'male' | 'female' | 'unknown';
  image_url: string;
  front_view_url: string;
  side_view_url: string;
  back_view_url: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
  // 新增外观属性
  outfit?: string;           // 服装描述
  age_stage?: string;        // 年龄阶段
  hairstyle?: string;        // 发型描述
  accessories?: string;      // 配饰JSON
  body_elements?: string;    // 身体元素（纹身、疤痕、胎记等，初始状态专用）
  held_props?: string;       // 手持道具描述（当前初始状态变种下角色手里拿着或身上携带的物品）
  // 初始状态变种快捷参数（编辑器预设芯片写入，生成提示词时自动拼装）
  expression?: string;       // 表情
  pose?: string;             // 姿态 / 动作
  lighting?: string;         // 光线
  time_of_day?: string;      // 时间
  weather?: string;          // 天气
  prompt_extra?: string;     // 自定义补充描述
  /** 用户自定义属性变量（JSON 数组字符串存储）：如 [{ key: '情绪', value: '紧张' }] */
  custom_attributes?: StateAttribute[] | string;
  use_reference_images?: boolean; // 是否使用参考图生成
  is_active?: boolean;       // 是否激活
  generation_prompt?: string;
  generation_status?: 'idle' | 'generating' | 'completed' | 'failed';
  /** 上一次生成失败的原因（服务层回写）；失败态需要可重试，不能只停在「生成中」 */
  generation_error?: string | null;
  generation_job_id?: string | null;
  // 初始状态变种分类和标签
  state_category?: StateCategory | StateCategory[];  // 初始状态变种分类（支持多选）
  tags?: string;                   // 初始状态变种标签JSON数组
  // 音色配置
  voice_config?: VoiceConfig | string | null;
  // 关联服装资产信息（LEFT JOIN costumes）
  costume_name?: string | null;
  costume_image_url?: string | null;
  costume_generation_status?: 'pending' | 'generating' | 'completed' | 'failed' | null;
  costume_outfit_prompt?: string | null;
  // 关联道具信息（LEFT JOIN character_state_props + props）
  equipped_props?: EquippedProp[];
}

const GENERATING_STALE_MS = 10 * 60 * 1000;

/** 生成中超过 10 分钟未更新即视为失效，允许用户重新生成。 */
export function isStaleGeneratingState(
  state: Pick<CharacterState, 'generation_status' | 'updated_at' | 'created_at'>,
  now = Date.now(),
): boolean {
  if (state.generation_status !== 'generating') return false;
  const updated = Date.parse(state.updated_at || state.created_at || '');
  return Number.isFinite(updated) && now - updated >= GENERATING_STALE_MS;
}

// 初始状态变种分类类型
export type StateCategory = 'daily' | 'costume' | 'time' | 'effect';

// 初始状态变种分类配置
export const STATE_CATEGORIES: { key: StateCategory; label: string; color: string; icon: string }[] = [
  { key: 'daily', label: '日常变种', color: 'blue', icon: 'User' },
  { key: 'costume', label: '服装变化', color: 'pink', icon: 'Shirt' },
  { key: 'time', label: '时间相关', color: 'purple', icon: 'Clock' },
  { key: 'effect', label: '效果变种', color: 'amber', icon: 'Sparkles' },
];

// 初始状态变种变更历史记录
export interface CharacterStateHistoryEntry {
  id: number;
  character_id: number;
  state_id: number;
  action: 'created' | 'updated' | 'activated' | 'deactivated' | 'deleted' | 'duplicated';
  changes: Record<string, { from: any; to: any }> | null;
  snapshot: Partial<CharacterState> | null;
  performed_by: number;
  created_at: string;
}

// 历史查询响应
export interface CharacterStateHistoryResponse {
  history: CharacterStateHistoryEntry[];
  total: number;
  limit: number;
  offset: number;
}

// 年龄阶段选项
export const AGE_STAGES = ['童年', '少年', '青年', '中年', '老年'] as const;
export type AgeStage = typeof AGE_STAGES[number];

// ============================================================
// 资产参考图接口
// ============================================================

export type AssetReferenceType = 'character' | 'character_state' | 'prop';

/** 参考图视角类型 */
export type ReferenceViewType = 'front' | 'side' | 'back' | 'other';

/** 视角类型配置：标签、描述、颜色 */
export const VIEW_TYPE_CONFIG: Record<ReferenceViewType, { label: string; desc: string; color: string }> = {
  front: { label: '正面', desc: '角色正面形象，适用于面部特写、正面全身等場景', color: 'text-blue-400' },
  side: { label: '侧面', desc: '角色侧面轮廓，适用于过肩镜头、侧面特写等場景', color: 'text-green-400' },
  back: { label: '背面', desc: '角色背面形象，适用于背影镜头、远景等場景', color: 'text-purple-400' },
  other: { label: '其他', desc: '其他参考图，用于补充角色细节', color: 'text-slate-400' }
};

export interface AssetReferenceImage {
  id: number;
  asset_type: AssetReferenceType;
  asset_id: number;
  image_url: string;
  description: string | null;
  view_type: ReferenceViewType;
  sort_order: number;
  is_enabled: boolean;
  created_at: string;
}

// 角色API
export async function fetchCharacters(): Promise<Character[]> {
  const response = await fetch('/api/characters');
  if (!response.ok) {
    throw new Error('获取角色列表失败');
  }
  const data = await response.json();
  return (data.characters || []).map(normalizeCharacterUrls);
}

/** 按项目获取角色列表（支持团队成员访问） */
export async function fetchCharactersByProject(projectId: number): Promise<Character[]> {
  const response = await fetch(`/api/characters/project/${projectId}`);
  if (!response.ok) {
    throw new Error('获取项目角色列表失败');
  }
  const data = await response.json();
  return (data.characters || []).map(normalizeCharacterUrls);
}

export async function createCharacter(character: Partial<Character>): Promise<Character> {
  const response = await fetch('/api/characters', {
    method: 'POST',
    headers: { 
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(character)
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '创建角色失败');
  }
  const data = await response.json();
  return normalizeCharacterUrls(data.character);
}

export async function updateCharacter(id: number, character: Partial<Character>): Promise<Character> {
  const response = await fetch(`/api/characters/${id}`, {
    method: 'PUT',
    headers: { 
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(character)
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '更新角色失败');
  }
  const data = await response.json();
  return normalizeCharacterUrls(data.character);
}

export async function deleteCharacter(id: number, projectId?: number | null): Promise<void> {
  const response = await fetch(`/api/characters/${id}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(projectId ? { project_id: projectId } : {}),
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '删除角色失败');
  }
}

/**
 * 获取单个角色详情
 */
export async function fetchCharacter(characterId: number): Promise<Character> {
  const response = await fetch(`/api/characters/${characterId}`);
  if (!response.ok) {
    throw new Error('获取角色详情失败');
  }
  const data = await response.json();
  return normalizeCharacterUrls(data.character);
}

/**
 * 上传角色参考图片
 */
export async function uploadCharacterImage(
  characterId: number,
  file: File
): Promise<{ image_url: string }> {
  const formData = new FormData();
  formData.append('image', file);

  const response = await fetch(`/api/characters/${characterId}/upload-image`, {
    method: 'POST',
    body: formData
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '上传图片失败');
  }
  return response.json();
}

// 场景API
export async function fetchScenes(): Promise<Scene[]> {
  const response = await fetch('/api/scenes');
  if (!response.ok) {
    throw new Error('获取场景列表失败');
  }
  const data = await response.json();
  return (data.scenes || []).map(normalizeSceneUrls);
}

/** 按项目获取影棚列表（分镜绑定 / 导演空间 / 节点画布的影棚数据源）。
 *  影棚唯一数据源是 studios 集合（= 资源面板「影棚」页），不再读旧的 scenes 集合，
 *  保证「分镜里看到的影棚」与「资源面板里的影棚」始终一致。
 *  scriptId 形参保留兼容：影棚按工程维度聚合，不再按剧本过滤。 */
export async function fetchScenesByProject(projectId: number, scriptId?: number): Promise<Scene[]> {
  void scriptId;
  const response = await fetch(`/api/studios?projectId=${projectId}`);
  if (!response.ok) {
    throw new Error('获取项目影棚列表失败');
  }
  const data = await response.json();
  return (data.studios || []).map((s: any): Scene => normalizeSceneUrls({
    id: s.id,
    user_id: s.user_id ?? 0,
    project_id: s.project_id ?? projectId,
    name: s.name ?? '',
    description: s.description ?? '',
    environment: '',
    lighting: '',
    mood: '',
    image_url: s.scene_image_url ?? s.cover_image_url ?? s.nine_grid_image_url ?? '',
    tags: '',
    studio_id: s.id,
    studio_name: s.name ?? '',
    created_at: s.created_at ?? '',
    updated_at: s.updated_at ?? '',
  }));
}

export async function createScene(scene: Partial<Scene>): Promise<Scene> {
  const response = await fetch('/api/scenes', {
    method: 'POST',
    headers: { 
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(scene)
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '创建场景失败');
  }
  const data = await response.json();
  return normalizeSceneUrls(data.scene);
}

export async function updateScene(id: number, scene: Partial<Scene>): Promise<Scene> {
  const response = await fetch(`/api/scenes/${id}`, {
    method: 'PUT',
    headers: { 
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(scene)
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '更新场景失败');
  }
  const data = await response.json();
  return normalizeSceneUrls(data.scene);
}

export async function deleteScene(id: number): Promise<void> {
  const response = await fetch(`/api/scenes/${id}`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '删除场景失败');
  }
}

// ===================== 场景图片提示词生成/优化 =====================

export interface GenerateScenePromptParams {
  /** 文本模型名（必填） */
  textModel: string;
  /** 'A' | 'B' | 'both'，默认 'both' */
  face?: 'A' | 'B' | 'both';
  /** 当前 A 面提示词，传入代表"优化"模式 */
  basePromptA?: string;
  /** 当前 B 面提示词，传入代表"优化"模式 */
  basePromptB?: string;
  /** 用户对优化方向的自然语言建议（可选） */
  userNote?: string;
}

export interface GenerateScenePromptResult {
  message?: string;
  sceneId: number;
  face: 'A' | 'B' | 'both';
  style?: string;
  promptA?: string;
  promptB?: string;
}

/**
 * AI 生成或优化场景图片的提示词（纯文本接口，不生成图片）
 * 未传 basePromptX → 首次生成；传入 basePromptX → 基于当前版本优化
 */
export async function generateSceneImagePrompt(
  sceneId: number,
  params: GenerateScenePromptParams
): Promise<GenerateScenePromptResult> {
  const response = await fetch(`/api/scenes/${sceneId}/generate-image-prompt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.message || '生成场景提示词失败');
  }
  return data as GenerateScenePromptResult;
}

// ===================== 角色图片提示词生成/优化 =====================

export interface GenerateCharacterPromptParams {
  /** 文本模型名（必填） */
  textModel: string;
  /** 'front' | 'side' | 'back' | 'all'，默认 'all' */
  views?: 'front' | 'side' | 'back' | 'all';
  /** 当前正面提示词，传入代表"优化"模式 */
  basePromptFront?: string;
  /** 当前侧面提示词，传入代表"优化"模式 */
  basePromptSide?: string;
  /** 当前背面提示词，传入代表"优化"模式 */
  basePromptBack?: string;
  /** 用户对优化方向的自然语言建议（可选） */
  userNote?: string;
  /** 初始状态变种 ID（为其生成时传入） */
  stateId?: number;
}

export interface GenerateCharacterPromptResult {
  message?: string;
  characterId: number;
  style?: string;
  views: string[];
  promptFront?: string;
  promptSide?: string;
  promptBack?: string;
}

/**
 * AI 生成或优化角色三视图的提示词（纯文本接口，不生成图片）
 * 未传 basePromptX → 首次生成；传入 basePromptX → 基于当前版本优化
 */
export async function generateCharacterImagePrompt(
  characterId: number,
  params: GenerateCharacterPromptParams
): Promise<GenerateCharacterPromptResult> {
  const response = await fetch(`/api/characters/${characterId}/generate-image-prompt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.message || '生成角色提示词失败');
  }
  return data as GenerateCharacterPromptResult;
}

// 道具API
export async function fetchProps(): Promise<{ props: Prop[]; heldPropsRefs: HeldPropsRef[] }> {
  const response = await fetch('/api/props');
  if (!response.ok) {
    throw new Error('获取道具列表失败');
  }
  const data = await response.json();
  // 规范化道具 URL（MinIO 内网地址 → /storage/ 相对路径）
  const urlFields = ['image_url', 'front_view_url', 'side_view_url', 'back_view_url'] as const;
  const props = (data.props || []).map((p: any) => {
    for (const field of urlFields) {
      if (p[field]) p[field] = normalizeStorageUrl(p[field]);
    }
    return p;
  });
  return { props, heldPropsRefs: data.heldPropsRefs || [] };
}

export async function createProp(prop: Partial<Prop>): Promise<Prop> {
  const response = await fetch('/api/props', {
    method: 'POST',
    headers: { 
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(prop)
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '创建道具失败');
  }
  const data = await response.json();
  return data.prop;
}

export async function updateProp(id: number, prop: Partial<Prop>): Promise<Prop> {
  const response = await fetch(`/api/props/${id}`, {
    method: 'PUT',
    headers: { 
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(prop)
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '更新道具失败');
  }
  const data = await response.json();
  return data.prop;
}

export async function deleteProp(id: number): Promise<void> {
  const response = await fetch(`/api/props/${id}`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || '删除道具失败');
  }
}
// ============================================================
// 标签分组 API
// ============================================================

// 预设颜色方案 - 优化对比度，符合 WCAG AA 标准
export const TAG_GROUP_COLORS = [
  '#dc2626', // 红 - 更深的红色
  '#ea580c', // 橙 - 更深的橙色
  '#ca8a04', // 黄 - 金黄色
  '#16a34a', // 绿 - 更深的绿色
  '#0891b2', // 青 - 更深的青色
  '#2563eb', // 蓝 - 更深的蓝色
  '#7c3aed', // 紫 - 更深的紫色
  '#db2777', // 粉 - 更深的粉色
  '#4b5563', // 灰 - 更深的灰色
  '#78350f', // 棕 - 更深的棕色
];

export async function fetchTagGroups(): Promise<TagGroup[]> {
  const response = await fetch('/api/characters/tag-groups');
  if (!response.ok) {
    throw new Error('获取标签分组失败');
  }
  const data = await response.json();
  return data.tagGroups || [];
}

export async function createTagGroup(data: { name: string; color: string; sort_order?: number }): Promise<TagGroup> {
  const response = await fetch('/api/characters/tag-groups', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(data)
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '创建标签分组失败');
  }
  const result = await response.json();
  return result.tagGroup;
}

export async function updateTagGroup(id: number, data: Partial<TagGroup>): Promise<TagGroup> {
  const response = await fetch(`/api/characters/tag-groups/${id}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(data)
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '更新标签分组失败');
  }
  const result = await response.json();
  return result.tagGroup;
}

export async function deleteTagGroup(id: number): Promise<void> {
  const response = await fetch(`/api/characters/tag-groups/${id}`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '删除标签分组失败');
  }
}

// ============================================================
// 角色三视图 API
// ============================================================

export interface GenerateViewsParams {
  imageModel: string;
  textModel?: string;
  aspectRatio?: string;
  regenerateOnly?: ('front' | 'side' | 'back')[];
}

export interface GenerateViewsResponse {
  message: string;
  jobId: string;
  characterId: number;
  status: 'generating';
}

export interface GenerateConceptParams {
  imageModel: string;
  textModel?: string;
}

export interface GenerateConceptResponse {
  message: string;
  jobId: string;
  characterId: number;
  status: 'generating';
}

export interface GenerationStatusResponse {
  status: 'idle' | 'generating' | 'completed' | 'failed';
  progress?: string;
  error?: string;
  conceptStatus?: 'idle' | 'generating' | 'completed' | 'failed';
  conceptImageUrl?: string | null;
  useReferenceImages?: boolean;
}

/**
 * 生成角色三视图
 */
export async function generateCharacterViews(
  characterId: number,
  params: GenerateViewsParams
): Promise<GenerateViewsResponse> {
  const response = await fetch(`/api/characters/${characterId}/generate-views`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params)
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '启动三视图生成失败');
  }
  return response.json();
}
/**
 * 更新角色使用参考图开关
 */
export async function updateCharacterUseReferenceImages(
  characterId: number,
  useReferenceImages: boolean
): Promise<{ message: string; useReferenceImages: boolean }> {
  const response = await fetch(`/api/characters/${characterId}/use-reference-images`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ use_reference_images: useReferenceImages })
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '更新参考图设置失败');
  }
  return response.json();
}
// ============================================================
// 初始状态变种 API
// ============================================================

/**
 * 获取角色的所有状态记录（含初始状态与初始状态变种）
 */
export async function fetchCharacterStates(characterId: number): Promise<CharacterState[]> {
  const response = await fetch(`/api/characters/${characterId}/states`);
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '获取初始状态变种失败');
  }
  const data = await response.json();
  return (data.states || []).map(normalizeStateUrls);
}
/**
 * 创建初始状态变种
 */
export async function createCharacterState(
  characterId: number,
  data: Partial<CharacterState>
): Promise<CharacterState> {
  const response = await fetch(`/api/characters/${characterId}/states`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(data)
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '创建初始状态变种失败');
  }
  const result = await response.json();
  return normalizeStateUrls(result.state);
}

/**
 * 更新初始状态变种
 */
export async function updateCharacterState(
  characterId: number,
  stateId: number,
  data: Partial<CharacterState>
): Promise<CharacterState> {
  const response = await fetch(`/api/characters/${characterId}/states/${stateId}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(data)
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '更新初始状态变种失败');
  }
  const result = await response.json();
  return normalizeStateUrls(result.state);
}

/**
 * 清除初始状态角色设定图（让用户可重新生成）
 * 后端会同步清空 character_states 的 image_url/三视图 URL 以及 characters 表的 image_url/character_sheet_url
 */
export async function deleteCharacterStateBaseModelImage(
  characterId: number,
  stateId: number,
  projectId?: number | null
): Promise<CharacterState> {
  const response = await fetch(`/api/characters/${characterId}/states/${stateId}/base-model-image`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(projectId ? { project_id: projectId } : {}),
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '清除初始状态角色设定图失败');
  }
  const result = await response.json();
  return normalizeStateUrls(result.state);
}

/**
 * 删除初始状态变种
 */
export async function deleteCharacterState(
  characterId: number,
  stateId: number,
  projectId?: number | null
): Promise<void> {
  const response = await fetch(`/api/characters/${characterId}/states/${stateId}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(projectId ? { project_id: projectId } : {}),
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '删除初始状态变种失败');
  }
}

/**
 * 激活初始状态变种
 */
export async function activateCharacterState(
  characterId: number,
  stateId: number,
  projectId?: number | null
): Promise<CharacterState> {
  const response = await fetch(`/api/characters/${characterId}/states/${stateId}/activate`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(projectId ? { project_id: projectId } : {}),
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '激活初始状态变种失败');
  }
  const data = await response.json();
  return normalizeStateUrls(data.state);
}

/**
 * 复制初始状态变种
 */
export async function duplicateCharacterState(
  characterId: number,
  stateId: number,
  newName?: string,
  projectId?: number | null
): Promise<CharacterState> {
  const response = await fetch(`/api/characters/${characterId}/states/${stateId}/duplicate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ newName, ...(projectId ? { project_id: projectId } : {}) })
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '复制初始状态变种失败');
  }
  const data = await response.json();
  return normalizeStateUrls(data.state);
}

/**
 * 为初始状态变种生成三视图
 * 后端会自动从角色和初始状态变种数据中组装外貌属性（appearance/outfit/hairstyle/accessories/age_stage）
 */
export async function generateCharacterStateViews(
  characterId: number,
  stateId: number,
  params: { imageModel: string; textModel?: string; regenerateOnly?: ('front' | 'side' | 'back')[];
    generateMode?: 'design_sheet' | 'three_views'; project_id?: number | null }
): Promise<{ message: string; jobId: string; characterId: number; stateId: number; status: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(`/api/characters/${characterId}/states/${stateId}/generate-views`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(params),
      signal: controller.signal,
    });
    if (!response.ok) {
      const result = await response.json();
      const requestTimeout = response.status === 408 || response.status === 504;
      const err: any = new Error(requestTimeout ? '启动初始状态变种图生成超时，请检查网络后重试' : result.message || '启动生成失败');
      if (requestTimeout) err.code = 'GENERATION_TIMEOUT';
      else if (result.code) err.code = result.code;
      throw err;
    }
    return await response.json();
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      const err: any = new Error('启动初始状态变种图生成超时（30 秒），请检查网络后重试');
      err.code = 'GENERATION_TIMEOUT';
      throw err;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
// ============================================================
// 参考图 API
// ============================================================

/**
 * 获取资产的参考图
 * @param enabledOnly 是否只获取启用的参考图
 */
export async function fetchReferenceImages(
  assetType: AssetReferenceType,
  assetId: number,
  enabledOnly: boolean = false
): Promise<AssetReferenceImage[]> {
  const params = new URLSearchParams({
    asset_type: assetType,
    asset_id: assetId.toString()
  });
  if (enabledOnly) {
    params.append('enabled_only', 'true');
  }
  
  const response = await fetch(
    `/api/reference-images?${params.toString()}`
  );
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '获取参考图失败');
  }
  const data = await response.json();
  return data.images || [];
}
/**
 * 更新参考图
 */
export async function updateReferenceImage(
  imageId: number,
  data: { image_url?: string; description?: string; sort_order?: number; view_type?: ReferenceViewType; is_enabled?: boolean }
): Promise<AssetReferenceImage> {
  const response = await fetch(`/api/reference-images/${imageId}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(data)
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '更新参考图失败');
  }
  const result = await response.json();
  return result.image;
}

/**
 * 删除参考图
 */
export async function deleteReferenceImage(imageId: number): Promise<void> {
  const response = await fetch(`/api/reference-images/${imageId}`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '删除参考图失败');
  }
}
// ============================================================
// 道具生成 API
// ============================================================

/**
 * 生成道具图片
 */
export async function generatePropImage(
  propId: number,
  params: {
    imageModel: string;
    textModel?: string;
    styleConfig?: PropStyleConfig;
  }
): Promise<{ jobId: string; propId: number; status: string }> {
  const response = await fetch(`/api/props/${propId}/generate-image`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params)
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '启动道具图片生成失败');
  }
  return response.json();
}
/**
 * 更新道具样式配置
 */
export async function updatePropStyleConfig(
  propId: number,
  styleConfig: PropStyleConfig
): Promise<{ styleConfig: PropStyleConfig }> {
  const response = await fetch(`/api/props/${propId}/style-config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ styleConfig })
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '更新道具样式配置失败');
  }
  return response.json();
}
// ============================================================
// 场景草图 API
// ============================================================

/**
 * 上传场景草图
 * @param sceneId 场景ID
 * @param file 草图文件
 * @returns 草图URL
 */
export async function uploadSceneSketch(
  sceneId: number,
  file: File
): Promise<{ sketch_url: string }> {
  const formData = new FormData();
  formData.append('sketch', file);

  const response = await fetch(`/api/scenes/${sceneId}/sketch`, {
    method: 'POST',
    body: formData
  });

  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '上传场景草图失败');
  }
  return response.json();
}

/**
 * 删除场景草图
 * @param sceneId 场景ID
 */
export async function deleteSceneSketch(sceneId: number): Promise<void> {
  const response = await fetch(`/api/scenes/${sceneId}/sketch`, {
    method: 'DELETE',
  });

  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '删除场景草图失败');
  }
}
/**
 * 上传场景参考图
 * @param sceneId 场景ID
 * @param file 参考图文件
 * @returns 参考图URL
 */
export async function uploadSceneReferenceImage(
  sceneId: number,
  file: File
): Promise<{ reference_image_url: string }> {
  const formData = new FormData();
  formData.append('reference_image', file);

  const response = await fetch(`/api/scenes/${sceneId}/reference-image`, {
    method: 'POST',
    body: formData
  });

  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '上传场景参考图失败');
  }
  return response.json();
}

/**
 * 删除场景参考图
 * @param sceneId 场景ID
 */
export async function deleteSceneReferenceImage(sceneId: number): Promise<void> {
  const response = await fetch(`/api/scenes/${sceneId}/reference-image`, {
    method: 'DELETE',
  });

  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.message || '删除场景参考图失败');
  }
}

// ============================================================
// 文件上传 API
// ============================================================

/**
 * 上传文件到 MinIO（直接上传本地文件）
 * @param file 本地文件对象
 * @param assetType 资产类型
 * @param assetId 资产ID
 * @param viewType 视角类型
 * @param description 图片描述
 * @param onProgress 上传进度回调 (0-100)
 * @returns 上传结果
 */
export async function uploadFileToMinIO(
  file: File,
  assetType: AssetReferenceType,
  assetId: number,
  viewType: ReferenceViewType = 'other',
  description?: string,
  onProgress?: (progress: number) => void
): Promise<{ image: AssetReferenceImage; url: string }> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('asset_type', assetType);
  formData.append('asset_id', assetId.toString());
  formData.append('view_type', viewType);
  if (description) {
    formData.append('description', description);
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    // 上传进度监听
    if (onProgress) {
      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable) {
          const progress = Math.round((event.loaded / event.total) * 100);
          onProgress(progress);
        }
      });
    }

    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const result = JSON.parse(xhr.responseText);
          resolve(result);
        } catch (error) {
          reject(new Error('解析响应失败'));
        }
      } else {
        try {
          const result = JSON.parse(xhr.responseText);
          reject(new Error(result.message || '上传失败'));
        } catch {
          reject(new Error(`上传失败 (${xhr.status})`));
        }
      }
    });

    xhr.addEventListener('error', () => {
      reject(new Error('网络错误，上传失败'));
    });

    xhr.addEventListener('abort', () => {
      reject(new Error('上传已取消'));
    });

    xhr.open('POST', '/api/upload');
    xhr.send(formData);
  });
}
// ============================================================
// 角色装配 + 合成预览 (T5)
// ============================================================

export interface CharacterLoadout {
  costumeStateId: number | null;
  expressionStateId: number | null;
  costume?: CharacterState | null;
  expression?: CharacterState | null;
}

export interface CharacterCompositeResponse {
  characterId: number;
  characterName: string;
  projectId: number;
  loadout: {
    costumeStateId: number | null;
    expressionStateId: number | null;
    costume: CharacterState | null;
    expression: CharacterState | null;
  };
  baseState: CharacterState;
  previewUrl: string | null;
  compositePrompt: string;
  visualStylePrompt: string | null;
  sources: {
    costumeRawHit: boolean;
  };
}
// ============================================================
// 角色-项目 一对多绑定 (T6)
// ============================================================

export interface ProjectBinding {
  project_id: number;
  binding_type: 'owner' | 'reference';
  created_at: string;
  project_title?: string;
  project_type?: string;
}
// ============================================================
// （已移除）按项目画风渲染的初始状态变种 / 场景缓存接口
// 该模块已在 2026-04 下线，渲染通过三视图管线统一处理
// ============================================================

// ============ AI 智能生成角色 ============

export interface AiCharacterDraft {
  name: string;
  gender: 'male' | 'female' | 'unknown';
  base_appearance: string;
  outfit_appearance: string;
  personality: string;
  description: string;
}

export interface AiDraftResponse {
  draft: AiCharacterDraft;
  projectStyle: {
    projectId: number;
    projectName: string;
    visualStyle: string;
    visualStylePrompt: string;
    hasStyle: boolean;
  };
  estimatedResources: {
    character: number;
    costume: number;
    baseState: number;
    costumeState: number;
  };
  estimatedCredits: {
    whiteModel: number;
    styledState: number;
    totalImages: number;
    note: string;
  };
}

export interface AiCommitResponse {
  message: string;
  characterId: number;
  costumeId: number | null;
  baseStateId: number;
  jobId: string;
  followUp: {
    pendingCostumeState: boolean;
    api: string | null;
    note: string | null;
  };
}

/** AI 出角色草稿（不入库） */
export async function aiGenerateCharacterDraft(params: {
  projectId: number;
  userDescription: string;
  textModel?: string;
}): Promise<AiDraftResponse> {
  const response = await fetch('/api/characters/ai-generate-draft', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.message || 'AI 生成草稿失败');
  return data;
}

/** 确认草稿 → 落库 + 启动初始状态 workflow */
export async function aiCommitCharacterDraft(params: {
  projectId: number;
  draft: AiCharacterDraft;
  imageModel: string;
  textModel?: string;
}): Promise<AiCommitResponse> {
  const response = await fetch('/api/characters/ai-generate-commit', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.message || 'AI 提交角色失败');
  return data;
}

/** 初始状态完成后，启动默认服装初始状态变种画风版 workflow */
export async function generateDefaultCostumeState(
  characterId: number,
  params: { imageModel?: string; textModel?: string } = {}
): Promise<{ message: string; characterId: number; stateId: number; jobId: string; status: string }> {
  const response = await fetch(`/api/characters/${characterId}/generate-default-costume-state`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.message || '启动默认服装初始状态变种画风版失败');
  return data;
}

/** AI 出场景草稿（轻量模式，不入库，前端自行调 createScene 落库） */
export interface AiSceneDraft {
  name: string;
  description: string;
  environment: string;
  lighting: string;
  mood: string;
}

export async function aiGenerateSceneDraft(params: {
  projectId: number;
  userDescription: string;
  textModel?: string;
}): Promise<{ draft: AiSceneDraft; projectStyle: { projectId: number; projectName: string; visualStylePrompt: string; hasStyle: boolean } }> {
  const response = await fetch('/api/scenes/ai-generate-draft', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.message || 'AI 生成场景草稿失败');
  return data;
}
