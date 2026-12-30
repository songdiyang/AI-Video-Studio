/**
 * 剧本局部编辑：供智能体 update_script 的 edits 模式使用。
 *
 * 支持两种定位方式（按数组顺序依次应用，后续编辑基于前一步的结果）：
 *  1) 原文定位：{ find, replace, occurrence? }——精确匹配正文片段（可跨行，即一句话/一行/一整段）；
 *     find 在正文中必须唯一，重复时需补充上下文或传 occurrence（1-based）指定第几处。
 *  2) 行号定位：{ startLine, endLine?, text }——替换 1-based 闭区间的行；endLine 缺省等于 startLine；
 *     text 为空字符串表示删除该行区间。
 *
 * 任一编辑失败则整体放弃（原子语义），返回可读错误供模型修正后重试。
 */

export type ScriptEdit =
  | { find: string; replace: string; occurrence?: number }
  | { startLine: number; endLine?: number; text: string };

export interface ScriptEditSuccess {
  ok: true;
  content: string;
  /** 便于回执展示的改动摘要 */
  changes: string[];
  changed: boolean;
}

export interface ScriptEditFailure {
  ok: false;
  error: string;
}

export type ScriptEditResult = ScriptEditSuccess | ScriptEditFailure;

const snippet = (text: string, max = 24): string => {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
};

function applyFindReplace(
  base: string,
  find: string,
  replace: string,
  occurrenceRaw: unknown,
): { content: string; change: string } | { error: string } {
  if (typeof find !== 'string' || !find) return { error: 'find 不能为空（必须提供正文中的原文片段）' };
  if (typeof replace !== 'string') return { error: 'replace 必须是字符串（替换后的新内容）' };
  const hits: number[] = [];
  let from = 0;
  while (from <= base.length - find.length) {
    const i = base.indexOf(find, from);
    if (i === -1) break;
    hits.push(i);
    from = i + find.length;
  }
  if (hits.length === 0) {
    return { error: `未在正文中找到待替换片段「${snippet(find)}」。请先用 read_script 查看最新正文，原文须与正文完全一致（不含行号前缀）` };
  }
  let pick = 1;
  if (occurrenceRaw != null && occurrenceRaw !== '') {
    const occurrence = Number(occurrenceRaw);
    if (!Number.isInteger(occurrence) || occurrence < 1 || occurrence > hits.length) {
      return { error: `occurrence=${String(occurrenceRaw)} 无效：该片段在正文中共出现 ${hits.length} 处，occurrence 需为 1-${hits.length} 的整数` };
    }
    pick = occurrence;
  } else if (hits.length > 1) {
    return { error: `片段「${snippet(find)}」在正文中出现 ${hits.length} 次，无法确定修改哪一处：请补充前后文使 find 唯一，或传 occurrence 指定第几处（从 1 开始）` };
  }
  const at = hits[pick - 1];
  const content = base.slice(0, at) + replace + base.slice(at + find.length);
  const line = base.slice(0, at).split('\n').length;
  const deleted = replace === '' ? '（删除）' : '';
  return { content, change: `第 ${line} 行附近「${snippet(find)}」→「${snippet(replace)}」${deleted}` };
}

function applyLineReplace(
  base: string,
  startRaw: unknown,
  endRaw: unknown,
  text: string,
): { content: string; change: string } | { error: string } {
  const lines = base.split(/\r?\n/);
  const start = Number(startRaw);
  if (!Number.isInteger(start) || start < 1 || start > lines.length) {
    return { error: `startLine=${String(startRaw)} 无效：当前正文共 ${lines.length} 行，行号范围为 1-${lines.length}` };
  }
  const end = endRaw == null || endRaw === '' ? start : Number(endRaw);
  if (!Number.isInteger(end) || end < start || end > lines.length) {
    return { error: `行号区间无效（startLine=${start}, endLine=${String(endRaw)}）：需满足 1 <= startLine <= endLine <= ${lines.length}` };
  }
  if (typeof text !== 'string') return { error: '行号定位编辑缺少 text 字符串（新内容；传空字符串表示删除该行区间）' };
  const replacement = text === '' ? [] : text.replace(/\r\n/g, '\n').split('\n');
  const next = [...lines.slice(0, start - 1), ...replacement, ...lines.slice(end)];
  const range = end === start ? `第 ${start} 行` : `第 ${start}-${end} 行`;
  const change = text === '' ? `${range}删除` : `${range}替换为「${snippet(text)}」`;
  return { content: next.join('\n'), change };
}

export function applyScriptEdits(base: string, rawEdits: unknown): ScriptEditResult {
  const edits = typeof rawEdits === 'string'
    ? (() => { try { return JSON.parse(rawEdits); } catch { return null; } })()
    : rawEdits;
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: 'edits 必须是非空数组' };
  }
  let working = base;
  const changes: string[] = [];

  for (let i = 0; i < edits.length; i++) {
    const item = edits[i];
    const label = `第 ${i + 1} 处修改`;
    if (!item || typeof item !== 'object') {
      return { ok: false, error: `${label}格式错误：每个元素需为 {find, replace} 或 {startLine, endLine?, text}` };
    }
    const e = item as Record<string, unknown>;
    const hasFind = e.find != null || e.oldText != null;
    const hasLine = e.startLine != null || e.line != null;
    if (hasFind && hasLine) {
      return { ok: false, error: `${label}同时给了 find 与 startLine：两种定位方式二选一` };
    }
    if (hasLine) {
      const res = applyLineReplace(working, e.startLine ?? e.line, e.endLine, e.text as string);
      if ('error' in res) return { ok: false, error: `${label}失败：${res.error}` };
      working = res.content;
      changes.push(res.change);
    } else if (hasFind) {
      const find = (e.find ?? e.oldText) as string;
      const replace = (e.replace ?? e.newText) as string;
      const res = applyFindReplace(working, find, replace, e.occurrence);
      if ('error' in res) return { ok: false, error: `${label}失败：${res.error}` };
      working = res.content;
      changes.push(res.change);
    } else {
      return { ok: false, error: `${label}缺少定位信息：需提供 find+replace（按原文片段）或 startLine+text（按行号）` };
    }
  }

  if (!working.trim()) {
    return { ok: false, error: '修改后正文为空，已放弃写入；如需清空剧本请使用 delete_script，或保留至少一段正文' };
  }
  return { ok: true, content: working, changes, changed: working !== base };
}

/** 为 read_script 输出带行号的正文：`行号│正文`（行号不属于正文） */
export function formatScriptWithLineNumbers(content: string): { text: string; lineCount: number } {
  const lines = content.split(/\r?\n/);
  return {
    lineCount: lines.length,
    text: lines.map((line, idx) => `${idx + 1}│${line}`).join('\n'),
  };
}
