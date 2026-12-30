/**
 * StoryBoard 核心状态管理 Hook
 * 提取原 index.tsx 中所有 state 和逻辑，供骨架和插件共享
 */

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSceneManager, StoryboardScene, DialogueLine } from '../useSceneManager';
import { useAutoStoryboard } from '../useAutoStoryboard';
import { useSceneGeneration } from '../useSceneGeneration';
import { useBatchResourceGeneration } from '../hooks/useBatchResourceGeneration';
import { batchValidateScenes } from '../../../services/storyboards';
import { fetchProject, updateProject, type Project } from '../../../services/projects';
import { fetchCharactersByProject, fetchScenesByProject, createCharacter, updateCharacter, deleteCharacter, generateCharacterViews, generateCharacterStateViews, fetchCharacterStates, createScene as createSceneAsset, updateScene as updateSceneAsset, deleteScene as deleteSceneAsset } from '../../../services/assets';
import { createScript as createScriptApi, deleteScript as deleteScriptApi, updateScriptTitle, fetchScripts } from '../../../services/scripts';
import { useToast } from '../../../contexts/ToastContext';
import { useAIAssistantUI } from '../../../contexts/AIAssistantContext';
import { normalizeCapabilityOptions } from '../../../utils/modelCapabilities';
import { getVideoModelCapabilities } from '../../../services/localAI';
import { loadProjectGenerationSettings, PROJECT_SETTINGS_CHANGED, type ProjectGenerationSettings } from '../../../services/projectSettings';
import type { AIModel } from '../../../components/AIModelSelector';
import type { 
  StoryboardCoreState, 
  SceneActions, 
  GenerationActions, 
  ResourceActions,
  Script
} from './types';
import { toErrorMessage } from '../../../utils/errorMessage';

interface UseStoryboardCoreOptions {
  scriptId?: number | null;
  projectId?: number | null;
  episodeNumber?: number;
  scripts?: Script[];
  models?: AIModel[];
  textModel: string;
  imageModel: string;
  videoModel: string;
  onEpisodeChange?: (episodeNumber: number, scriptId: number) => void;
  projectSettings?: {
    imageAspectRatio?: string;
    imageResolution?: string;
    videoAspectRatio?: string;
    videoResolution?: string;
  };
}

