// 台词校验与角色指代（sceneDialogues）
//
// 纯函数模块，不依赖 Tauri 与文档读写，供以下消费方共用同一套「一行一个说话人」口径：
//  - localStoryboards：拆分剧本时校验并结构化台词，把「角色外貌 + 台词」写进 video_prompt；
//  - localWorkflow：视频生成前为缺失该段的提示词现场补齐；
//  - DialogEditor / AIAssistantPanel：UI 校验提示与注入给智能体的台词清单。
// 之所以集中一处：台词归属一旦在各处各写一份正则，就会出现「编辑器看到的」与
// 「视频模型听到的」不是同一套说话人，画面里开口的人就错了。

// 视频模型不认识「老李 / 顾北」这类剧本名字。官方提示词指南的要求是：
// 先用 2-3 个稳定静态特征把画面中的主体「定义为」某个标签，之后每次涉及该主体都沿用同一标签指代，
// 台词用 {} 包裹（音效 <>、音乐（）、字幕【】），且台词语言需统一。
// 因此拆分阶段必须把「哪句话是谁说的」结构化，并把说话人的外貌特征一并写进视频提示词；
// 否则多角色对话会被模型随机分配开口的人，台词与画面对不上。

/** 结构化台词行（与前端 useSceneManager 的 DialogueLine 字段对齐） */
export interface DialogueLineOut {
  character: string;
  line: string;
  order: number;
}

/** 单个镜头的台词校验统计 */
export interface DialogueCheck {
  lines: number;
  missing: number;
  unknown: string[];
  resplit: number;
}

/** 注入视频提示词的段落标记：重复拆分时据此替换旧段，不堆叠 */
export const DIALOGUE_CLAUSE_MARK = '【角色指代与台词】';

/**
 * 剧本里常见的说话人前缀：「老李：别拧了」/「老李:别拧了」/「老李（低声）：关门」。
 * 两个硬约束都是为了不把正文里的冒号误当成说话人：
 * ① 必须出现在句首或句读之后；② 名字不超 6 字（中文台词标签的真实长度），
 * 否则「菜单上写着价格：30 元」这种长串会退化成贪婪匹配、把一个假说话人拆出来。
 * 捕获组 2 = 名字，括号修饰（低声）/（OS）不属于名字，留在组外。
 */
const SPEAKER_PREFIX_RE = /(^|[\s。！？；，、”""])\s*([\u4e00-\u9fa5A-Za-z0-9·_]{1,6})(?:[（(][^）)\n]{0,12}[)）])?\s*[:：]/g;

/** 行首残留的说话人前缀（用于兜底清理，与 SPEAKER_PREFIX_RE 同口径） */
const SPEAKER_LEADING_RE = /^[\u4e00-\u9fa5A-Za-z0-9·_]{1,6}(?:[（(][^）)\n]{0,12}[)）])?\s*[:：]\s*/;

/**
 * 行内出现的「名字：」前缀（与拆分同一口径：句首或句读之后、名字不超过 6 字）。
 * 编辑器的校验提示必须复用它——另写一条宽松正则会把「他转身告诉我：别动」这类正文冒号误报成说话人。
 */
export function findSpeakerPrefixes(text: string): string[] {
  const out: string[] = [];
  const re = new RegExp(SPEAKER_PREFIX_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(text || '')))) out.push(m[2] || '');
  return out;
}

/** 去掉名字上的括号修饰：「老李（低声）」→「老李」 */
function stripSpeakerParenthetical(name: unknown): string {
  return String(name ?? '').replace(/[（(][^）)]*[)）]/g, '').trim();
}

/**
 * 把一段可能混入多个说话人的文本切成 {speaker, text}。
 * 关键在于成对对齐：一个标记之后的正文属于该标记的人，而不是下一个人。
 * 早先版本把「名字」和「正文」当成两个独立片段产出，导致整行台词都丢了说话人。
 */
function splitBySpeaker(text: string): { speaker: string; text: string }[] {
  const out: { speaker: string; text: string }[] = [];
  const re = new RegExp(SPEAKER_PREFIX_RE.source, 'g');
  let current: { speaker: string; text: string } | null = null;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    // m[1] 是句读本身（可能为空），归给上一位说话人，不然「走吧。」会被削成「走吧」
    const body = text.slice(consumed, m.index + m[1].length).trim();
    consumed = m.index + m[0].length;
    if (current) {
      current.text = body;
      out.push(current);
    } else if (body) {
      out.push({ speaker: '', text: body });
    }
    current = { speaker: m[2] || '', text: '' };
  }
  const tail = text.slice(consumed).trim();
  if (current) current.text = tail;
  else if (tail) out.push({ speaker: '', text: tail });
  if (current) out.push(current);
  return out;
}

