import { useState, useEffect, useCallback, useRef } from 'react';
import { getWorkflowList, getWorkflowStatus, ApiError, WorkflowJob, extractWorkflowMedia } from '../../hooks/useWorkflow';
import { activeLongTasks, activeLongTasksAll, getLongTask, registerLongTask, updateLongTask, type LongTaskKind, type LongTaskRecord } from '../../services/longTasks';
import { pushTaskResultMail } from '../../services/localMail';
import { useWorkbench } from '../../contexts/WorkbenchContext';
import { debugLog } from '../../utils/debugLog';

// Polling interval constants (in milliseconds)
const POLLING_ACTIVE = 3000;    // When there are active tasks
const POLLING_IDLE = 10000;     // When no active tasks
const POLLING_MINIMIZED = 15000; // When panel is collapsed

// 需要在完成后刷新页面的任务类型
const REFRESH_ON_COMPLETE_TYPES = [
  'frame_generation',            // 分镜首尾帧生成
  'single_frame_generation',     // 分镜单帧生成
  'scene_video',                 // 分镜视频生成
  'scene_image_generation',      // 场景图片生成
  'scene_elements_extraction',   // 场景元素抽取
  'scene_element_generation',    // 场景元素图片生成
  'character_views_generation',  // 角色三视图生成
  'batch_prompt_optimization',   // 批量提示词优化
  'single_prompt_optimization',  // 单条提示词优化
  'batch_image_prompt_optimization',   // 批量图片提示词优化
  'single_image_prompt_optimization',  // 单条图片提示词优化
  'batch_video_prompt_optimization',   // 批量视频提示词优化
  'single_video_prompt_optimization',  // 单条视频提示词优化
  // 资产管理类（建筑/环境/影棚/道具）
  'building_image_generation',   // 建筑外景四方位 / 内景九宫格生成
  'environment_image_generation',// 环境图生成
  'studio_nine_grid_generation', // 影棚九宫组装图生成
  'variant_faces_generation',    // 环境变体8方位场景图生成
  'prop_image_generation',       // 道具图片生成
];

function getWorkflowKind(job: WorkflowJob): LongTaskKind {
  const type = job.workflow_type || '';
  if (/script/i.test(type)) return 'script';
  if (/video/i.test(type)) return 'video';
  if (/auto_storyboard|storyboard_split/i.test(type)) return 'storyboard';
  if (/image|frame|character|environment|building|costume|prop/i.test(type)) return 'image';
  return 'generic';
}

function getWorkflowTitle(job: WorkflowJob): string {
  const type = job.workflow_type || '';
  const label = /script/i.test(type) ? '剧本生成'
    : /video/i.test(type) ? '分镜视频'
      : /auto_storyboard|storyboard_split/i.test(type) ? '分镜拆分'
        : /character/i.test(type) ? '初始状态变种图'
          : '生成任务';
  const params = job.input_params || {};
  const subject = params.characterName || params.sceneName || params.environmentName || params.buildingName || params.costumeName || params.title || params.name;
  return subject ? `${label} · ${subject}` : `${label} #${job.id}`;
}

/** 站内信里的工程归属：快照字段优先，缺失时回退当前工程 */
function mailProjectOf(record: LongTaskRecord, projectId: number | null, projectName: string | null) {
  const id = record.projectId ?? projectId;
  return {
    project_id: id,
    project_name: record.projectName ?? (id === projectId ? projectName : null),
  };
}

/** 从终态工作流记录提取进度，供长任务注册表同步 */
function progressFromJob(job: WorkflowJob, fallback: number): number {
  const progress = job.tasks && job.tasks.length > 0
    ? Math.round(job.tasks.reduce((sum, task) => sum + (task.progress || 0), 0) / job.tasks.length)
    : fallback;
  return Math.max(0, Math.min(100, progress));
}

