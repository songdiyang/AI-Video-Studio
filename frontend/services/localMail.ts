/**
 * 本地站内信存储与服务
 * ──────────────────────────────────────────────────────────────
 * 纯离线架构下 InternalMailbox 走 /api/mail，本模块负责本地实现：
 *  - localStorage 持久化（应用级，不区分工程）
 *  - 提供推送接口（长任务完成等）
 *  - 提供 /api/mail* 路由，供 fetch 拦截器调用
 * 写入后派发 internal-mailbox:updated，让未读徽标与列表即时刷新。
 */

export interface LocalMailRecord {
  id: number;
  sender_type: 'system' | 'admin' | 'friend';
  title: string;
  content: string;
  mail_type: 'reply' | 'announce' | 'system' | 'task' | 'points_change' | 'warning';
  related_feedback_id: number | null;
  related_task_id: number | null;
  is_read: 0 | 1;
  created_at: string;
  /** 触发该通知的工程；全部工程共用一个站内信收件箱，靠这两个字段区分来源 */
  project_id?: number | null;
  project_name?: string | null;
  /** 任务产出的媒体（视频/图片），用于通知内直接展示 */
  media_url?: string | null;
  media_kind?: 'video' | 'image' | null;
  /** 内部去重键（如长任务 jobId），仅本地使用，不展示 */
  dedupe_key?: string;
}

export const INTERNAL_MAIL_STORAGE_KEY = 'nanostory_internal_mails_v1';
const STORAGE_KEY = INTERNAL_MAIL_STORAGE_KEY;
const MAX_MAILS = 200;

function read(): LocalMailRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function write(list: LocalMailRecord[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, MAX_MAILS)));
  } catch {
    // 忽略配额/序列化失败
  }
  window.dispatchEvent(new CustomEvent('internal-mailbox:updated'));
}

export interface PushMailInput {
  title: string;
  content: string;
  mail_type?: LocalMailRecord['mail_type'];
  sender_type?: LocalMailRecord['sender_type'];
  dedupe_key?: string;
  project_id?: number | null;
  project_name?: string | null;
  media_url?: string | null;
  media_kind?: 'video' | 'image' | null;
}

/** 推送一条站内信；dedupe_key 相同的消息不会重复写入 */
export function pushInternalMail(input: PushMailInput): LocalMailRecord | null {
  const list = read();
  if (input.dedupe_key && list.some((m) => m.dedupe_key === input.dedupe_key)) {
    return null;
  }
  const nextId = list.reduce((max, m) => Math.max(max, m.id || 0), 0) + 1;
  const mail: LocalMailRecord = {
    id: nextId,
    sender_type: input.sender_type || 'system',
    title: input.title,
    content: input.content,
    mail_type: input.mail_type || 'system',
    related_feedback_id: null,
    related_task_id: null,
    is_read: 0,
    created_at: new Date().toISOString(),
    ...(input.project_id != null ? { project_id: input.project_id } : {}),
    ...(input.project_name ? { project_name: input.project_name } : {}),
    ...(input.media_url ? { media_url: input.media_url } : {}),
    ...(input.media_kind ? { media_kind: input.media_kind } : {}),
    ...(input.dedupe_key ? { dedupe_key: input.dedupe_key } : {}),
  };
  write([mail, ...list]);
  return mail;
}

export interface TaskResultMailInput {
  /** 任务标题（不含「任务完成：」前缀） */
  title: string;
  outcome: 'completed' | 'failed' | 'cancelled';
  dedupe_key: string;
  project_id?: number | null;
  project_name?: string | null;
  media_url?: string | null;
  media_kind?: 'video' | 'image' | null;
  error?: string | null;
  /** 覆盖默认正文；默认正文会自动带上工程名 */
  content?: string;
}

/** 任务终态站内信：统一文案与工程归属，完成态附带媒体以便通知内直接展示 */
export function pushTaskResultMail(input: TaskResultMailInput): LocalMailRecord | null {
  const completed = input.outcome === 'completed';
  const projectName = input.project_name || null;
  const scope = projectName ? `工程「${projectName}」中的` : '';
  const defaultContent = completed
    ? `${scope}「${input.title}」已完成，可以回到工作台查看结果。`
    : `${scope}「${input.title}」${input.outcome === 'cancelled' ? '已取消' : '执行失败'}${input.error ? `：${input.error}` : '。'}`;
  return pushInternalMail({
    title: `${completed ? '任务完成' : '任务未完成'}：${input.title}`,
    content: input.content || defaultContent,
    mail_type: completed ? 'system' : 'warning',
    dedupe_key: input.dedupe_key,
    project_id: input.project_id ?? null,
    project_name: projectName,
    media_url: completed ? input.media_url ?? null : null,
    media_kind: completed ? input.media_kind ?? null : null,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export type MailCategory = 'system' | 'official' | 'friend';

function matchCategory(mail: LocalMailRecord, category: MailCategory | null): boolean {
  if (!category) return true;
  if (category === 'official') return mail.sender_type === 'admin';
  if (category === 'friend') return mail.sender_type === 'friend';
  return category === 'system' && mail.sender_type === 'system';
}

/** 处理 /api/mail* 的本地路由；未匹配返回 null */
export function routeLocalMail(url: URL, method: string): Response | null {
  const m = method.toUpperCase();
  const pathname = url.pathname;
  const rawCategory = url.searchParams.get('category');
  const category: MailCategory | null = rawCategory === 'system' || rawCategory === 'official' || rawCategory === 'friend' ? rawCategory : null;

  if (pathname === '/api/mail/unread-count' && m === 'GET') {
    const count = read().filter((mail) => mail.is_read === 0 && matchCategory(mail, category)).length;
    return jsonResponse({ count });
  }

  if (pathname === '/api/mail' && m === 'GET') {
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const limit = Math.max(1, Number(url.searchParams.get('limit')) || 20);
    const list = read().filter((mail) => matchCategory(mail, category));
    const start = (page - 1) * limit;
    return jsonResponse({
      mails: list.slice(start, start + limit),
      total: list.length,
      page,
      limit,
    });
  }

  const readMatch = /^\/api\/mail\/(\d+)\/read$/.exec(pathname);
  if (readMatch && m === 'PATCH') {
    const id = Number(readMatch[1]);
    const list = read().map((mail) => (mail.id === id ? { ...mail, is_read: 1 as const } : mail));
    write(list);
    return jsonResponse({ success: true });
  }

  if (pathname === '/api/mail/read-all' && m === 'PATCH') {
    write(read().map((mail) => ({ ...mail, is_read: 1 as const })));
    return jsonResponse({ success: true });
  }

  const deleteMatch = /^\/api\/mail\/(\d+)$/.exec(pathname);
  if (deleteMatch && m === 'DELETE') {
    const id = Number(deleteMatch[1]);
    write(read().filter((mail) => mail.id !== id));
    return jsonResponse({ success: true });
  }

  return null;
}

// 多窗口共享同一份 localStorage 账号：其它窗口写入站内信时通过 storage 事件即时刷新本窗口
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY || event.key === null) {
      window.dispatchEvent(new CustomEvent('internal-mailbox:updated'));
    }
  });
}
