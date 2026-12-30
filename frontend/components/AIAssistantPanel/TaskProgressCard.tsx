/**
 * 对话内后台任务进度卡片：以轮询方式呈现分镜拆分、分镜图、分镜视频三类任务的执行状态。
 */
import React, { useEffect, useState } from 'react';
import { Progress } from '@heroui/react';
import { Loader2, CheckCircle2, XCircle, Clock, Image as ImageIcon, Video, LayoutList, ListTodo, ChevronDown, FileText } from 'lucide-react';
import { getWorkflowStatus, ApiError, WorkflowJob, extractWorkflowMedia } from '../../hooks/useWorkflow';
import type { TaskCardData } from './types';
import { pushTaskResultMail } from '../../services/localMail';
import { getLongTask, getLongTaskActiveProject, getLongTaskActiveProjectName, registerLongTask, updateLongTask } from '../../services/longTasks';

/** 轮询间隔：与 generate_script 先例、全局任务队列一致 */
const POLL_MS = 2000;
/** 查询失败后的退避上限，避免服务不可用时按固定频率持续打点 */
const MAX_POLL_MS = 30000;
/** 连续失败达到该次数即判定为不可恢复，落失败终态并停止轮询 */
const MAX_CONSECUTIVE_FAILURES = 8;

const TERMINAL_JOB_STATUS: ReadonlySet<WorkflowJob['status']> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

/** 加权进度：与 useTaskQueue.getJobProgress 算法保持一致 */
const computeProgress = (job: WorkflowJob): number => {
  if (!job.tasks || job.tasks.length === 0) return 0;
  return Math.round(job.tasks.reduce((sum, t) => sum + (t.progress || 0), 0) / job.tasks.length);
};

/** 从末任务 result_data 扫描媒体 URL（图片/视频落地字段命名见 localWorkflow） */
const extractMediaUrl = (job: WorkflowJob): string | null => extractWorkflowMedia(job)?.url ?? null;

type CardStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

interface CardState {
  status: CardStatus;
  progress: number;
  current: number;
  total: number;
  mediaUrl: string | null;
  error: string | null;
}

/**
 * 终态结果按 jobId 记忆。
 * 卡片会因会话标签切换、消息列表重建而卸载重挂，若无此记忆则重挂后：
 * 状态回到「运行中」并对已结束的作业重新发一轮请求，表现为「已完成的卡片复活」。
 * 作业终态不可逆，故只需容量上限，无需失效策略。
 */
const terminalMemo = new Map<string, CardState>();
const TERMINAL_MEMO_CAP = 64;

const rememberTerminal = (jobId: string, next: CardState) => {
  if (terminalMemo.size >= TERMINAL_MEMO_CAP) {
    const oldest = terminalMemo.keys().next().value;
    if (oldest !== undefined) terminalMemo.delete(oldest);
  }
  terminalMemo.set(jobId, next);
};

const TERMINAL_CARD_STATUS: ReadonlySet<CardStatus> = new Set(['completed', 'failed', 'cancelled']);

/** 从持久化的长任务注册表还原卡片状态（重启/重开后先于轮询读到上次进度与终态） */
const stateFromRegistry = (jobId: string): CardState | null => {
  const record = getLongTask(jobId);
  if (!record) return null;
  return {
    status: record.status,
    progress: record.progress,
    current: record.current,
    total: record.total,
    mediaUrl: null,
    error: record.error ?? null,
  };
};

/** 进度持久化：每次状态变化写入长任务注册表（localStorage），不依赖工作流记录仍存在 */
const persistProgress = (jobId: string, task: TaskCardData, next: CardState) => {
  // 记录曾被挤出上限时补登记，避免这张卡片的进度再也无法持久化
  if (!getLongTask(jobId)) {
    registerLongTask({ jobId, title: task.title, kind: task.kind });
  }
  updateLongTask(jobId, {
    status: next.status,
    progress: next.progress,
    current: next.current,
    total: next.total,
    error: next.error,
  });
};