/** 工作流已到终态：更新注册表并写站内信（完成态附带可展示媒体） */
function settleLongTask(
  record: LongTaskRecord,
  job: WorkflowJob,
  fallbackProjectId: number | null,
  fallbackProjectName: string | null,
): void {
  if (record.status === 'completed' || record.status === 'failed' || record.status === 'cancelled') return;
  const terminal = job.status;
  if (terminal !== 'completed' && terminal !== 'failed' && terminal !== 'cancelled') return;
  const completed = terminal === 'completed';
  const media = completed ? extractWorkflowMedia(job) : null;
  updateLongTask(record.jobId, {
    status: terminal,
    progress: completed ? 100 : progressFromJob(job, record.progress),
    current: record.total || record.current,
    error: completed ? null : job.error_message || '任务未完成',
  });
  pushTaskResultMail({
    title: record.title,
    outcome: completed ? 'completed' : terminal === 'cancelled' ? 'cancelled' : 'failed',
    dedupe_key: `job:${record.jobId}:${terminal}`,
    ...mailProjectOf(record, fallbackProjectId, fallbackProjectName),
    media_url: media?.url ?? null,
    media_kind: media?.kind ?? null,
    error: job.error_message || null,
  });
}

/** 工作流记录已失效：落失败终态并通知，避免任务永远停在运行中 */
function failMissingLongTask(
  record: LongTaskRecord,
  fallbackProjectId: number | null,
  fallbackProjectName: string | null,
): void {
  if (record.status === 'failed') return;
  const message = '任务记录已失效，未写入生成结果，请重新生成';
  updateLongTask(record.jobId, { status: 'failed', error: message });
  pushTaskResultMail({
    title: record.title,
    outcome: 'failed',
    dedupe_key: `job:${record.jobId}:failed`,
    ...mailProjectOf(record, fallbackProjectId, fallbackProjectName),
    error: message,
  });
}

export interface UseTaskQueueOptions {
  onJobFailed?: (job: WorkflowJob) => void;
}

export interface UseTaskQueueReturn {
  jobs: WorkflowJob[];
  loading: boolean;
  isExpanded: boolean;
  setIsExpanded: (expanded: boolean) => void;
  fetchJobs: (showLoading?: boolean) => Promise<void>;
  getJobProgress: (job: WorkflowJob) => number;
}