export function useStoryboardCore(options: UseStoryboardCoreOptions) {
  const {
    scriptId,
    projectId,
    episodeNumber = 1,
    scripts: externalScripts = [],
    models = [],
    textModel,
    imageModel,
    videoModel,
    onEpisodeChange,
    projectSettings
  } = options;

  const { showToast } = useToast();

  // ===== 基础状态 =====
  const [currentScriptId, setCurrentScriptId] = useState<number | null>(scriptId || null);
  const [currentProjectId, setCurrentProjectId] = useState<number | null>(projectId || null);
  const [currentEpisode, setCurrentEpisode] = useState(episodeNumber);
  const [standaloneMaxEpisode, setStandaloneMaxEpisode] = useState<number>(episodeNumber || 1);

  // 模型选择
  const [currentImageModel, setCurrentImageModel] = useState(imageModel);
  const [currentVideoModel, setCurrentVideoModel] = useState(videoModel);
  const [currentMultimodalModel, setCurrentMultimodalModel] = useState('');

  // UI 状态
  const [imageAspectRatio, setImageAspectRatio] = useState(projectSettings?.imageAspectRatio || '');
  const [videoAspectRatio, setVideoAspectRatio] = useState(projectSettings?.videoAspectRatio || '');
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [imageResolution, setImageResolution] = useState(projectSettings?.imageResolution || '');
  const [videoResolution, setVideoResolution] = useState(projectSettings?.videoResolution || '');

  // 工程生成参数（设置页·工程设置，存 data/project_settings.json）：
  // 优先于宿主页面传入的 projectSettings（settings_json），保存后经事件实时生效
  const [localProjectSettings, setLocalProjectSettings] = useState<ProjectGenerationSettings | null>(null);
  useEffect(() => {
    if (!currentProjectId) { setLocalProjectSettings(null); return; }
    let cancelled = false;
    loadProjectGenerationSettings(currentProjectId).then((s) => {
      if (!cancelled && s && Object.keys(s).length > 0) setLocalProjectSettings(s);
    });
    const onChanged = (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      if (Number(detail.projectId) === Number(currentProjectId)) {
        setLocalProjectSettings(detail.settings || {});
      }
    };
    window.addEventListener(PROJECT_SETTINGS_CHANGED, onChanged);
    return () => { cancelled = true; window.removeEventListener(PROJECT_SETTINGS_CHANGED, onChanged); };
  }, [currentProjectId]);
  const effectiveProjectSettings = useMemo(
    () => (localProjectSettings ? { ...projectSettings, ...localProjectSettings } : projectSettings),
    [projectSettings, localProjectSettings]
  );
  const [isOptimizingAllPrompts, setIsOptimizingAllPrompts] = useState(false);
  const [isAnimaticOpen, setIsAnimaticOpen] = useState(false);
  const [isCommentPanelOpen, setIsCommentPanelOpen] = useState(false);
  const [isGenerateScriptOpen, setIsGenerateScriptOpen] = useState(false);
  const [isBatchFrameSubmitting, setIsBatchFrameSubmitting] = useState(false);
  const [isBatchVideoSubmitting, setIsBatchVideoSubmitting] = useState(false);

  // AI 助手面板状态
  const { 
    isOpen: isAssistantOpen, 
    toggle: toggleAssistant, 
    open: openAssistant,
    leftPanelOpen, 
    rightPanelOpen, 
    openLeftPanel,
    closeLeftPanel, 
    closeRightPanel
  } = useAIAssistantUI();

  // 项目数据
  const [currentProject, setCurrentProject] = useState<Project | null>(null);
  const [scripts, setScripts] = useState<Script[]>(externalScripts);
  const scriptsRef = useRef(externalScripts);

  // 项目资源
  const [projectCharacters, setProjectCharacters] = useState<any[]>([]);
  const [projectScenes, setProjectScenes] = useState<any[]>([]);
  const [projectProps, setProjectProps] = useState<any[]>([]);

  // 剧本内容
  const [scriptContent, setScriptContent] = useState<string | null>(null);
  const [scriptTitle, setScriptTitle] = useState<string>('');
  const [isLoadingScript, setIsLoadingScript] = useState(false);
  const [referenceScriptContent, setReferenceScriptContent] = useState<string | null>(null);
  const [referenceScriptTitle, setReferenceScriptTitle] = useState<string>('');

  // ===== 同步外部 props =====
  useEffect(() => {
    if (scriptId !== undefined && scriptId !== currentScriptId) {
      setCurrentScriptId(scriptId || null);
    }
    if (projectId !== undefined && projectId !== currentProjectId) {
      setCurrentProjectId(projectId || null);
    }
    if (episodeNumber !== undefined && episodeNumber !== currentEpisode) {
      setCurrentEpisode(episodeNumber);
    }
    if (imageModel !== undefined && imageModel !== currentImageModel) {
      setCurrentImageModel(imageModel);
    }
    if (videoModel !== undefined && videoModel !== currentVideoModel) {
      setCurrentVideoModel(videoModel);
    }
  }, [scriptId, projectId, episodeNumber, imageModel, videoModel]);

  // 同步外部 scripts 数组（当外部数据变化时同步）
  useEffect(() => {
    setScripts(prev => {
      // 切换工程时先剔除明确属于其他工程的本地残留（无 project_id 的历史数据宽容保留）
      const owned = projectId
        ? prev.filter(s => (s as any).project_id == null || (s as any).project_id === projectId)
        : prev;
      // 如果外部数组为空，保持本地数据（避免初始化时的空覆盖）
      if (externalScripts.length === 0) return owned.length === prev.length ? prev : owned;
        
      // 如果本地为空，直接使用外部数据
      if (owned.length === 0) return externalScripts;
        
      // 合并外部数据和本地数据，以外部数据为准（更新状态等）
      const externalMap = new Map(externalScripts.map(s => [s.id, s]));
      const merged = owned.map(localScript => {
        const externalScript = externalMap.get(localScript.id);
        if (externalScript) {
          // 更新现有剧本的状态和标题
          return { ...localScript, ...externalScript };
        }
        return localScript;
      });
        
      // 添加外部有但本地没有的新剧本
      const localIds = new Set(owned.map(s => s.id));
      const newScripts = externalScripts.filter(s => !localIds.has(s.id));
        
      if (newScripts.length > 0) {
        return [...merged, ...newScripts];
      }
        
      // 如果数据有变化，返回合并后的数组
      const hasChanges = merged.some((s, i) => s.id !== owned[i]?.id || s.status !== owned[i]?.status || s.title !== owned[i]?.title);
      if (hasChanges) return merged;
        
      return owned.length === prev.length ? prev : owned;
    });
    scriptsRef.current = externalScripts;
  }, [externalScripts, projectId]);

  // 模型配置（合并计算）
  const {
    imageModelConfig,
    videoModelConfig,
    imageAspectRatioOptions,
    videoAspectRatioOptions,
    videoDurationOptions,
    imageResolutionOptions,
    videoResolutionOptions,
  } = useMemo(() => {
    const map = new Map<string, typeof models[number]>();
    for (const m of models) map.set(m.name, m);

    const imgModel = map.get(currentImageModel);
    const vidModel = map.get(currentVideoModel);
    const imgConfig = imgModel && (imgModel.type || imgModel.category)?.toUpperCase() === 'IMAGE' ? imgModel : undefined;
    const vidConfig = vidModel && (vidModel.type || vidModel.category)?.toUpperCase() === 'VIDEO' ? vidModel : undefined;

    // 视频模型能力（分辨率/时长范围）：已知方舟型号精确匹配，否则由能力表回退保守默认
    const vidCapability = vidModel ? getVideoModelCapabilities(vidModel.name) : null;
    const durationFromCapability = vidCapability
      ? Array.from({ length: Math.max(0, vidCapability.maxDuration - vidCapability.minDuration + 1) }, (_, i) => String(vidCapability.minDuration + i))
      : null;

    return {
      imageModelConfig: imgConfig,
      videoModelConfig: vidConfig,
      imageAspectRatioOptions: normalizeCapabilityOptions(imgConfig?.supportedAspectRatios, 'aspectRatio'),
      videoAspectRatioOptions: normalizeCapabilityOptions(vidConfig?.supportedAspectRatios, 'aspectRatio'),
      videoDurationOptions: durationFromCapability?.length
        ? normalizeCapabilityOptions(durationFromCapability, 'duration')
        : normalizeCapabilityOptions(vidConfig?.supportedDurations, 'duration'),
      imageResolutionOptions: normalizeCapabilityOptions(imgConfig?.supportedResolutions, 'resolution'),
      videoResolutionOptions: vidCapability?.resolutions?.length
        ? vidCapability.resolutions.map((v) => ({ value: v, label: v }))
        : [
            { value: '480p', label: '480p' },
            { value: '720p', label: '720p' },
            { value: '1080p', label: '1080p' }
          ],
    };
  }, [models, currentImageModel, currentVideoModel]);

  // 自动设置模型默认值（合并为一个 useEffect）
  useEffect(() => {
    // 多模态模型默认值
    if (!currentMultimodalModel && models.length > 0) {
      const firstMultimodal = models.find(m => (m.type || m.category)?.toUpperCase() === 'MULTIMODAL');
      if (firstMultimodal) setCurrentMultimodalModel(firstMultimodal.name);
    }

    // 图片比例/分辨率默认值
    // 优先使用工程设置（含设置页·工程配置的本地文档），不存在时才使用模型默认值
    if (effectiveProjectSettings?.imageAspectRatio) {
      // 工程有设置，直接使用
      setImageAspectRatio(effectiveProjectSettings.imageAspectRatio);
    } else {
      // 没有设置，使用模型的第一个选项
      if (imageAspectRatioOptions.length === 0) setImageAspectRatio('');
      else setImageAspectRatio(current => imageAspectRatioOptions.some(o => o.value === current) ? current : imageAspectRatioOptions[0].value);
    }
    if (effectiveProjectSettings?.imageResolution) {
      setImageResolution(effectiveProjectSettings.imageResolution);
    } else {
      if (imageResolutionOptions.length === 0) setImageResolution('');
      else setImageResolution(current => imageResolutionOptions.some(o => o.value === current) ? current : imageResolutionOptions[0].value);
    }

    // 视频比例/时长默认值
    if (effectiveProjectSettings?.videoAspectRatio) {
      setVideoAspectRatio(effectiveProjectSettings.videoAspectRatio);
    } else {
      if (videoAspectRatioOptions.length === 0) setVideoAspectRatio('');
      else setVideoAspectRatio(current => videoAspectRatioOptions.some(o => o.value === current) ? current : videoAspectRatioOptions[0].value);
    }
    if (videoDurationOptions.length === 0) { setVideoDuration(null); }
    else {
      setVideoDuration(current => {
        const currentValue = current === null ? '' : String(current);
        const matched = videoDurationOptions.find(o => o.value === currentValue);
        return matched ? Number(matched.value) : Number(videoDurationOptions[0].value);
      });
    }

    // 视频分辨率默认值：优先工程设置，但须在当前模型支持列表内，否则回退首项
    if (videoResolutionOptions.length === 0) {
      setVideoResolution('');
    } else if (effectiveProjectSettings?.videoResolution && videoResolutionOptions.some(o => o.value === effectiveProjectSettings.videoResolution)) {
      setVideoResolution(effectiveProjectSettings.videoResolution);
    } else {
      setVideoResolution(current => videoResolutionOptions.some(o => o.value === current) ? current : videoResolutionOptions[0].value);
    }
  }, [models, currentMultimodalModel, imageAspectRatioOptions, imageResolutionOptions, videoAspectRatioOptions, videoDurationOptions, videoResolutionOptions, effectiveProjectSettings]);

  // ===== 分镜管理 =====
  const {
    scenes, setScenes, selectedScene, setSelectedScene, isLoading,
    loadStoryboards, refresh: refreshScenes,
    addScene, insertScene, deleteScene,
    updateDescription, updateBaseDescription, updateVideoPrompt,
    updateFirstFramePrompt, updateLastFramePrompt,
    updateDialogues, updateVoiceover,
    moveScene, reorderScenes,
    updateCharactersAndLocation, updateProps, updateShotType,
    updateCharacterStates, updateDuration
  } = useSceneManager(currentScriptId, currentProjectId, currentEpisode);

  // ===== 自动分镜 =====
  const autoStoryboard = useAutoStoryboard({
    scriptId: currentScriptId,
    projectId: currentProjectId,
    isActive: true,
    hasExistingScenes: scenes.length > 0,
    textModel,
    onScenesGenerated: (newScenes) => {
      setScenes(newScenes);
      if (newScenes.length > 0) setSelectedScene(newScenes[0].id);
    },
    onError: (msg) => showToast(msg, 'error'),
    loadStoryboards,
    onSplitCompleted: async () => {
      // 拆分自动补齐了角色/影棚资源，重新拉取项目资源列表使「分镜引用的资源」在资源库中可见
      if (!currentProjectId) return;
      await Promise.all([
        fetchCharactersByProject(currentProjectId).then(setProjectCharacters).catch(() => {}),
        fetchScenesByProject(currentProjectId, currentScriptId || undefined).then(setProjectScenes).catch(() => {}),
      ]);
    },
    referenceScriptContent,
    referenceScriptTitle
  });

  // ===== 场景生成 =====
  const { generateImage, generateVideo, generateWithCamera, generateWithPaint, generateWithSketch, generateHdRepair, tasks, isRunning } = useSceneGeneration({
    projectId: currentProjectId,
    scriptId: currentScriptId,
    episodeNumber: currentEpisode,
    scenes, setScenes,
    imageModel: currentImageModel,
    imageAspectRatio,
    imageResolution,
    textModel,
    videoModel: currentVideoModel,
    videoAspectRatio,
    videoDuration,
    videoResolution
  });

  // ===== 批量资源生成 =====
  const batchResource = useBatchResourceGeneration({
    projectId: currentProjectId,
    scriptId: currentScriptId,
    imageModel,
    textModel,
    imageAspectRatio,
    imageResolution: imageResolution || undefined,
    onCharactersComplete: () => {
      if (currentProjectId) fetchCharactersByProject(currentProjectId).then(setProjectCharacters).catch(() => {});
    },
    onScenesComplete: () => {
      if (currentProjectId) fetchScenesByProject(currentProjectId, currentScriptId || undefined).then(setProjectScenes).catch(() => {});
    },
  });

  // ===== 加载项目资源 =====
  useEffect(() => {
    if (!currentProjectId) return;

    Promise.all([
      fetchCharactersByProject(currentProjectId)
        .then(chars => chars.map((c: any) => ({
          id: c.id, name: c.name,
          image_url: c.image_url,
          front_view_url: c.front_view_url || c.frontView_url,
          base_appearance: c.base_appearance,
          outfit_appearance: c.outfit_appearance,
          has_base_model: c.has_base_model_views ? 1 : 0,
          has_base_model_views: c.has_base_model_views ? 1 : 0,
          states_count: c.states_count || 0,
          active_state_name: c.active_state_name,
          active_state_outfit: c.active_state_outfit,
          active_state_image_url: c.active_state_image_url,
          base_front_view_url: c.base_model_image_url
        })))
        .catch(() => []),
      fetchScenesByProject(currentProjectId)
        .then(scenes => scenes.map((s: any) => ({ id: s.id, name: s.name, description: s.description })))
        .catch(() => []),
      fetch(`/api/props/project/${currentProjectId}`)
        .then(res => res.ok ? res.json() : null)
        .then(data => data?.props || [])
        .catch(() => []),
    ]).then(([chars, scenes, props]) => {
      setProjectCharacters(chars);
      setProjectScenes(scenes);
      setProjectProps(props);
    });
  }, [currentProjectId]);

  // ===== 加载剧本内容（按需加载）=====
  const loadScriptContent = useCallback(() => {
    if (!currentScriptId || !currentProjectId) {
      setScriptContent(null);
      setScriptTitle('');
      return Promise.resolve();
    }
    setIsLoadingScript(true);
    console.log('[useStoryboardCore] 开始加载剧本内容, scriptId:', currentScriptId);
    // 按 scriptId 精确读取：同一集允许多个剧本，按 episode 取会拿到错误的那本
    return fetch(`/api/scripts/${currentScriptId}`)
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        const script = data?.script;
        console.log('[useStoryboardCore] 剧本内容加载结果:', script ? { id: script.id, title: script.title, contentLength: script.content?.length } : '无剧本');
        setScriptContent(script?.content || null);
        setScriptTitle(script?.title || `第${currentEpisode}集`);
      })
      .catch((err) => { console.error('[useStoryboardCore] 加载剧本内容失败:', err); setScriptContent(null); setScriptTitle(''); })
      .finally(() => setIsLoadingScript(false));
  }, [currentScriptId, currentProjectId, currentEpisode]);

  // ===== 剧本内容自动加载 =====
  useEffect(() => {
    if (!currentScriptId || !currentProjectId) {
      setScriptContent(null);
      setScriptTitle('');
      return;
    }
    console.log('[useStoryboardCore] 触发剧本内容自动加载, scriptId:', currentScriptId, 'episode:', currentEpisode);
    loadScriptContent();
  }, [currentScriptId, currentProjectId, currentEpisode, loadScriptContent]);

  // ===== 加载项目详情 =====
  useEffect(() => {
    if (!currentProjectId) { setCurrentProject(null); return; }
    let cancelled = false;
    
    // 加载项目详情
    fetchProject(currentProjectId)
      .then(p => { if (!cancelled) setCurrentProject(p); })
      .catch(() => { if (!cancelled) setCurrentProject(null); });
    
    // 加载项目剧本列表
    fetch(`/api/scripts/project/${currentProjectId}`)
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (!cancelled && data?.scripts) {
          const formattedScripts = data.scripts.map((s: any) => ({
            id: s.id,
            episode_number: s.episode_number || 1,
            title: s.title || `第${s.episode_number || 1}集`,
            status: s.status || 'completed',
            content: s.content || undefined,
          }));
          console.log('[useStoryboardCore] 加载项目剧本列表:', formattedScripts.length, '个剧本');
          setScripts(formattedScripts);

          // 刷新后自动选中：仅当首个剧本所属集只有这一个剧本时才自动绑定；
          // 同一集存在多个剧本时保持未绑定，等用户选择或智能体提问。
          if (formattedScripts.length > 0 && !currentScriptId) {
            const firstScript = formattedScripts[0];
            const sameEpisode = formattedScripts.filter((s) => s.episode_number === firstScript.episode_number);
            if (sameEpisode.length === 1) {
              console.log('[useStoryboardCore] 自动选中唯一剧本:', firstScript.title);
              setCurrentScriptId(firstScript.id);
              setCurrentEpisode(firstScript.episode_number);
            } else {
              console.log('[useStoryboardCore] 同集存在多个剧本，暂不自动绑定，等待用户选择');
            }
          }
        }
      })
      .catch(err => {
        console.error('[useStoryboardCore] 加载剧本列表失败:', err);
      });
    
    return () => { cancelled = true; };
  }, [currentProjectId]);

  // ===== 监听批注事件 =====
  useEffect(() => {
    const handleOpenComment = (e: CustomEvent) => {
      const { storyboardId } = e.detail || {};
      if (storyboardId) { setSelectedScene(storyboardId); setIsCommentPanelOpen(true); }
    };
    window.addEventListener('open-storyboard-comment', handleOpenComment as EventListener);
    return () => window.removeEventListener('open-storyboard-comment', handleOpenComment as EventListener);
  }, []);

  // ===== 监听剧本删除/生成/修改事件 =====
  useEffect(() => {
    const handleReloadScripts = (e: CustomEvent) => {
      const { projectId: eventProjectId, episodeNumber: eventEpisodeNumber, scriptId: eventScriptId } = e.detail || {};
      // 只处理当前项目的事件（如果事件未指定projectId，也执行刷新，兼容旧代码）
      if (!eventProjectId || eventProjectId === currentProjectId) {
        console.log('[useStoryboardCore] 监听到剧本刷新事件，重新加载剧本列表');
        fetch(`/api/scripts/project/${currentProjectId}`)
          .then(res => res.ok ? res.json() : null)
          .then(data => {
            if (data?.scripts) {
              const formattedScripts = data.scripts.map((s: any) => ({
                id: s.id,
                episode_number: s.episode_number || 1,
                title: s.title || `第${s.episode_number || 1}集`,
                status: s.status || 'completed',
              }));
              console.log('[useStoryboardCore] 剧本列表已刷新:', formattedScripts.length, '个剧本');
              setScripts(formattedScripts);

              // 明确指定剧本（新建/改名/改集数）：按 id 精确选中
              if (eventScriptId) {
                const targetScript = formattedScripts.find((s: any) => s.id === Number(eventScriptId));
                if (targetScript) {
                  console.log('[useStoryboardCore] 自动选择指定剧本:', targetScript.title);
                  setCurrentScriptId(targetScript.id);
                  setCurrentEpisode(targetScript.episode_number);
                }
              } else if (eventEpisodeNumber) {
                // 按集数选择：该集只有唯一剧本时才自动绑定；同集多剧本交给用户/智能体选择
                const candidates = formattedScripts.filter((s: any) => s.episode_number === eventEpisodeNumber);
                if (candidates.length === 1) {
                  console.log('[useStoryboardCore] 自动选择新生成的剧本:', candidates[0].title);
                  setCurrentScriptId(candidates[0].id);
                  setCurrentEpisode(candidates[0].episode_number);
                }
              }

              // 如果删除的是当前剧本，清空当前剧本
              const deletedEpisode = e.detail?.episodeNumber;
              if (deletedEpisode && currentEpisode === deletedEpisode && !eventEpisodeNumber && !eventScriptId) {
                console.log('[useStoryboardCore] 删除的是当前剧本，清空选择');
                setCurrentScriptId(null);
                setScriptContent(null);
                setScriptTitle('');
              }
            }
          })
          .catch(err => {
            console.error('[useStoryboardCore] 刷新剧本列表失败:', err);
          });
      }
    };
    window.addEventListener('reload-scripts', handleReloadScripts as EventListener);
    return () => window.removeEventListener('reload-scripts', handleReloadScripts as EventListener);
  }, [currentProjectId, currentEpisode]);

  // ===== 集数切换 =====
  const handleEpisodeSelect = useCallback((script: Script | null) => {
    if (!script) { setCurrentScriptId(null); return; }
    console.log('[useStoryboardCore] 集数切换, scriptId:', script.id, 'episode:', script.episode_number);
    setCurrentScriptId(script.id);
    setCurrentEpisode(script.episode_number);
    onEpisodeChange?.(script.episode_number, script.id);
  }, [onEpisodeChange]);

  const handleStandaloneEpisodeChange = useCallback((episode: number) => {
    if (!isNaN(episode) && episode >= 1) {
      setCurrentEpisode(episode);
      setStandaloneMaxEpisode(prev => Math.max(prev, episode));
      if (currentProjectId) {
        try {
          localStorage.setItem(`nano_progress_episode_${currentProjectId}`, String(episode));
          const prevMaxRaw = localStorage.getItem(`nano_progress_max_episode_${currentProjectId}`);
          const prevMax = prevMaxRaw ? parseInt(prevMaxRaw, 10) : 0;
          if (episode > (isNaN(prevMax) ? 0 : prevMax)) {
            localStorage.setItem(`nano_progress_max_episode_${currentProjectId}`, String(episode));
          }
        } catch {}
      }
    }
  }, [currentProjectId]);

  // 恢复进度标签
  useEffect(() => {
    if (!currentProjectId || currentScriptId) return;
    try {
      const raw = localStorage.getItem(`nano_progress_episode_${currentProjectId}`);
      const maxRaw = localStorage.getItem(`nano_progress_max_episode_${currentProjectId}`);
      const cur = raw ? parseInt(raw, 10) : NaN;
      const mx = maxRaw ? parseInt(maxRaw, 10) : NaN;
      if (!isNaN(cur) && cur >= 1 && cur !== currentEpisode) setCurrentEpisode(cur);
      const baseline = !isNaN(cur) ? cur : (currentEpisode || 1);
      setStandaloneMaxEpisode(Math.max(isNaN(mx) ? 0 : mx, baseline, 1));
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProjectId, currentScriptId]);

  // ===== 批量操作 =====
  const handleBatchOptimizePrompts = useCallback(async (targetType: 'image' | 'video' = 'image') => {
    if (isOptimizingAllPrompts) { showToast('正在优化中，请稍候', 'warning'); return; }
    if (!currentProjectId) { showToast('请先选择项目', 'warning'); return; }
    if (scenes.length === 0) { showToast('没有可优化的分镜', 'warning'); return; }
    setIsOptimizingAllPrompts(true);
    try {
      const res = await fetch(`/api/storyboards/batch-optimize-prompts/${currentScriptId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ textModel, targetType })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (res.status === 409 && err.jobId) { showToast('已有提示词优化任务正在运行中', 'warning'); return; }
        throw new Error(err.message || '启动优化任务失败');
      }
      const data = await res.json();
      const typeLabel = targetType === 'video' ? '视频' : '图片';
      showToast(`${typeLabel}提示词优化任务已启动（任务ID: ${String(data.jobId || '').slice(-6) || '...'}）`, 'success');
    } catch (error) {
      showToast('批量优化失败：' + (toErrorMessage(error) || '未知错误'), 'error');
    } finally {
      setIsOptimizingAllPrompts(false);
    }
  }, [isOptimizingAllPrompts, currentProjectId, scenes.length, currentScriptId, textModel, showToast]);

  const handleBatchFrameGeneration = useCallback(async (overwrite = false) => {
    if (!currentProjectId) { showToast('请先选择项目', 'warning'); return; }
    if (!imageModel) { showToast('请先选择图片模型', 'warning'); return; }
    if (!imageAspectRatio) { showToast('当前图片模型未配置可用长宽比', 'warning'); return; }
    if (scenes.length === 0) { showToast('没有分镜可生成', 'warning'); return; }
    setIsBatchFrameSubmitting(true);
    try {
      let targetScenes = scenes.filter(s => s.id != null);
      if (!overwrite) {
        targetScenes = targetScenes.filter(s => {
          if (s.hasAction) return !(s.startFrame && s.endFrame);
          return !s.startFrame;
        });
      }
      if (targetScenes.length === 0) { showToast('所有分镜已有帧图片，无需生成', 'info'); return; }
      const sceneIds = targetScenes.map(s => s.id!);
      let validSceneIds = sceneIds;
      try {
        const validation = await batchValidateScenes(sceneIds, currentScriptId, 'frame', currentProjectId);
        validSceneIds = validation.results.filter(r => r.ready).map(r => r.sceneId);
        const skippedCount = validation.results.filter(r => !r.ready).length;
        if (skippedCount > 0) showToast(`${skippedCount} 个分镜因资源不完整被跳过`, 'warning');
      } catch (err) { console.warn('[BatchFrame] 预检失败，尝试全部生成:', err); }
      if (validSceneIds.length === 0) { showToast('所有分镜都因资源不完整被跳过', 'error'); return; }
      let startedCount = 0;
      let skippedCount = 0;
      for (const sceneId of validSceneIds) {
        const scene = scenes.find(s => s.id === sceneId);
        if (!scene) continue;
        const result = await generateImage(sceneId, scene.description || '');
        if (result.success) startedCount++;
        else { skippedCount++; console.warn(`[BatchFrame] 分镜 ${sceneId} 跳过: ${result.error}`); }
      }
      showToast(`已启动 ${startedCount} 个分镜的帧生成任务${skippedCount > 0 ? `，${skippedCount} 个跳过` : ''}`, 'info');
    } catch (error: any) {
      showToast('首尾帧批量生成失败，请稍后重试', 'error');
      console.error('首尾帧批量生成失败:', error);
    } finally {
      setIsBatchFrameSubmitting(false);
    }
  }, [currentProjectId, imageModel, imageAspectRatio, scenes, currentScriptId, generateImage, showToast]);

  const handleBatchVideoGeneration = useCallback(async (overwrite = false) => {
    if (!currentProjectId || scenes.length === 0) { showToast('请先生成分镜', 'warning'); return; }
    if (!videoModel) { showToast('请先选择视频生成模型', 'warning'); return; }
    if (!videoAspectRatio) { showToast('当前视频模型未配置可用长宽比', 'warning'); return; }
    setIsBatchVideoSubmitting(true);
    try {
      let targetScenes = scenes.filter(s => s.id != null);
      if (!overwrite) targetScenes = targetScenes.filter(s => !s.videoUrl);
      if (targetScenes.length === 0) { showToast('所有分镜已有视频，无需生成', 'info'); return; }
      const sceneIds = targetScenes.map(s => s.id!);
      let validSceneIds = sceneIds;
      try {
        const validation = await batchValidateScenes(sceneIds, currentScriptId, 'video', currentProjectId);
        validSceneIds = validation.results.filter(r => r.ready).map(r => r.sceneId);
        const skippedCount = validation.results.filter(r => !r.ready).length;
        if (skippedCount > 0) showToast(`${skippedCount} 个分镜因资源不完整被跳过`, 'warning');
      } catch (err) { console.warn('[BatchVideo] 预检失败，尝试全部生成:', err); }
      if (validSceneIds.length === 0) { showToast('所有分镜都因资源不完整被跳过', 'error'); return; }
      let startedCount = 0;
      let skippedCount = 0;
      for (const sceneId of validSceneIds) {
        const result = await generateVideo(sceneId);
        if (result.success) startedCount++;
        else { skippedCount++; console.warn(`[BatchVideo] 分镜 ${sceneId} 跳过: ${result.error}`); }
      }
      showToast(`已启动 ${startedCount} 个分镜的视频生成任务${skippedCount > 0 ? `，${skippedCount} 个跳过` : ''}`, 'info');
    } catch (error: any) {
      showToast('视频批量生成失败，请稍后重试', 'error');
      console.error('视频批量生成失败:', error);
    } finally {
      setIsBatchVideoSubmitting(false);
    }
  }, [currentProjectId, scenes, videoModel, videoAspectRatio, currentScriptId, generateVideo, showToast]);

  // ===== 导入分镜 =====
  const handleImportScenes = useCallback(async (importedScenes: any[]) => {
    if (!currentProjectId) { showToast('请先选择项目', 'warning'); return; }
    try {
      const formattedScenes = importedScenes.map((scene, index) => ({
        idx: scene.order || index + 1,
        prompt_template: scene.description || scene.prompt_template || '',
        variables_json: {
          shotType: scene.shotType || '中景',
          dialogue: scene.dialogue || '',
          duration: scene.duration || 3,
          characters: scene.characters || [],
          location: scene.location || '',
          emotion: scene.emotion || '',
          hasAction: scene.hasAction || false,
          startFrame: scene.startFrame,
          endFrame: scene.endFrame,
          cameraMovement: scene.cameraMovement,
          endState: scene.endState
        }
      }));
      // 统一存储层后，所有分镜都绑定到剧本（包括隐式剧本）。
      // 但自由分镜模式下 currentScriptId 可能为 null，此时仍使用 standalone 端点（后端会自动关联隐式剧本）
      const endpoint = currentScriptId
        ? `/api/storyboards/${currentScriptId}`
        : `/api/storyboards/project/${currentProjectId}/standalone`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: formattedScenes })
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.message || '保存失败');
      }
      showToast(`成功导入 ${formattedScenes.length} 个分镜！`, 'success');
      await refreshScenes();
    } catch (error) {
      console.error('[ImportScenes] 保存失败:', error);
      showToast('导入失败: ' + toErrorMessage(error), 'error');
    }
  }, [currentProjectId, currentScriptId, refreshScenes, showToast]);

  // ===== 新建下一集 =====
  const handleCreateNextEpisode = useCallback(async () => {
    if (!currentProjectId) { showToast('未选择项目', 'warning'); return; }
    const maxEp = scripts.reduce((m, s) => Math.max(m, s.episode_number || 0), 0);
    const nextEp = maxEp + 1;
    // 新集用集数命名；沿用上一集标题会让两集同名（服务端消歧后变成「X (2)」）
    const title = `第${nextEp}集`;
    try {
      const res = await createScriptApi({
        projectId: currentProjectId,
        title,
        content: '',
        episodeNumber: nextEp,
      } as any);
      showToast(`已添加第${nextEp}集`, 'success');
      if (res?.scriptId) {
        // 将新集添加到 scripts 数组
        const newScript: Script = {
          id: res.scriptId,
          episode_number: nextEp,
          title: title,
          status: 'completed',
        };
        setScripts(prev => [...prev, newScript]);
        setStandaloneMaxEpisode(nextEp);
        onEpisodeChange?.(nextEp, res.scriptId);
        setCurrentScriptId(res.scriptId);
        setCurrentEpisode(nextEp);
      }
    } catch (err) {
      console.error('[StoryBoard.createNextEpisode]', err);
      showToast(toErrorMessage(err) || '添加集数失败', 'error');
    }
  }, [currentProjectId, scripts, currentScriptId, onEpisodeChange, showToast]);

  // ===== 选中分镜数据 =====
  const selectedSceneData = useMemo(() => 
    scenes.find(s => s.id === selectedScene) || null, [scenes, selectedScene]);

  // 分镜级角色初始状态变种覆写
  const storyboardStates = selectedSceneData?.characterStates || {};
  const effectiveProjectCharacters = useMemo(() => {
    if (Object.keys(storyboardStates).length === 0) return projectCharacters;
    return projectCharacters.map(c => {
      const override = storyboardStates[c.id];
      if (!override) return c;
      return {
        ...c,
        active_state_name: override.stateName,
        active_state_outfit: override.stateOutfit || c.active_state_outfit,
        active_state_image_url: override.stateImage || c.active_state_image_url,
      };
    });
  }, [projectCharacters, storyboardStates]);

  // ===== 事件总线 =====
  const eventHandlers = useRef<Map<string, Set<(payload: any) => void>>>(new Map());
  const emit = useCallback((event: string, payload?: any) => {
    const handlers = eventHandlers.current.get(event);
    if (handlers) handlers.forEach(h => h(payload));
  }, []);
  const on = useCallback((event: string, handler: (payload: any) => void) => {
    if (!eventHandlers.current.has(event)) eventHandlers.current.set(event, new Set());
    eventHandlers.current.get(event)!.add(handler);
    return () => { eventHandlers.current.get(event)?.delete(handler); };
  }, []);

  // ===== 通用状态更新 =====
  const setState = useCallback(<K extends keyof StoryboardCoreState>(key: K, value: StoryboardCoreState[K]) => {
    switch (key) {
      case 'currentScriptId': setCurrentScriptId(value as number | null); break;
      case 'currentProjectId': setCurrentProjectId(value as number | null); break;
      case 'currentEpisode': setCurrentEpisode(value as number); break;
      case 'scripts': setScripts(value as Script[]); break;
      case 'isAnimaticOpen': setIsAnimaticOpen(value as boolean); break;
      case 'isCommentPanelOpen': setIsCommentPanelOpen(value as boolean); break;
      case 'isGenerateScriptOpen': setIsGenerateScriptOpen(value as boolean); break;
      case 'currentImageModel': setCurrentImageModel(value as string); break;
      case 'currentVideoModel': setCurrentVideoModel(value as string); break;
      case 'imageAspectRatio': setImageAspectRatio(value as string); break;
      case 'videoAspectRatio': setVideoAspectRatio(value as string); break;
      case 'imageResolution': setImageResolution(value as string); break;
      case 'videoResolution': setVideoResolution(value as string); break;
      case 'scriptContent': setScriptContent(value as string | null); break;
      case 'scriptTitle': setScriptTitle(value as string); break;
      case 'referenceScriptContent': setReferenceScriptContent(value as string | null); break;
      case 'referenceScriptTitle': setReferenceScriptTitle(value as string); break;
      default: break;
    }
  }, []);

  // ===== 组装核心状态 =====
  const state: StoryboardCoreState = {
    currentScriptId, currentProjectId, currentEpisode, standaloneMaxEpisode,
    currentProject, scripts,
    currentImageModel, currentVideoModel, currentMultimodalModel, textModel, models,
    imageAspectRatio, videoAspectRatio, videoDuration, imageResolution, videoResolution,
    projectCharacters: effectiveProjectCharacters, projectScenes, projectProps,
    scriptContent, scriptTitle, isLoadingScript,
    referenceScriptContent, referenceScriptTitle,
    isOptimizingAllPrompts, isAnimaticOpen, isCommentPanelOpen, isGenerateScriptOpen,
    isBatchFrameSubmitting, isBatchVideoSubmitting,
  };

  // ===== 组装操作接口 =====
  const sceneActions: SceneActions = {
    addScene, insertScene, deleteScene, moveScene, reorderScenes,
    updateDescription, updateBaseDescription, updateVideoPrompt,
    updateFirstFramePrompt, updateLastFramePrompt,
    updateDialogues, updateVoiceover,
    updateCharactersAndLocation, updateProps, updateShotType,
    updateCharacterStates, updateDuration,
    updateScene: async (id, updates) => {
      setScenes(prev => prev.map(s => s.id === id ? { ...s, ...updates } : s));
      if (updates.shotType !== undefined) await updateShotType(id, updates.shotType);
      // 持久化 hasAction 到后端 variables_json
      if (updates.hasAction !== undefined) {
        try {
          await fetch(`/api/storyboards/${id}/content`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hasAction: updates.hasAction })
          });
        } catch (err) {
          console.error('[updateScene] 持久化 hasAction 失败:', err);
        }
      }
      return true;
    },
    refreshScenes, loadStoryboards,
  };

  const generationActions: GenerationActions = {
    generateImage, generateVideo, generateWithCamera, generateWithPaint, generateWithSketch, generateHdRepair,
    handleBatchFrameGeneration, handleBatchVideoGeneration, handleBatchOptimizePrompts,
  };

  const resourceActions: ResourceActions = {
    fetchProjectCharacters: async () => {
      if (currentProjectId) fetchCharactersByProject(currentProjectId).then(setProjectCharacters).catch(() => {});
    },
    fetchProjectScenes: async () => {
      if (currentProjectId) fetchScenesByProject(currentProjectId, currentScriptId || undefined).then(setProjectScenes).catch(() => {});
    },
    fetchProjectProps: async () => {
      if (!currentProjectId) return;
      fetch(`/api/props/project/${currentProjectId}`)
        .then(res => res.ok ? res.json() : null)
        .then(data => setProjectProps(data?.props || []))
        .catch(() => setProjectProps([]));
    },
    createCharacter: (data) => createCharacter(data),
    updateCharacter: (id, fields) => updateCharacter(id, fields),
    deleteCharacter: (id) => deleteCharacter(id, currentProjectId),
    createLocation: (data) => createSceneAsset(data),
    updateLocation: (id, fields) => updateSceneAsset(id, fields),
    deleteLocation: (id) => deleteSceneAsset(id),
  };

  return {
    // 状态
    state,
    scenes,
    setScenes,
    selectedScene,
    setSelectedScene,
    selectedSceneData,
    isLoading,

    // 操作
    sceneActions,
    generationActions,
    resourceActions,

    // 集数
    handleEpisodeSelect,
    handleStandaloneEpisodeChange,
    handleCreateNextEpisode,
    handleImportScenes,

    // 事件
    emit,
    on,

    // 状态更新
    setState,

    // AI 助手面板控制
    isAssistantOpen, toggleAssistant, openAssistant,
    leftPanelOpen, rightPanelOpen,
    openLeftPanel, closeLeftPanel, closeRightPanel,

    // 自动分镜
    autoStoryboard,

    // 任务
    tasks,
    isRunning,

    // 工具
    showToast,

    // 原始数据（供骨架使用）
    projectCharacters: effectiveProjectCharacters,
    projectScenes,
    projectProps,
    storyboardStates,
    currentProject,
    scripts,

    // 按需加载
    loadScriptContent,
  };
}