const KIND_META = {
  storyboard: { label: '分镜拆分', Icon: LayoutList },
  image: { label: '分镜图', Icon: ImageIcon },
  video: { label: '分镜视频', Icon: Video },
  generic: { label: '任务', Icon: ListTodo },
  script: { label: '剧本', Icon: FileText },
} as const;

const STATUS_META: Record<CardStatus, { label: string; color: string }> = {
  pending: { label: '等待中', color: 'var(--warning)' },
  running: { label: '运行中', color: 'var(--accent)' },
  completed: { label: '已完成', color: 'var(--success)' },
  failed: { label: '失败', color: 'var(--danger)' },
  cancelled: { label: '已取消', color: 'var(--text-muted)' },
};

const STATUS_ICON: Record<CardStatus, React.ReactNode> = {
  pending: <Clock size={13} />,
  running: <Loader2 size={13} className="animate-spin" />,
  completed: <CheckCircle2 size={13} />,
  failed: <XCircle size={13} />,
  cancelled: <XCircle size={13} />,
};

/** 已发过站内信的任务终态（避免卡片重挂时重复通知） */
const MAILED_TERMINAL = new Set<string>();

/** 站内信工程归属：优先取长任务登记时的工程快照，缺失时回退当前活动工程 */
function resolveMailProject(jobId?: string): { projectId: number | null; projectName: string | null } {
  const record = jobId ? getLongTask(jobId) : null;
  const activeId = getLongTaskActiveProject();
  const projectId = record?.projectId ?? (typeof activeId === 'number' ? activeId : null);
  const projectName = record?.projectName
    ?? (projectId !== null && projectId === activeId ? getLongTaskActiveProjectName() : null);
  return { projectId, projectName };
}

/** 长任务终态 → 站内信通知（纯离线存储，InternalMailbox 即时刷新） */
function notifyTaskFinished(
  task: TaskCardData,
  status: CardStatus,
  error: string | null,
  media?: { url: string; kind: 'video' | 'image' } | null,
): void {
  if (!task.jobId) return;
  const key = `job:${task.jobId}:${status}`;
  if (MAILED_TERMINAL.has(key)) return;
  MAILED_TERMINAL.add(key);

  const completed = status === 'completed';
  const { projectId, projectName } = resolveMailProject(task.jobId);
  const scope = projectName ? `工程「${projectName}」中 ` : '';
  pushTaskResultMail({
    title: task.title,
    outcome: completed ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed',
    dedupe_key: key,
    project_id: projectId,
    project_name: projectName,
    media_url: media?.url ?? null,
    media_kind: media?.kind ?? null,
    error,
    content: completed
      ? `${scope}AI 助手发起的「${task.title}」已完成，可以回到工作台查看结果。`
      : `${scope}AI 助手发起的「${task.title}」${status === 'cancelled' ? '已取消' : '执行失败'}${error ? `：${error}` : '。'}`,
  });
}

interface TaskProgressCardProps {
  task: TaskCardData;
}

const SCRIPT_STATUS_META = {
  planning: { label: '创作构想中…', color: 'var(--accent)' },
  writing: { label: '内容写入中…', color: 'var(--accent)' },
  completed: { label: '创作完毕 ✓', color: 'var(--success)' },
  failed: { label: '✗ 生成失败', color: 'var(--danger)' },
} as const;