/** 说话人 → 本镜头出场角色：先精确（忽略大小写与括号），再退化为包含匹配 */
export function matchSpeaker(speaker: string, cast: string[]): string {
  const s = stripSpeakerParenthetical(speaker);
  if (!s) return '';
  const lower = s.toLowerCase();
  const norm = cast.map((c) => stripSpeakerParenthetical(c));
  const exact = norm.findIndex((n) => n.toLowerCase() === lower);
  if (exact >= 0) return cast[exact];
  const fuzzy = norm.findIndex((n) => !!n && (n.toLowerCase().includes(lower) || lower.includes(n.toLowerCase())));
  if (fuzzy >= 0) return cast[fuzzy];
  // 匹配不到时保留原名，由调用方上报「说话人不在出场角色」
  return s;
}

/**
 * 台词校验：把模型给的 dialogues / dialogue 统一成「一行一个说话人」。
 * 兼容三类退化：① 只给整段 dialogue；② 一行里塞多个「名字：」；③ speaker 与出场角色写法不一致。
 */
export function normalizeSceneDialogues(raw: any, cast: string[]): { lines: DialogueLineOut[]; check: DialogueCheck } {
  const incoming = Array.isArray(raw?.dialogues) ? raw.dialogues : [];
  const fragments: { speaker: string; text: string }[] = [];
  let resplit = 0;
  const absorb = (speaker: string, text: string) => {
    const parts = splitBySpeaker(text);
    if (parts.length > 1) resplit += parts.length - 1;
    // 行内标了说话人时以行内为准：一行只属于一个人，
    // 拿行首的 speaker 去覆盖所有拆出的片段会把后半句安到错的人头上。
    for (const p of parts) fragments.push({ speaker: p.speaker || speaker, text: p.text });
  };
  if (incoming.length) {
    for (const item of incoming) {
      if (typeof item === 'string') {
        absorb('', item);
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      absorb(
        stripSpeakerParenthetical(item.speaker ?? item.character ?? item.role ?? ''),
        String(item.line ?? item.text ?? item.content ?? ''),
      );
    }
  } else {
    absorb('', String(raw?.dialogue ?? ''));
  }

  const lines: DialogueLineOut[] = [];
  const unknown = new Set<string>();
  let missing = 0;
  for (const f of fragments) {
    // 去掉残留的说话人前缀，保证 line 只有台词本体（名字归 character）
    const line = String(f.text || '').replace(SPEAKER_LEADING_RE, '').trim();
    if (!line) continue;
    let character = matchSpeaker(f.speaker, cast);
    // 单角色镜头可安全归属；多角色镜头缺说话人就不能猜，否则台词会安到错的人脸上
    if (!character && cast.length === 1) character = cast[0];
    if (!character) missing++;
    else if (cast.length && !cast.includes(character)) unknown.add(character);
    lines.push({ character, line, order: lines.length });
  }
  return { lines, check: { lines: lines.length, missing, unknown: [...unknown], resplit } };
}

/**
 * 主体特征在提示词中的最大长度。定义句与台词指代必须共用同一截断，
 * 否则同一角色在两处出现的特征不一致，模型会当成两个人。
 */
const SUBJECT_FEATURE_MAX = 60;

/** 角色在提示词里的主体特征（取自角色库外貌），供定义主体与台词指代共用 */
function subjectFeature(name: string, appearance: Map<string, string>): string {
  return String(appearance.get(name.toLowerCase()) || '').replace(/\s+/g, ' ').trim().slice(0, SUBJECT_FEATURE_MAX);
}

/** 出场角色的「定义主体」句：用外貌特征把画面中的人绑定到角色名 */
export function buildSubjectDefinition(cast: string[], appearance: Map<string, string>): string {
  const defs: string[] = [];
  for (const name of cast) {
    const feat = subjectFeature(name, appearance);
    if (feat) defs.push(`将画面中${feat}的角色定义为${name}`);
  }
  return defs.length ? `${defs.join('，')}。` : '';
}

/**
 * 台词句：主语一律用外貌指代而不是角色名——视频模型不认识剧本里的名字，
 * 只认画面中可见的稳定特征；名字仅由「定义主体」句负责绑定。
 * 台词按 Seedance 规范用 {} 包裹；外貌缺失时才回退名字。
 */
export function buildDialogueClause(lines: DialogueLineOut[], voiceover: string, appearance?: Map<string, string>): string {
  const subject = (name: string) => {
    const feat = appearance ? subjectFeature(name, appearance) : '';
    return feat ? `画面中${feat}的角色` : name;
  };
  const spoken = lines.map((l) => (l.character ? `${subject(l.character)}说道{${l.line}}` : `{${l.line}}`)).join('，');
  return [spoken, voiceover ? `画外音{${voiceover}}` : ''].filter(Boolean).join('，');
}

/**
 * 对单条拆分结果做台词校验，并把「角色外貌 + 台词」写进视频提示词。
 * 幂等：重复拆分时按 DIALOGUE_CLAUSE_MARK 替换旧段，不堆叠。
 */
export function enforceSceneDialogues(raw: any, appearance: Map<string, string>): DialogueCheck {
  const cast = (Array.isArray(raw?.characters) ? raw.characters : raw?.characters != null ? [raw.characters] : [])
    .map((c: any) => String(typeof c === 'string' ? c : (c?.name ?? '')).trim())
    .filter(Boolean);
  const { lines, check } = normalizeSceneDialogues(raw, cast);
  const voiceover = String(raw?.voiceover ?? '').trim();
  if (lines.length) {
    raw.dialogues = lines;
    // 保留扁平文本供旧字段消费方（列表摘要/导出），但不再拿它反推说话人
    raw.dialogue = lines.map((l) => (l.character ? `${l.character}：${l.line}` : l.line)).join(' ');
  }
  // 定义主体只为「消解谁在说话」服务：没有台词的镜头（静帧或纯旁白）不必塞这段，
  // 否则会往用户可见的 video_prompt 里注入一堆用不上的主体定义。
  const clause = [
    lines.length ? buildSubjectDefinition(cast, appearance) : '',
    lines.length || voiceover ? buildDialogueClause(lines, voiceover, appearance) : '',
  ]
    .filter(Boolean)
    .join('');
  const base = String(raw.video_prompt ?? raw.description ?? '').trim();
  const stripped = base.split(DIALOGUE_CLAUSE_MARK)[0].trim();
  if (clause) {
    raw.video_prompt = `${stripped}${stripped && !stripped.endsWith('。') ? '。' : ''}${DIALOGUE_CLAUSE_MARK}${clause}`;
  } else if (stripped !== base) {
    raw.video_prompt = stripped;
  }
  return check;
}

/**
 * 分镜镜头时长估算（纯函数）。
 *
 * 按「台词/旁白字数 + 表演留白 + 动作/运镜加时」估算一个镜头的最佳时长：
 *  - 中文口播约 4-5 字/秒，取 4.5 保守值；多句之间加短停顿；
 *  - 台词前后留出开口/收尾缓冲，避免话没说完就切镜；
 *  - 有动作或运镜再加时；无台词镜头按画面信息量给 3-5 秒。
 *
 * 拆分落库时用默认范围（2-10s）计算；出视频时再按所选视频模型的能力范围复算并钳制，
 * 保证台词/动作完整的镜头不会被固定 3-4 秒截断。
 */

export interface ShotTimingContent {
  dialogues?: Array<{ line?: string } | string> | null;
  dialogue?: string | null;
  voiceover?: string | null;
  description?: string | null;
  hasAction?: boolean | null;
  cameraMovement?: string | null;
}

export interface ShotTimingBounds {
  min?: number;
  max?: number;
}

/** 中文口播语速（字/秒），取偏保守值，宁长勿短 */
const CHARS_PER_SEC = 4.5;
/** 多句台词之间的停顿 */
const LINE_PAUSE_SEC = 0.3;
/** 开口前与收尾的表演缓冲 */
const SPEECH_PAD_SEC = 1.2;
/** 动作/运镜加时 */
const ACTION_PAD_SEC = 1.2;
const DEFAULT_MIN = 2;
const DEFAULT_MAX = 10;

/** 去掉台词前的说话人前缀与语气括号，只按真实口播字数计时 */
function stripSpeakerPrefix(line: string): string {
  return line
    .replace(/^\s*[^\s：:（）()]{1,12}[：:]\s*/, '')
    .replace(/^[（(][^）)]*[）)]\s*/, '');
}

