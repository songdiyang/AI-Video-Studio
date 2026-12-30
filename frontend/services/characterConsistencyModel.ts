// 角色一致性校验（纯函数模型，可单测）
//
// 出视频前用多模态模型对比「首帧画面」与「角色定妆参考图」：发型发色 / 脸型五官 / 体型年龄 /
// 服装款式主色 / 关键配饰必须一致；姿势、表情、镜头、光线允许变化。输出严格 JSON 判定。
// 纯函数负责：提示词拼装、模型输出解析（容错代码围栏/额外文字）、相似判定、问题摘要、修正提示词。

export interface ConsistencyCharacterVerdict {
  name: string;
  present: boolean;
  similar: boolean;
  score: number;
  issues: string[];
}

export interface ConsistencyVerdict {
  similar: boolean;
  score: number;
  characters: ConsistencyCharacterVerdict[];
  summary: string;
}

export interface ConsistencyAdjudication {
  checked: boolean;
  similar: boolean | null;
  score: number | null;
  summary: string;
  characters: ConsistencyCharacterVerdict[];
  issues: string[];
  reason?: string;
}

export function buildConsistencyPrompt(refs: Array<{ name: string; imageIndex: number }>, frameIndex = 1): string {
  const mapping = refs.map((r) => `- 角色「${r.name}」的定妆参考图 = 图片${r.imageIndex}`).join('\n');
  return (
    '你是动画制作中的「角色一致性审核员」。\n' +
    `图片${frameIndex} 是【待审核画面】（分镜首帧）；其余图片是角色定妆参考图：\n${mapping}\n\n` +
    '请逐一判断待审核画面中出场的角色，是否与对应定妆参考图是同一个人物形象：\n' +
    '1. 必须一致：发型与发色、脸型与五官特征、年龄与体型、服装款式与主色、关键配饰；\n' +
    '2. 允许变化：姿势、表情、动作、镜头角度/景别、光照氛围与轻微画风差异；\n' +
    '3. 若待审核画面中没有该角色、被遮挡无法辨认，或发型/发色/服装/年龄/五官明显不符，判为不相似；\n' +
    '4. 宁严勿松：服装换了颜色或款式、人物换成别人、年龄明显不符都必须判为不相似。\n\n' +
    '只输出一个 JSON 对象，不要任何解释或代码围栏，格式：\n' +
    '{"similar": true或false, "score": 0到100的整数, "characters":[{"name":"角色名","present":true或false,"similar":true或false,"score":0到100的整数,"issues":["具体不一致点"]}], "summary":"一句话结论"}'
  );
}

function clampScore(v: unknown, fallback = 0): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** 从模型输出中提取第一个 JSON 对象（容忍代码围栏与前后说明文字） */
export function extractFirstJsonObject(text: string): any | null {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1] : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** 解析模型判定结果；解析失败返回 null（调用方按「未校验」放行，不阻塞主流程） */
export function parseConsistencyVerdict(text: string, expectedNames: string[] = []): ConsistencyVerdict | null {
  const data = extractFirstJsonObject(text);
  if (!data || typeof data !== 'object') return null;
  const names = (expectedNames || []).map((n) => String(n || '').trim()).filter(Boolean);
  const rawChars = Array.isArray(data.characters) ? data.characters : [];
  const characters: ConsistencyCharacterVerdict[] = rawChars
    .filter((c: any) => c && typeof c === 'object')
    .map((c: any) => {
      const present = c.present !== false;
      const similar = c.similar !== false && present;
      const issues = Array.isArray(c.issues)
        ? c.issues.map((x: any) => String(x || '').trim()).filter(Boolean)
        : (typeof c.issues === 'string' && c.issues.trim() ? [c.issues.trim()] : []);
      return {
        name: String(c.name || '').trim() || '角色',
        present,
        similar,
        score: clampScore(c.score, similar ? 100 : 0),
        issues: similar ? [] : (issues.length ? issues : [present ? '与定妆参考图不一致' : '未出现在画面中']),
      };
    });

  // 结果里缺少某个预期角色时补一条（按未通过处理，避免模型漏判导致蒙混过关）
  for (const name of names) {
    if (!characters.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      characters.push({
        name,
        present: false,
        similar: false,
        score: 0,
        issues: ['模型未返回该角色的判定'],
      });
    }
  }

  const topSimilar = typeof data.similar === 'boolean' ? data.similar : undefined;
  let similar: boolean;
  if (characters.length > 0) {
    similar = characters.every((c) => c.present && c.similar);
    if (topSimilar === false) similar = false;
  } else {
    similar = topSimilar === true;
  }
  const score = clampScore(data.score, similar ? 100 : 0);
  const summary = String(data.summary || '').trim() || (similar ? '角色与参考图一致' : '角色与参考图不一致');
  return {
    similar,
    score,
    characters,
    summary,
  };
}

/** 判定是否需要重出首帧：只有明确判为不相似才触发（未校验/解析失败不触发） */
export function verdictNeedsRegen(adjudication: ConsistencyAdjudication | null | undefined): boolean {
  return !!(adjudication && adjudication.checked && adjudication.similar === false);
}

/** 汇总不一致点（给修正提示词与错误回执用） */
export function collectMismatchIssues(v: Pick<ConsistencyVerdict, 'characters' | 'summary'> & { similar?: boolean | null }): string[] {
  const out: string[] = [];
  for (const c of v?.characters || []) {
    if (c.present !== false && c.similar !== false) continue;
    const prefix = c.present === false ? `角色「${c.name}」未出现在画面中` : `角色「${c.name}」与参考图不一致`;
    const detail = (c.issues || []).filter(Boolean);
    out.push(detail.length ? `${prefix}：${detail.join('、')}` : prefix);
  }
  if (!out.length && v?.similar === false) out.push(String(v.summary || '角色与参考图不一致'));
  return out;
}

/** 修正提示段：明确列出不一致点与必须锁定的外貌/服装特征，用于重出首帧 */
export function buildCorrectionClause(opts: {
  issues: string[];
  descriptions: Array<{ name: string; appearance?: string }>;
}): string {
  const issues = (opts.issues || []).map((s) => String(s || '').trim()).filter(Boolean);
  const descs = (opts.descriptions || [])
    .filter((d) => d && d.name)
    .map((d) => {
      const look = String(d.appearance || '').replace(/\s+/g, ' ').trim();
      return look ? `角色「${d.name}」形象设定：${look}。` : '';
    })
    .filter(Boolean);
  return (
    '【角色一致性修正（必须严格执行）】上一版画面人物与定妆参考图不一致' +
    (issues.length ? `（${issues.join('；')}）` : '') +
    '。重新绘制时必须严格保持参考图中的同一人物：发型与发色、脸型与五官、年龄与体型、服装的款式与主色、关键配饰完全一致，' +
    '不得更换服装颜色或款式、不得改变发色发型、不得替换成其他人物；只允许姿势、表情、镜头角度与光线的合理变化。' +
    (descs.length ? descs.join('') : '') +
    '参考图中的角色形象是唯一造型依据。'
  );
}