/** 剧本生成只呈现受控阶段与保存结果；正文和模型错误详情都不进入对话消息。 */
const ScriptTaskProgressCard: React.FC<TaskProgressCardProps> = ({ task }) => {
  const [expanded, setExpanded] = useState(false);
  const status = task.status || 'writing';
  const meta = SCRIPT_STATUS_META[status];
  const running = status === 'planning' || status === 'writing';

  return (
    <div
      className="mt-2 rounded-lg overflow-hidden"
      style={{ border: '1px solid var(--border)', backgroundColor: 'var(--bg-secondary)' }}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-white/5 transition-colors cursor-pointer"
      >
        <FileText size={13} style={{ color: 'var(--text-secondary)' }} className="shrink-0" />
        <span className="text-xs font-medium truncate flex-1" style={{ color: 'var(--text-primary)' }}>
          {task.title}
        </span>
        <span
          className="inline-flex items-center gap-1 text-[10px] font-medium shrink-0 px-1.5 py-0.5 rounded"
          style={{ color: meta.color, backgroundColor: 'var(--bg-tertiary)' }}
        >
          {running && <Loader2 size={12} className="animate-spin" />}
          {status === 'completed' && <CheckCircle2 size={12} />}
          {status === 'failed' && <XCircle size={12} />}
          {meta.label}
        </span>
        <ChevronDown
          size={12}
          className={`shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}
          style={{ color: 'var(--text-muted)' }}
        />
      </button>
      {expanded && (
        <div className="px-3 pb-2.5 text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          {status === 'planning' && <span>正在规划故事结构与剧情节奏，完成后会通过站内信通知你。</span>}
          {status === 'writing' && <span>正在生成正文并保存到左侧剧本面板，完成后会通过站内信通知你。</span>}
          {status === 'completed' && (
            <span style={{ color: 'var(--success)' }}>
              已保存到左侧剧本面板{task.scriptId ? `（剧本 #${task.scriptId}）` : ''}。
            </span>
          )}
          {status === 'failed' && <span style={{ color: 'var(--danger)' }}>剧本生成失败，请重试。</span>}
        </div>
      )}
    </div>
  );
};

/**
 * 对话内后台任务进度卡片。
 * - 只读：不调用 consumeWorkflow，避免与右下角全局 TaskQueueBubble 抢消费。
 * - 幂等：挂载后先查一次，取到终态即停止轮询；终态按 jobId 记忆，重挂时直接复原不再发请求。
 * - 无 jobId（离线分镜拆分同步完成）时直接进入完成态，显示 sceneCount。
 * - 每张卡片只服务一个 jobId，同一 jobId 的卡片由挂载侧去重，因此并发任务不会重复轮询同一作业。
 */