export function useTaskQueue(options?: UseTaskQueueOptions): UseTaskQueueReturn {
  const { onJobFailed } = options || {};
  // 任务按工程隔离：只展示/对账当前工程的任务
  const { currentProject } = useWorkbench();
  const projectId = currentProject?.id ?? null;
  const projectName = currentProject?.name ?? null;
  const [jobs, setJobs] = useState<WorkflowJob[]>([]);
  const [loading, setLoading] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const isFirstLoad = useRef(true);
  // 跟踪上一次的任务ID集合，用于检测任务完成
  const prevJobIdsRef = useRef<Set<string>>(new Set());
  const prevJobTypesRef = useRef<Map<string, string>>(new Map());
  // 跟踪任务状态，用于检测失败
  const prevStatusRef = useRef<Map<string, string>>(new Map());
  const currentIntervalRef = useRef<number>(POLLING_IDLE);
  // 指数退避相关
  const staleCountRef = useRef(0); // 连续无变化次数
  const prevJobsSnapshotRef = useRef<string>(''); // 任务状态快照用于比较
  // 请求去重
  const isFetchingRef = useRef(false);
  // 使用 ref 包裹回调，避免依赖变化
  const onJobFailedRef = useRef(onJobFailed);
  onJobFailedRef.current = onJobFailed;

  // 跨工程对账：当前窗口只轮询当前工程，其它工程仍在运行的长任务也要写进同一个站内信收件箱
  const reconcileOtherProjectTasks = useCallback(async () => {
    const others = activeLongTasksAll().filter((task) => (task.projectId ?? null) !== (projectId ?? null));
    for (const record of others) {
      try {
        const actual = await getWorkflowStatus(record.jobId);
        if (actual.status === 'pending' || actual.status === 'running') {
          updateLongTask(record.jobId, {
            status: actual.status,
            progress: progressFromJob(actual, record.progress),
            current: actual.tasks
              ? actual.tasks.filter((task) => task.status === 'completed' || task.status === 'failed').length
              : actual.current_step_index ?? record.current,
            total: actual.tasks?.length ?? actual.total_steps ?? record.total,
            error: null,
          });
          continue;
        }
        settleLongTask(record, actual, record.projectId ?? null, record.projectName ?? null);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          failMissingLongTask(record, record.projectId ?? null, record.projectName ?? null);
        }
      }
    }
  }, [projectId]);

  const fetchJobs = useCallback(async (showLoading = false) => {
    // 请求去重：如果上一次请求还未返回，跳过本次
    if (isFetchingRef.current) {
      debugLog('TaskQueue', '跳过重叠请求');
      return;
    }
    isFetchingRef.current = true;

    try {
      // 只在手动刷新或首次加载时显示 loading
      if (showLoading || isFirstLoad.current) {
        setLoading(true);
      }
      // 无当前工程时不拉取：避免把其它工程的任务显示到当前窗口
      if (projectId == null) {
        setJobs([]);
        isFirstLoad.current = false;
        await reconcileOtherProjectTasks();
        return;
      }
      const data = await getWorkflowList({ status: 'pending,running,failed', projectId });
      const currentJobs = data.jobs || [];
      const currentJobIds = new Set(currentJobs.map((j: WorkflowJob) => j.id));

      // 同步全局长任务注册表：运行中持续刷新进度；失败立即写站内信；完成在下方消失检测中处理。
      currentJobs.forEach((job) => {
        // 所有工作流都纳入同一注册表：手动操作与 AI 发起的任务都有进行中反馈和终态通知。
        const record = getLongTask(job.id) || registerLongTask({
          jobId: job.id,
          title: getWorkflowTitle(job),
          kind: getWorkflowKind(job),
          projectId,
          projectName,
        });
        const total = job.tasks?.length ?? job.total_steps ?? 0;
        const current = job.tasks
          ? job.tasks.filter((task) => task.status === 'completed' || task.status === 'failed').length
          : job.current_step_index ?? 0;
        const progress = job.tasks && job.tasks.length > 0
          ? Math.round(job.tasks.reduce((sum, task) => sum + (task.progress || 0), 0) / job.tasks.length)
          : record.progress;
        const failed = job.status === 'failed';
        updateLongTask(job.id, {
          status: failed ? 'failed' : job.status === 'pending' ? 'pending' : 'running',
          progress: failed ? record.progress : progress,
          current,
          total,
          error: failed ? job.error_message || '任务失败' : null,
        });
        if (failed && record.status !== 'failed') {
          pushTaskResultMail({
            title: record.title,
            outcome: 'failed',
            dedupe_key: `job:${job.id}:failed`,
            ...mailProjectOf(record, projectId, projectName),
            error: job.error_message || null,
          });
        }
      });

      // 首次加载对账必须核验真实终态：任务消失可能是完成，也可能是内存作业随重载丢失。
      if (isFirstLoad.current) {
        for (const record of activeLongTasks(projectId)) {
          if (currentJobIds.has(record.jobId)) continue;
          try {
            const actual = await getWorkflowStatus(record.jobId);
            if (actual.status === 'pending' || actual.status === 'running') {
              updateLongTask(record.jobId, {
                status: actual.status,
                progress: progressFromJob(actual, record.progress),
                error: null,
              });
              continue;
            }
            settleLongTask(record, actual, projectId, projectName);
          } catch (error) {
            if (!(error instanceof ApiError && error.status === 404)) {
              console.warn('[TaskQueue] 终态核验失败，保留任务等待下轮对账:', error);
              continue;
            }
            failMissingLongTask(record, projectId, projectName);
          }
        }
      }

      // 检测已完成的任务（之前存在但现在不在列表中）
      if (!isFirstLoad.current) {
        const completedJobIds: string[] = [];
        prevJobIdsRef.current.forEach(id => {
          if (!currentJobIds.has(id)) {
            completedJobIds.push(id);
          }
        });

        // 已完成的长任务：核验终态、提取媒体并写站内信（中央轮询，不依赖对话卡片是否挂载）
        for (const id of completedJobIds) {
          const record = getLongTask(id);
          if (!record) continue;
          if (record.status === 'completed' || record.status === 'failed' || record.status === 'cancelled') continue;
          let actual: WorkflowJob | null = null;
          try {
            actual = await getWorkflowStatus(id);
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) {
              failMissingLongTask(record, projectId, projectName);
              continue;
            }
            console.warn('[TaskQueue] 完成后查询结果失败，按已完成兜底:', error);
          }
          if (actual && (actual.status === 'pending' || actual.status === 'running')) {
            updateLongTask(id, {
              status: actual.status,
              progress: progressFromJob(actual, record.progress),
              error: null,
            });
            continue;
          }
          if (actual) {
            settleLongTask(record, actual, projectId, projectName);
          } else {
            updateLongTask(id, {
              status: 'completed',
              progress: 100,
              current: record.total || record.current,
              error: null,
            });
            pushTaskResultMail({
              title: record.title,
              outcome: 'completed',
              dedupe_key: `job:${id}:completed`,
              ...mailProjectOf(record, projectId, projectName),
            });
          }
        }

        // 检查是否有需要触发更新的任务完成
        const refreshJobIds = completedJobIds.filter(id => {
          const jobType = prevJobTypesRef.current.get(id);
          return jobType && REFRESH_ON_COMPLETE_TYPES.includes(jobType);
        });

        if (refreshJobIds.length > 0) {
          debugLog('TaskQueue', '检测到生成类任务完成，派发刷新事件', refreshJobIds);
          const detail = { completedJobIds: refreshJobIds };
          // 历史事件名（StoryBoard 监听）
          window.dispatchEvent(new CustomEvent('storyboard:taskCompleted', { detail }));
          // 通用事件名（资产管理/其他页面监听）
          window.dispatchEvent(new CustomEvent('asset:taskCompleted', { detail }));
        }
      }

      // 检测失败任务并触发回调
      if (!isFirstLoad.current && onJobFailedRef.current) {
        // 首次轮询时只记录状态不触发回调，防止页面刷新时已有失败任务重复通知
        const isFirstPoll = prevStatusRef.current.size === 0;
        if (!isFirstPoll) {
          currentJobs.forEach((job: WorkflowJob) => {
            const prevStatus = prevStatusRef.current.get(job.id);
            // 如果当前状态是 failed，且之前状态不是 failed（或之前没有记录过）
            if (job.status === 'failed' && prevStatus !== undefined && prevStatus !== 'failed') {
              onJobFailedRef.current?.(job);
            }
          });
        }
      }

      // 更新状态快照
      prevStatusRef.current = new Map(currentJobs.map((j: WorkflowJob) => [j.id, j.status]));

      // 更新跟踪状态
      prevJobIdsRef.current = currentJobIds;
      prevJobTypesRef.current = new Map(currentJobs.map((j: WorkflowJob) => [j.id, j.workflow_type]));

      // 检测任务状态是否有变化（用于指数退避）
      const currentSnapshot = currentJobs.map((j: WorkflowJob) => `${j.id}:${j.status}`).join(',');
      if (currentSnapshot === prevJobsSnapshotRef.current) {
        staleCountRef.current++;
      } else {
        staleCountRef.current = 0;
        prevJobsSnapshotRef.current = currentSnapshot;
      }

      setJobs(currentJobs);
      isFirstLoad.current = false;
      await reconcileOtherProjectTasks();
    } catch (err) {
      console.error('[TaskQueue] 获取任务列表失败:', err);
    } finally {
      setLoading(false);
      isFetchingRef.current = false;
    }
  }, [projectId, projectName, reconcileOtherProjectTasks]);

  // 切换工程时清空上一个工程的追踪快照，避免把别的工程的任务误判为完成/失败
  useEffect(() => {
    isFirstLoad.current = true;
    prevJobIdsRef.current = new Set();
    prevJobTypesRef.current = new Map();
    prevStatusRef.current = new Map();
    prevJobsSnapshotRef.current = '';
    staleCountRef.current = 0;
    setJobs([]);
  }, [projectId]);

  // Calculate adaptive polling interval based on task states and panel visibility
  const getPollingInterval = useCallback(() => {
    // 有长任务在跑（含其它工程）时，即使面板收起也保持较快轮询，保证完成通知及时
    const hasTrackedLongTask = activeLongTasksAll().length > 0;
    if (!isExpanded) {
      return hasTrackedLongTask ? POLLING_ACTIVE : POLLING_MINIMIZED;
    }
    // Check for active tasks (running or pending)
    const hasActiveTasks = jobs.some(
      (j) => j.status === 'running' || j.status === 'pending'
    );
    if (!hasActiveTasks) return hasTrackedLongTask ? POLLING_ACTIVE : POLLING_IDLE;
    
    // 有活跃任务时，根据连续无变化次数进行指数退避
    const staleCount = staleCountRef.current;
    if (staleCount < 3) return POLLING_ACTIVE;        // 前3次: 3s
    if (staleCount < 6) return 5000;                   // 3-6次: 5s
    if (staleCount < 10) return 8000;                  // 6-10次: 8s
    return POLLING_MINIMIZED;                           // 10次+: 15s（和最小化一样）
  }, [jobs, isExpanded]);

  // Effect to manage adaptive polling interval
  useEffect(() => {
    const newInterval = getPollingInterval();
    
    // Only reset interval if it changed
    if (newInterval !== currentIntervalRef.current || !intervalRef.current) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
      currentIntervalRef.current = newInterval;
      intervalRef.current = setInterval(() => fetchJobs(false), newInterval);
      debugLog('TaskQueue', `Polling interval adjusted to ${newInterval}ms`);
    }

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [getPollingInterval, fetchJobs]);

  // 页面可见性检测：页面不可见时暂停轮询，可见时恢复
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        // 页面不可见时暂停轮询
        if (intervalRef.current) {
          clearInterval(intervalRef.current);
          intervalRef.current = null;
          debugLog('TaskQueue', '页面不可见，暂停轮询');
        }
      } else {
        // 页面可见时立即获取一次并恢复轮询
        fetchJobs(false);
        if (!intervalRef.current) {
          intervalRef.current = setInterval(() => fetchJobs(false), currentIntervalRef.current);
          debugLog('TaskQueue', '页面可见，恢复轮询');
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [fetchJobs]);

  // 网络状态感知：离线时暂停轮询，上线时恢复
  useEffect(() => {
    const handleOnline = () => {
      debugLog('TaskQueue', '网络恢复，立即获取数据');
      fetchJobs(false);
      // 恢复轮询
      if (!intervalRef.current) {
        intervalRef.current = setInterval(() => fetchJobs(false), currentIntervalRef.current);
      }
    };

    const handleOffline = () => {
      debugLog('TaskQueue', '网络离线，暂停轮询');
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [fetchJobs]);

  // Initial fetch on mount
  useEffect(() => {
    fetchJobs(true); // First load shows loading state
  }, [fetchJobs]);

  // 智能体登记长任务后立即触发一次拉取（面板收起时无需等下一轮慢轮询）
  useEffect(() => {
    const onRegistered = () => { void fetchJobs(false); };
    window.addEventListener('long-task:registered', onRegistered);
    return () => window.removeEventListener('long-task:registered', onRegistered);
  }, [fetchJobs]);

  const getJobProgress = useCallback((job: WorkflowJob) => {
    if (!job.tasks || job.tasks.length === 0) return 0;
    return Math.round(job.tasks.reduce((sum, t) => sum + t.progress, 0) / job.tasks.length);
  }, []);

  return {
    jobs,
    loading,
    isExpanded,
    setIsExpanded,
    fetchJobs,
    getJobProgress,
  };
}