function collectSpeechLines(content: ShotTimingContent): string[] {
  const lines: string[] = [];
  for (const d of (content.dialogues || [])) {
    const text = typeof d === 'string' ? d : String(d?.line || '');
    const cleaned = stripSpeakerPrefix(text).trim();
    if (cleaned) lines.push(cleaned);
  }
  const legacy = stripSpeakerPrefix(String(content.dialogue || '')).trim();
  if (legacy) lines.push(legacy);
  const voiceover = String(content.voiceover || '').trim();
  if (voiceover) lines.push(voiceover);
  return lines;
}

/**
 * 估算镜头时长（秒，整数），结果钳制在 [min, max]。
 * 默认 2-10 秒；出视频时传入模型能力范围即可得到该模型可用的时长。
 */
export function estimateShotDuration(content: ShotTimingContent, bounds: ShotTimingBounds = {}): number {
  const min = Math.max(1, Math.round(bounds.min ?? DEFAULT_MIN));
  const max = Math.max(min, Math.round(bounds.max ?? DEFAULT_MAX));

  const lines = collectSpeechLines(content);
  const speechChars = lines.reduce((n, l) => n + l.replace(/\s+/g, '').length, 0);
  const descChars = String(content.description || '').replace(/\s+/g, '').length;
  const hasAction = !!content.hasAction || String(content.cameraMovement || '').trim().length > 0;

  let seconds: number;
  if (speechChars > 0) {
    const speech = speechChars / CHARS_PER_SEC + Math.max(0, lines.length - 1) * LINE_PAUSE_SEC;
    seconds = speech + SPEECH_PAD_SEC + (hasAction ? ACTION_PAD_SEC : 0);
  } else {
    // 无台词：基础 3 秒 + 画面信息量加成（最多 +2 秒），动作/运镜再加时
    seconds = 3 + Math.min(2, descChars / 50) + (hasAction ? ACTION_PAD_SEC : 0);
  }
  return Math.min(max, Math.max(min, Math.round(seconds)));
}