const WorkflowTaskProgressCard: React.FC<TaskProgressCardProps> = ({ task }) => {
  const isStoryboardSync = task.kind === 'storyboard' && !task.jobId;

  const [state, setState] = useState<CardState>(() => {
    if (isStoryboardSync) {
      return {
        status: 'completed',
        progress: 100,
        current: task.sceneCount ?? 0,
        total: task.sceneCount ?? 0,
        mediaUrl: null,
        error: null,
      };
    }
    // 重挂命中终态记忆时直接复原，不重新经历「运行中」
    const memo = task.jobId ? terminalMemo.get(task.jobId) : undefined;
    if (memo) return memo;
    // 重启/重开：先按持久化注册表还原上次已知进度或终态
    const seeded = task.jobId ? stateFromRegistry(task.jobId) : null;
    if (seeded) return seeded;
    // 首次查询尚未返回：以「等待中」如实表达未知，不预先断言运行中
    return { status: 'pending', progress: 0, current: 0, total: 0, mediaUrl: null, error: null };
  });

  useEffect(() => {
    const jobId = task.jobId;
    // 同步完成态（离线拆分）无需轮询
    if (!jobId) return;
    // 已知终态：本代 effect 不再发起任何请求
    const memo = terminalMemo.get(jobId);
    if (memo) {
      setState(memo);
      return;
    }
    // 持久化的终态（重启后来自注册表）：结果已定，不再轮询，避免工作流记录被清理后误判失败；
    // 已完成但缺媒体缩略图时只做一次尽力回填，失败保持现有终态
    const seededTerminal = stateFromRegistry(jobId);
    if (seededTerminal && TERMINAL_CARD_STATUS.has(seededTerminal.status)) {
      if (seededTerminal.status === 'completed') {
        void getWorkflowStatus(jobId)
          .then((job) => {
            if (stopped || job.status !== 'completed') return;
            const mediaUrl = extractMediaUrl(job);
            if (mediaUrl) {
              setState((prev) => (prev.status === 'completed' && !prev.mediaUrl ? { ...prev, mediaUrl } : prev));
            }
          })
          .catch(() => { /* 记录已清理等情况：保留持久化终态 */ });
      }
      return;
    }

    // 每一代 effect 持有独立的取消标记与定时器句柄：
    // StrictMode 的双触发、或 jobId 变化时，旧代的在途响应既不能写入状态，也不能续排定时器，
    // 避免出现两代轮询链共用同一个 ref（旧链会覆盖句柄导致清不掉、并把旧 jobId 的结果写进新卡片）。
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delay = POLL_MS;
    let failures = 0;

    const deriveStatus = (job: WorkflowJob): CardStatus => {
      if (job.status === 'completed') return 'completed';
      if (job.status === 'failed') return 'failed';
      if (job.status === 'cancelled') return 'cancelled';
      if (job.status === 'pending') return 'pending';
      return 'running';
    };

    const commit = (next: CardState, memoize: boolean) => {
      if (memoize) {
        rememberTerminal(jobId, next);
        const media = next.status === 'completed' && next.mediaUrl
          ? { url: next.mediaUrl, kind: task.kind === 'video' ? 'video' as const : 'image' as const }
          : null;
        notifyTaskFinished(task, next.status, next.error, media);
      }
      persistProgress(jobId, task, next);
      setState(next);
    };

    const tick = async () => {
      if (stopped) return;
      try {
        const job = await getWorkflowStatus(jobId);
        if (stopped) return;
        const status = deriveStatus(job);
        const total = job.tasks?.length ?? job.total_steps ?? 0;
        const current = job.tasks
          ? job.tasks.filter((t) => t.status === 'completed' || t.status === 'failed').length
          : job.current_step_index ?? 0;
        const isTerminal = TERMINAL_JOB_STATUS.has(job.status);
        commit(
          {
            status,
            progress: status === 'completed' ? 100 : computeProgress(job),
            current,
            total,
            mediaUrl: status === 'completed' ? extractMediaUrl(job) : null,
            error: status === 'failed' ? job.error_message || '任务失败' : null,
          },
          isTerminal,
        );
        // 终态：停止轮询
        if (isTerminal) return;
        delay = POLL_MS;
        failures = 0;
      } catch (err: any) {
        if (stopped) return;
        // 作业记录已不存在（本地注册表重启后清空等）：永远等不到结果，落失败终态而不是无限打点
        if (err instanceof ApiError && err.status === 404) {
          notifyTaskFinished(task, 'failed', '任务记录已失效，无法继续查询进度');
          commit(
            { status: 'failed', progress: 0, current: 0, total: 0, mediaUrl: null, error: '任务记录已失效，无法继续查询进度' },
            false,
          );
          return;
        }
        failures += 1;
        if (failures >= MAX_CONSECUTIVE_FAILURES) {
          notifyTaskFinished(task, 'failed', err?.message || '进度查询失败');
          commit(
            { status: 'failed', progress: 0, current: 0, total: 0, mediaUrl: null, error: err?.message || '进度查询失败' },
            false,
          );
          return;
        }
        // 瞬时故障：保持当前状态视图，指数退避后重试
        delay = Math.min(delay * 2, MAX_POLL_MS);
      }
      if (!stopped) {
        timer = setTimeout(tick, delay);
      }
    };

    void tick();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [task.jobId]);

  const meta = KIND_META[task.kind];
  const statusMeta = STATUS_META[state.status];
  const KindIcon = meta.Icon;
  const showBar = state.status === 'running' || state.status === 'pending';

  return (
    <div
      className="mt-2 rounded-lg overflow-hidden"
      style={{ border: '1px solid var(--border)', backgroundColor: 'var(--bg-secondary)' }}
    >
      {/* 头部：类别图标 + 标题 + 状态徽标 */}
      <div className="flex items-center gap-2 px-3 py-2">
        <KindIcon size={13} style={{ color: 'var(--text-secondary)' }} className="shrink-0" />
        <span className="text-xs font-medium truncate flex-1" style={{ color: 'var(--text-primary)' }}>
          {task.title}
        </span>
        <span
          className="inline-flex items-center gap-1 text-[10px] font-medium shrink-0 px-1.5 py-0.5 rounded"
          style={{ color: statusMeta.color, backgroundColor: 'var(--bg-tertiary)' }}
        >
          {STATUS_ICON[state.status]}
          {statusMeta.label}
        </span>
      </div>

      {/* 长任务提示：明确告知耗时较长，可先去处理其他内容 */}
      {task.jobId && showBar && (
        <div className="px-3 pb-1.5 flex items-start gap-1.5 text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          <Clock size={11} className="mt-0.5 shrink-0" />
          <span>任务耗时较长，你可以先去处理其他内容；完成后会通过站内信通知你。</span>
        </div>
      )}

      {/* 进度条 + 计数 */}
      {showBar && (
        <div className="px-3 pb-2 flex items-center gap-2">
          <Progress
            size="sm"
            value={state.progress}
            maxValue={100}
            className="flex-1"
            classNames={{
              track: 'bg-(--bg-tertiary)',
              indicator: 'bg-(--accent)',
            }}
          />
          <span className="text-[10px] tabular-nums shrink-0" style={{ color: 'var(--text-muted)' }}>
            {state.progress}%
            {state.total > 0 ? ` · [${state.current}/${state.total}]` : ''}
          </span>
        </div>
      )}

      {/* 完成态：分镜数 / 媒体缩略图 */}
      {state.status === 'completed' && (
        <div className="px-3 pb-2.5">
          {task.kind === 'storyboard' ? (
            <span className="text-[11px]" style={{ color: 'var(--success)' }}>
              已完成 · 写入 {task.sceneCount ?? state.current} 个分镜
            </span>
          ) : state.mediaUrl ? (
            <div className="relative group">
              {task.kind === 'video' ? (
                <video
                  src={state.mediaUrl}
                  className="w-full max-h-48 rounded-md object-cover"
                  style={{ border: '1px solid var(--border)' }}
                  controls
                  muted
                  playsInline
                />
              ) : (
                <img
                  src={state.mediaUrl}
                  alt={task.title}
                  className="w-full max-h-48 rounded-md object-cover"
                  style={{ border: '1px solid var(--border)' }}
                  loading="lazy"
                />
              )}
            </div>
          ) : (
            <span className="text-[11px]" style={{ color: 'var(--success)' }}>
              {meta.label}已完成
            </span>
          )}
        </div>
      )}

      {/* 失败/取消态：错误信息 */}
      {(state.status === 'failed' || state.status === 'cancelled') && (
        <div
          className="mx-3 mb-2.5 text-[11px] line-clamp-2 px-2 py-1 rounded"
          style={{
            color: state.status === 'failed' ? 'var(--danger)' : 'var(--text-muted)',
            backgroundColor: state.status === 'failed' ? 'rgba(239, 68, 68, 0.12)' : 'rgba(100, 116, 139, 0.1)',
          }}
          title={state.error || undefined}
        >
          {state.error || (state.status === 'failed' ? `${meta.label}失败` : `${meta.label}已取消`)}
        </div>
      )}
    </div>
  );
};

const TaskProgressCard: React.FC<TaskProgressCardProps> = ({ task }) => (
  task.kind === 'script'
    ? <ScriptTaskProgressCard task={task} />
    : <WorkflowTaskProgressCard task={task} />
);

export default TaskProgressCard;
