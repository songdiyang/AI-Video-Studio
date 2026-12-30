/**
 * StoryBoard → AI 助手全局侧边栏 桥接
 * ──────────────────────────────────────────────────────────────
 * 原 AIAssistantPlugin 在工作台右侧内联渲染 AI 面板；
 * 现在 AI 助手统一为 Layout 层的全局右侧停靠侧边栏（AIAssistantSidePanel），
 * 本 Hook 负责把工作台的分镜数据 / 资源清单 / 动作处理器注册到
 * AIAssistantContext，供全局侧边栏消费。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAIAssistantWorkbenchContext, AIAssistantAction, AIAssistantFrameContext, AIAssistantSceneSummary, AIAssistantStudioSummary } from '../../../../contexts/AIAssistantContext';
import { createScript as createScriptApi, deleteScript as deleteScriptApi, updateScript as updateScriptApi } from '../../../../services/scripts';
import { applyScriptEdits } from '../../../../services/scriptPartialEdit';
import { fetchCharacterStates, createCharacterState, updateCharacterState, deleteCharacterState, createProp, updateProp, deleteProp, generatePropImage } from '../../../../services/assets';
import { startBaseModelGeneration } from '../../../../services/characterBaseModel';
import { generatePropViews } from '../../../../services/costumes';
import { updateProject as updateProjectApi } from '../../../../services/projects';
import { registerLongTask } from '../../../../services/longTasks';
import { listStudios, createStudio, updateStudio, deleteStudio, generateStudioNineGrid } from '../../../../services/studios';
import { probeMediaBatch, formatBytes, formatResolution, MediaKind } from '../../../../services/mediaInfo';
import { normalizeSceneDialogues } from '../../../../services/sceneDialogues';
import {
  loadProjectGenerationSettings,
  saveProjectGenerationSettings,
  findArtStylePreset,
  ART_STYLE_PRESETS,
  setTempArtStyle,
  clearTempArtStyle,
  loadEffectiveWriter,
  setTempWriter,
  clearTempWriter,
  type ProjectGenerationSettings,
} from '../../../../services/projectSettings';
import {
  WRITER_PRESETS,
  findWriterPreset,
} from '../../../../services/writerStyle';
import { castWriterForScript } from '../../../../services/scripts';
import {
  addMemory,
  deleteMemory,
  deleteMemoriesByKeyword,
  listMemories,
  loadMemoryFlags,
  type MemoryScope,
  type MemoryImportance,
} from '../../../../services/agentMemory';
import { toErrorMessage } from '../../../../utils/errorMessage';
import { actionOk, actionFail } from '../../../../services/agentActionOutcome';

/**
 * 读取工程真实分镜 id 清单；未选工程或回读失败时返回 null。
 * 删除/插入后的核验都基于它，避免两个动作各自拼一份 fetch。
 */
async function readProjectSceneIds(projectId: unknown): Promise<number[] | null> {
  const pid = Number(projectId);
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    const res = await fetch(`/api/storyboards/project/${pid}`);
    if (!res.ok) return null;
    const data = await res.json().catch(() => null as any);
    const list: any[] = Array.isArray(data?.scenes) ? data.scenes : [];
    return list.map((s) => Number(s?.id)).filter((n) => Number.isFinite(n));
  } catch {
    return null;
  }
}

/**
 * 删除分镜后的回读核验。
 * DELETE 返回 2xx 不代表目标真的从工程文档消失：本地离线路由、并发写回
 * 都可能造成「假成功」。skipped 表示无法核验（未选工程 / 本地临时分镜 /
 * 回读失败），此时不判失败，只在回执里注明。
 */
async function verifySceneDeleted(projectId: unknown, sceneId: number) {
  // 本地临时分镜（Date.now() 生成）从不进入工程文档，回读必然找不到，不能据此判失败
  if (sceneId > 1_000_000_000) {
    return { status: 'skipped' as const, sceneIds: null as number[] | null };
  }
  const sceneIds = await readProjectSceneIds(projectId);
  if (!sceneIds) {
    return { status: 'skipped' as const, sceneIds: null as number[] | null };
  }
  return {
    status: sceneIds.includes(sceneId) ? ('still-there' as const) : ('removed' as const),
    sceneIds,
  };
}

export interface StoryboardAIAssistantBridgeParams {
  state: any;
  scenes: any[];
  selectedScene: number | null;
  sceneActions: any;
  generationActions: any;
  resourceActions: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setState: (...args: any[]) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  showToast: (...args: any[]) => void;
  autoStoryboard: any;
}

export function useStoryboardAIAssistantBridge(params: StoryboardAIAssistantBridgeParams) {
  const {
    state,
    scenes,
    selectedScene,
    sceneActions,
    generationActions,
    resourceActions,
    setState,
    showToast,
    autoStoryboard,
  } = params;

  const selectedSceneData = scenes.find((s) => s.id === selectedScene);

  // ===== 场景库（Studio）清单：与资源面板的「场景」页保持同一数据源 =====
  const [studios, setStudios] = useState<AIAssistantStudioSummary[]>([]);
  const projectId = state.currentProjectId as number | null;

  const loadStudios = useCallback(async () => {
    if (!projectId) {
      setStudios([]);
      return;
    }
    try {
      const [list, envPayload] = await Promise.all([
        listStudios(projectId),
        fetch(`/api/environments?projectId=${projectId}`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);
      const envById = new Map<number, any>();
      for (const e of (envPayload?.environments || [])) envById.set(Number(e?.id), e);
      setStudios(list.map((s: any) => {
        const links = Array.isArray(s.environment_ids) ? s.environment_ids : [];
        const envImages = links
          .map((l: any) => envById.get(Number(l?.environment_id)))
          .filter(Boolean)
          .map((e: any) => ({ id: Number(e.id), name: String(e.name || '环境'), image_url: e.image_url || undefined }));
        const primaryEnv = envImages[0] || envById.get(Number(s.environment_id));
        return {
          id: s.id,
          name: s.name,
          description: s.description ?? undefined,
          cover_image_url: s.cover_image_url ?? undefined,
          environment_name: primaryEnv?.name ?? undefined,
          building_names: (Array.isArray(s.buildings) ? s.buildings : [])
            .map((b: any) => (typeof b === 'string' ? b : b?.name))
            .filter((n: any): n is string => !!n),
          scene_count: s.scene_count,
          element_count: s.element_count,
          nine_grid_image_url: s.nine_grid_image_url ?? undefined,
          nine_grid_tiles: Array.isArray(s.nine_grid_tiles) ? s.nine_grid_tiles : undefined,
          scene_image_url: s.scene_image_url ?? undefined,
          environment_images: envImages,
        };
      }));
    } catch {
      setStudios([]);
    }
  }, [projectId]);

  useEffect(() => { loadStudios(); }, [loadStudios]);

  // ===== AI action 处理器（与原 AIAssistantPlugin 行为一致） =====
  const handleAction: AIAssistantAction = (action, actionParams?: any, onProgress?: (label: string) => void) => {
    if (action === 're-open-drawer') {
      // AI 助手即全局侧边栏，无需重新打开
      return;
    }

    const sceneIdFrom = (p: any) => Number(p?.sceneId || selectedSceneData?.id);
    // AI 发起的任务统一在对话步骤流/结果消息中反馈，不再弹全局成功 toast
    const toastOk = (_m: string) => {};
    const toastErr = (prefix: string) => (e: any) => showToast(prefix + ': ' + (e?.message || e), 'error');
    const fail = (prefix: string) => (e: any) => {
      const msg = e?.message || String(e);
      return { success: false, error: msg || prefix };
    };
    const notifyLibraryChanged = (type: 'characters' | 'studios' | 'props') => {
      window.dispatchEvent(new CustomEvent('resource-library-changed', { detail: { type } }));
    };
    const ensureProject = () => {
      if (!state.currentProjectId) { showToast('未选择项目', 'warning'); return false; }
      return true;
    };
    // 生成前门禁：工程未锁定美术风格时拒绝出图/出视频，
    // 让 agent 回到「结合剧本先问风格 → update_project_settings 写回」的流程，防止画风漂移
    const ensureArtStyleLocked = (): Promise<{ success: false; error: string } | null> => {
      const projectId = state.currentProjectId;
      if (!projectId) return Promise.resolve(null);
      return loadProjectGenerationSettings(projectId).then((settings) =>
        settings.artStylePrompt?.trim()
          ? null
          : {
              success: false as const,
              error:
                '当前工程尚未锁定美术风格。请先用 ask 结合剧本题材向用户确认风格（给出 2-3 个候选与适配理由），' +
                '收到答复后用 update_project_settings 写入 artStyle 与 artStylePrompt，再重新执行生成。',
            },
      );
    };

    // 分镜：生成与质检
    if (action === 'generate_frame') {
      const sceneId = sceneIdFrom(actionParams);
      if (!sceneId) { showToast('请先选择分镜', 'warning'); return actionFail('缺少 sceneId，未生成任何图片'); }
      const target = scenes.find((s) => s.id === sceneId);
      const prompt = actionParams?.prompt || target?.description || selectedSceneData?.description || '';
      // 返回 Promise：把 { success, jobId, error } 回传给对话栏，用于挂后台任务进度卡片
      return ensureArtStyleLocked().then((blocked) => {
        if (blocked) return blocked;
        return generationActions.generateImage(sceneId, prompt)
          .then((result: any) => {
            if (!result.success) showToast(result.error || '生成分镜图失败', 'error');
            return result;
          })
          .catch((err: any) => {
            showToast('生成分镜图失败: ' + (err?.message || err), 'error');
            return { success: false, error: err?.message || String(err) };
          });
      });
    } else if (action === 'generate_video') {
      const sceneId = sceneIdFrom(actionParams);
      if (!sceneId) { showToast('请先选择分镜', 'warning'); return actionFail('缺少 sceneId，未生成任何视频'); }
      return ensureArtStyleLocked().then((blocked) => {
        if (blocked) return blocked;
        return generationActions.generateVideo(sceneId)
          .then((result: any) => {
            if (!result.success) showToast(result.error || '生成视频失败', 'error');
            return result;
          })
          .catch((err: any) => {
            showToast('生成视频失败: ' + (err?.message || err), 'error');
            return { success: false, error: err?.message || String(err) };
          });
      });
    } else if (action === 'auto_storyboard') {
      // AI 自动触发时直接执行，不弹确认框。
      // 前置条件：必须已有绑定剧本。否则不得谎称「已启动」——抛错让 agent 循环感知失败，
      // 由模型改用 ask 先询问用户故事需求、再 generate_script、最后 auto_storyboard。
      if (!state.currentScriptId) {
        // 工程里已有剧本但未绑定（同一集可能存在多个）：列出候选让用户选择，不得自行挑一本
        return (async () => {
          let candidates: any[] = Array.isArray(state.scripts) ? state.scripts : [];
          try {
            const res = await fetch(`/api/scripts/project/${state.currentProjectId}`);
            if (res.ok) {
              const data = await res.json();
              if (Array.isArray(data.scripts)) candidates = data.scripts;
            }
          } catch {
            // 读盘失败时退回客户端缓存
          }
          if (candidates.length > 0) {
            const list = candidates
              .map((sc: any) => `第${sc.episode_number || 1}集《${sc.title || '未命名'}》(ID:${sc.id})`)
              .join('；');
            throw new Error(
              `当前没有绑定用于拆分的剧本。工程里现有剧本：${list}。` +
              '请用 ask 列出候选让用户选择要拆分哪一个，收到回答后先 bind_script（带 scriptId）绑定，再执行 auto_storyboard。',
            );
          }
          throw new Error('当前没有绑定剧本，无法拆分分镜。请先用 ask 询问用户想要一个什么样的故事，收到回答后用 generate_script 生成剧本，再执行 auto_storyboard。');
        })();
      }
      // 使用 startGeneration 直接启动，避免 handleAutoGenerateClick 弹窗。
      // 返回 Promise：本地离线端会同步完成拆分并落库后再 resolve，
      // 供 AI 助手 agent 循环 await，避免「未真正完成就宣称完成」。
      onProgress?.('已校验剧本绑定，正在读取剧本正文…');
      const startGeneration = autoStoryboard.startGeneration;
      if (!startGeneration) {
        // 不得静默回落到会弹工作台确认框的 handleAutoGenerateClick：它返回 undefined，
        // agent 循环拿不到任何执行凭证，用户只看到「执行完成」却没有回执。
        throw new Error('分镜工作台未提供拆分能力（startGeneration），请在分镜工作台手动点击「智能拆分」。');
      }
      let splitCount: number | undefined;
      // 拆分是否真正走完（端点返回 count 缺省时也置真，由 agent 循环回读工程核验真实分镜数）
      let splitDone = false;
      // 前置校验失败（无剧本/已有任务）时 startGeneration 只回调不抛错，需在此拦下，避免误报完成
      let splitError: string | undefined;
      // 台词校验结论（拆了多句、哪些没说话人），需一并回喂智能体，否则它只能盲猜台词归属
      let splitDialogueNote: string | undefined;
      return Promise.resolve(startGeneration(state.textModel, true, false, {
        conflictStrategy: 'skip',
        referenceScriptContent: state.scriptContent || undefined,
        referenceScriptTitle: state.currentProject?.name || undefined,
        // 拆分关键阶段回报到对话栏步骤
        onSplitProgress: (label: string) => onProgress?.(label),
        onSplitDone: (count?: number, dialogueNote?: string) => {
          splitDone = true;
          splitCount = count;
          splitDialogueNote = dialogueNote;
          onProgress?.(count != null ? `拆分完成，写入 ${count} 个分镜` : '拆分完成，已同步分镜列表');
          if (dialogueNote) onProgress?.(dialogueNote);
        },
        onSplitError: (msg: string) => {
          splitError = msg;
          onProgress?.(`拆分失败：${msg}`);
        },
      })).then(() => {
        if (splitError) throw new Error(splitError);
        if (!splitDone) {
          throw new Error('拆分没有真正启动或未完成落库（可能被其它分镜任务占用，或已转交后台工作流），请读取分镜清单确认后再回复用户。');
        }
        // 拆分时会自动沉淀重复出现的道具，刷新资源面板「道具」页与 AI 上下文
        resourceActions.fetchProjectProps?.();
        notifyLibraryChanged('props');
        return { sceneCount: splitCount ?? 0, dialogueNote: splitDialogueNote };
      });
    } else if (action === 'optimize_prompt' || action === 'upload_material') {
      // 这两个动作只能在分镜卡片上由用户手动操作。返回失败回执而不是 undefined：
      // 否则 agent 循环会把「没执行」当成「无凭证」，继续重复规划同一动作。
      const msg = `「${action === 'optimize_prompt' ? '优化提示词' : '上传素材'}」只能在分镜卡片上手动操作，系统没有执行该动作`;
      showToast(`请在分镜卡片上手动${action === 'optimize_prompt' ? '触发提示词优化' : '上传素材'}`, 'info');
      return actionFail(msg);
    }
    // 分镜 CRUD
    else if (action === 'insert_scene') {
      const atIndex = typeof actionParams?.atIndex === 'number' ? actionParams.atIndex : scenes.length;
      return Promise.resolve(sceneActions.insertScene(Math.max(0, Math.min(atIndex, scenes.length))))
        .then(async () => {
          // 插入后回读权威清单：给 agent 一个可核验的凭证，避免「插了但没人看见」的死循环
          await Promise.resolve(sceneActions.refreshScenes?.()).catch(() => undefined);
          const sceneIds = await readProjectSceneIds(state.currentProjectId);
          const countNote = sceneIds ? `，工程内现有 ${sceneIds.length} 个分镜` : '（未做回读核验）';
          toastOk(`已在位置 ${atIndex + 1} 插入新分镜`);
          return actionOk(`已在位置 ${atIndex + 1} 插入新分镜${countNote}`, {
            atIndex,
            sceneCount: sceneIds?.length,
            verified: !!sceneIds,
          });
        })
        .catch((e: any) => {
          const msg = toErrorMessage(e) || '插入分镜失败';
          showToast(msg, 'error');
          return actionFail(msg);
        });
    } else if (action === 'delete_scene') {
      const sceneId = sceneIdFrom(actionParams);
      if (!sceneId) return actionFail('缺少 sceneId，未删除任何分镜');
      return Promise.resolve(sceneActions.deleteScene(sceneId))
        .then(async (ok: boolean) => {
          if (ok === false) {
            // 落到这里说明工程文档没写成功：不能回 success，否则模型会以为已删
            const msg = `删除分镜 #${sceneId} 失败：工程文档未落盘，分镜列表未变更`;
            showToast(msg, 'error');
            return actionFail(msg);
          }
          // 先刷新权威列表，再回读工程文档确认目标 id 真的消失
          await Promise.resolve(sceneActions.refreshScenes?.()).catch(() => undefined);
          const check = await verifySceneDeleted(state.currentProjectId, sceneId);
          if (check.status === 'still-there') {
            const msg = `删除分镜 #${sceneId} 未生效：回读工程文档后该分镜仍然存在`;
            showToast(msg, 'error');
            return actionFail(msg);
          }
          const remainNote = check.sceneIds ? `，工程内现有 ${check.sceneIds.length} 个分镜` : '';
          const skipNote = check.status === 'skipped' ? '（未做回读核验）' : '';
          return actionOk(`已删除分镜 #${sceneId}${remainNote}${skipNote}`, {
            sceneId,
            removed: true,
            remainingScenes: check.sceneIds?.length,
            verified: check.status === 'removed',
          });
        })
        .catch((e: any) => {
          const msg = toErrorMessage(e) || '删除分镜失败';
          showToast(msg, 'error');
          return actionFail(msg);
        });
    } else if (action === 'update_scene') {
      const sceneId = sceneIdFrom(actionParams);
      const field = String(actionParams?.field || '');
      const rawValue = actionParams?.value;
      if (!sceneId || !field) return actionFail('缺少 sceneId 或 field，未做任何修改');
      let task: Promise<unknown>;
      let label = field;
      if (field === 'voiceover') {
        task = Promise.resolve(sceneActions.updateVoiceover(sceneId, String(rawValue ?? '')));
      } else if (field === 'duration') {
        const d = Number(rawValue);
        if (!Number.isFinite(d) || d <= 0) return actionFail('duration 必须为正数秒，未做任何修改');
        task = Promise.resolve(sceneActions.updateDuration(sceneId, d));
        label = `时长 ${d}s`;
      } else {
        const fieldMap: Record<string, (id: number, v: string) => any> = {
          description: sceneActions.updateDescription,
          base_description: sceneActions.updateBaseDescription,
          first_frame_prompt: sceneActions.updateFirstFramePrompt,
          last_frame_prompt: sceneActions.updateLastFramePrompt,
          video_prompt: sceneActions.updateVideoPrompt,
        };
        const fn = fieldMap[field];
        if (!fn) return actionFail(`不支持的字段 ${field}，未做任何修改`);
        task = Promise.resolve(fn(sceneId, String(rawValue ?? '')));
      }
      return task
        .then((ok: any) => {
          if (ok === false) {
            const msg = `更新分镜 #${sceneId} 的 ${field} 失败：工程文档未落盘`;
            showToast(msg, 'error');
            return actionFail(msg);
          }
          return actionOk(`已更新分镜 #${sceneId} 的 ${label}`, { sceneId, field });
        })
        .catch((e: any) => {
          const msg = toErrorMessage(e) || `更新分镜 #${sceneId} 的 ${field} 失败`;
          showToast(msg, 'error');
          return actionFail(msg);
        });
    } else if (action === 'update_scene_dialogues') {
      const sceneId = sceneIdFrom(actionParams);
      if (!sceneId) { showToast('缺少 sceneId', 'warning'); return actionFail('缺少 sceneId，未做任何修改'); }
      const raw = actionParams?.dialogues;
      // 智能体写的台词必须走与拆分阶段同一套校验：一行一个说话人、说话人落在出场角色里。
      // 少了这一步，模型把两个人的话写进同一行会原样落库，视频里开口的人跟着错。
      const target = scenes.find((s: any) => Number(s?.id) === Number(sceneId));
      const cast = (Array.isArray(target?.characters) ? target.characters : [])
        .map((c: any) => String(typeof c === 'string' ? c : (c?.name ?? '')).trim())
        .filter(Boolean);
      const { lines, check } = normalizeSceneDialogues(
        Array.isArray(raw) ? { dialogues: raw } : { dialogue: String(raw ?? '') },
        cast,
      );
      if (!lines.length) { showToast('没有可保存的台词', 'warning'); return actionFail('dialogues 为空或全是空行，未做任何修改'); }
      return Promise.resolve(sceneActions.updateDialogues(sceneId, lines as any)).then((ok: any) => {
        if (ok === false) {
          showToast('更新对白失败', 'error');
          return actionFail('更新对白失败：工程文档未落盘');
        }
        toastOk('对白已更新');
        const notes: string[] = [`已按说话人拆成 ${lines.length} 行`];
        if (check.missing > 0) notes.push(`${check.missing} 行未识别出说话人，需用户确认`);
        if (check.unknown.length) notes.push(`${check.unknown.join('、')} 不在该镜头的出场角色里`);
        // 回报校验结论：否则 agent 会以为写进去了，实际台词归属仍有问题
        return actionOk(`分镜 #${sceneId} 对白已更新：${notes.join('；')}`, {
          sceneId,
          lines: lines.length,
          dialogueNote: notes.join('；'),
        });
      });
    } else if (action === 'update_scene_characters_location') {
      const sceneId = sceneIdFrom(actionParams);
      if (!sceneId) return actionFail('缺少 sceneId，未做任何修改');
      const characters: string[] = Array.isArray(actionParams?.characters) ? actionParams.characters.map(String) : [];
      const location: string = String(actionParams?.location || '');
      const characterIds: number[] | undefined = Array.isArray(actionParams?.characterIds) ? actionParams.characterIds.map(Number) : undefined;
      const locationId: number | undefined = actionParams?.locationId != null ? Number(actionParams.locationId) : undefined;
      return Promise.resolve(sceneActions.updateCharactersAndLocation(sceneId, characters, location, characterIds, locationId))
        .then((ok: any) => {
          if (ok === false) {
            const msg = `更新分镜 #${sceneId} 的角色/影棚绑定失败：工程文档未落盘`;
            showToast(msg, 'error');
            return actionFail(msg);
          }
          return actionOk(
            `分镜 #${sceneId} 角色/影棚绑定已更新：角色 ${characters.length ? characters.join('、') : '（已清空）'}，影棚 ${location || '（未指定）'}`,
            { sceneId, characters, location },
          );
        })
        .catch((e: any) => {
          const msg = toErrorMessage(e) || '更新角色/影棚绑定失败';
          showToast(msg, 'error');
          return actionFail(msg);
        });
    } else if (action === 'update_scene_props') {
      const sceneId = sceneIdFrom(actionParams);
      if (!sceneId) return { success: false, error: '缺少 sceneId' };
      // 道具按名称绑定（与资源面板「道具」页同一套名称），需与 scene.props 的存储形态一致
      const props: string[] = Array.isArray(actionParams?.props)
        ? actionParams.props.map((v: any) => String(v).trim()).filter(Boolean)
        : [];
      let unique = Array.from(new Set(props));
      // 道具库有清单时校验名称：防止模型臆造道具名写入悬空引用
      const knownProps: string[] = (Array.isArray(state.projectProps) ? state.projectProps : [])
        .map((p: any) => String(p?.name || '').trim())
        .filter((n: string) => !!n);
      if (knownProps.length > 0) {
        const byLower = new Map(knownProps.map((n) => [n.toLowerCase(), n]));
        const unknown = unique.filter((n) => !byLower.has(n.toLowerCase()));
        if (unknown.length > 0) {
          return actionFail(
            `道具库中没有这些道具：${unknown.join('、')}，未修改分镜 #${sceneId}。` +
            `请使用【项目道具库】里的准确名称，或先 create_prop 入库。现有道具：${knownProps.join('、')}`,
          );
        }
        unique = unique.map((n) => byLower.get(n.toLowerCase())!);
      }
      return Promise.resolve(sceneActions.updateProps(sceneId, unique))
        .then(() => `分镜 #${sceneId} 道具已更新：${unique.length ? unique.join('、') : '（已清空）'}`)
        .catch(fail('更新分镜道具失败'));
    } else if (action === 'move_scene') {
      const sceneId = sceneIdFrom(actionParams);
      const direction = actionParams?.direction === 'down' ? 'down' : 'up';
      if (!sceneId) { showToast('缺少 sceneId', 'warning'); return actionFail('缺少 sceneId，未做任何修改'); }
      sceneActions.moveScene(sceneId, direction as 'up' | 'down');
      toastOk(`已${direction === 'up' ? '上移' : '下移'}分镜`);
      return actionOk(`分镜 #${sceneId} 已${direction === 'up' ? '上移' : '下移'}一步`, { sceneId, direction });
    } else if (action === 'reorder_scenes') {
      const ids: number[] = Array.isArray(actionParams?.sceneIds) ? actionParams.sceneIds.map(Number) : [];
      if (ids.length === 0) { showToast('sceneIds 为空', 'warning'); return actionFail('sceneIds 为空，未做任何修改'); }
      const byId = new Map(scenes.map((s) => [s.id, s]));
      const reordered = ids.map((id) => byId.get(id)).filter(Boolean) as typeof scenes;
      if (reordered.length !== scenes.length) { showToast('sceneIds 与当前分镜不匹配', 'warning'); return actionFail('sceneIds 与当前分镜不匹配（必须覆盖全部分镜），未做任何修改'); }
      sceneActions.reorderScenes(reordered);
      toastOk('分镜顺序已更新');
      return actionOk(`已按给定顺序重排 ${reordered.length} 个分镜`, { count: reordered.length });
    }
    // 角色 CRUD（资源库）
    else if (action === 'create_character') {
      if (!ensureProject()) return actionFail('未选择项目，未执行任何修改');
      const payload: Record<string, unknown> = {
        project_id: state.currentProjectId!,
        name: String(actionParams?.name || '新角色').trim() || '新角色',
        description: actionParams?.description,
        appearance: actionParams?.appearance,
        base_appearance: actionParams?.base_appearance,
        outfit_appearance: actionParams?.outfit_appearance,
        personality: actionParams?.personality,
        gender: actionParams?.gender,
        tags: actionParams?.tags,
      };
      Object.keys(payload).forEach((k) => { if (payload[k] === undefined) delete payload[k]; });
      return resourceActions.createCharacter(payload)
        .then((c: any) => {
          toastOk(`已创建角色「${c.name}」（ID:${c.id}）`);
          resourceActions.fetchProjectCharacters();
          notifyLibraryChanged('characters');
          return `已创建角色「${c.name}」（ID:${c.id}）`;
        })
        .catch(fail('创建角色失败'));
    } else if (action === 'update_character') {
      const id = Number(actionParams?.characterId);
      if (!id) return { success: false, error: '缺少 characterId' };
      return resourceActions.updateCharacter(id, actionParams?.fields || {})
        .then(() => {
          toastOk(`角色 #${id} 已更新`);
          resourceActions.fetchProjectCharacters();
          notifyLibraryChanged('characters');
          return `角色 #${id} 已更新`;
        })
        .catch(fail('更新角色失败'));
    } else if (action === 'create_character_state') {
      const cid = Number(actionParams?.characterId);
      if (!cid) return { success: false, error: '缺少 characterId' };
      if (!state.currentProjectId) return { success: false, error: '未选择项目' };
      return (async () => {
        try {
          // 拍戏流程硬约束：初始状态三视图是基础网格，未完成前不允许初始状态变种。
          const states = await fetchCharacterStates(cid);
          const base = states.find((s: any) => s.is_base_model);
          if (!(base?.front_view_url && base?.side_view_url && base?.back_view_url)) {
            return { success: false, error: '初始状态三视图未完成：请先生成初始状态三视图，再创建初始状态变种。' };
          }
          const created = await createCharacterState(cid, {
            project_id: state.currentProjectId,
            name: String(actionParams?.name || '新初始状态变种'),
            description: actionParams?.description || '',
            appearance: actionParams?.appearance || base.appearance || '',
            personality: actionParams?.personality || base.personality || '',
            state_category: actionParams?.state_category || 'daily',
            outfit: actionParams?.outfit || '',
            age_stage: actionParams?.age_stage || '',
            hairstyle: actionParams?.hairstyle || '',
            accessories: actionParams?.accessories || '',
            body_elements: actionParams?.body_elements || '',
            held_props: actionParams?.held_props || '',
            costume_id: actionParams?.costume_id ?? null,
            tags: actionParams?.tags || '[]',
            // 快捷参数与用户自定义属性变量一并入库，出图时由 buildStatePrompts 拼装
            expression: actionParams?.expression || '',
            pose: actionParams?.pose || '',
            lighting: actionParams?.lighting || '',
            time_of_day: actionParams?.time_of_day || '',
            weather: actionParams?.weather || '',
            prompt_extra: actionParams?.prompt_extra || '',
            custom_attributes: actionParams?.custom_attributes || [],
          } as any);
          toastOk(`已创建初始状态变种「${created.name}」`);
          resourceActions.fetchProjectCharacters?.();
          notifyLibraryChanged('characters');
          return `已创建初始状态变种「${created.name}」（ID:${created.id}）。初始状态变种由初始状态基础 + 服装 + 道具 + 初始状态变种属性组合而成。`;
        } catch (e) {
          showToast(toErrorMessage(e) || '创建初始状态变种失败', 'error');
          return { success: false, error: toErrorMessage(e) || '创建初始状态变种失败' };
        }
      })();
    } else if (action === 'update_character_state') {
      const cid = Number(actionParams?.characterId);
      const sid = Number(actionParams?.stateId);
      if (!cid || !sid) return { success: false, error: '缺少 characterId 或 stateId' };
      if (!state.currentProjectId) return { success: false, error: '未选择项目' };
      return (async () => {
        try {
          const states = await fetchCharacterStates(cid);
          const target = states.find((s: any) => s.id === sid);
          if (!target) return { success: false, error: `初始状态变种 #${sid} 不存在` };
          if (!target.is_base_model) {
            const base = states.find((s: any) => s.is_base_model);
            if (!(base?.front_view_url && base?.side_view_url && base?.back_view_url)) {
              return { success: false, error: '初始状态三视图未完成：请先补齐初始状态三视图，再修改初始状态变种。' };
            }
          }
          const fields = actionParams?.fields && typeof actionParams.fields === 'object' ? actionParams.fields : {};
          await updateCharacterState(cid, sid, { project_id: state.currentProjectId, ...fields } as any);
          toastOk(`初始状态变种 #${sid} 已更新`);
          resourceActions.fetchProjectCharacters?.();
          notifyLibraryChanged('characters');
          return `初始状态变种 #${sid} 已更新`;
        } catch (e) {
          showToast(toErrorMessage(e) || '更新初始状态变种失败', 'error');
          return { success: false, error: toErrorMessage(e) || '更新初始状态变种失败' };
        }
      })();
    } else if (action === 'delete_character') {
      const id = Number(actionParams?.characterId);
      if (!id) return { success: false, error: '缺少 characterId' };
      if (!ensureProject()) return actionFail('未选择项目，未删除任何角色');
      const target = (state.projectCharacters || []).find((c: any) => Number(c.id) === id);
      const name = String(target?.name || '').trim();
      return (async () => {
        try {
          // 删除前先解除分镜绑定：只删角色本体会让分镜继续引用一个不存在的名字。
          let unbound = 0;
          if (name) {
            for (const scene of scenes) {
              const cast = Array.isArray(scene.characters) ? scene.characters : [];
              if (!cast.some((c: any) => String(typeof c === 'string' ? c : c?.name) === name)) continue;
              const next = cast.filter((c: any) => String(typeof c === 'string' ? c : c?.name) !== name);
              const res = await fetch(`/api/storyboards/${scene.id}/content`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ characters: next }),
              });
              if (res.ok) unbound += 1;
            }
            if (unbound) await Promise.resolve(sceneActions.refreshScenes?.()).catch(() => undefined);
          }
          await resourceActions.deleteCharacter(id);
          toastOk(`角色 #${id} 已删除`);
          resourceActions.fetchProjectCharacters();
          notifyLibraryChanged('characters');
          return `角色 #${id}${name ? `「${name}」` : ''} 已删除${unbound ? `，并从 ${unbound} 个分镜解绑` : ''}（初始状态/初始状态变种/服装/设定图一并清理）`;
        } catch (e: any) {
          const msg = toErrorMessage(e) || '删除角色失败';
          showToast(msg, 'error');
          return actionFail(msg);
        }
      })();
    } else if (action === 'delete_character_state') {
      // 删除单个初始状态变种图（初始状态同样以 is_base_model 记录）
      const cid = Number(actionParams?.characterId);
      const sid = Number(actionParams?.stateId);
      if (!cid || !sid) return { success: false, error: '缺少 characterId 或 stateId' };
      return (async () => {
        try {
          const states = await fetchCharacterStates(cid);
          const target = states.find((s: any) => s.id === sid);
          if (!target) return { success: false, error: `初始状态变种 #${sid} 不存在` };
          await deleteCharacterState(cid, sid, state.currentProjectId);
          const isBase = !!target.is_base_model;
          const label = isBase ? '初始状态' : `初始状态变种「${target.name || `#${sid}`}」`;
          const derived = isBase ? states.filter((s: any) => !s.is_base_model).length : 0;
          const extra = isBase && derived
            ? `；该角色仍有 ${derived} 个初始状态变种将失去初始状态参考，建议重新生成初始状态或用 delete_base_model(cascade) 一并删除。`
            : '';
          toastOk(`已删除角色 #${cid} 的${label}`);
          resourceActions.fetchProjectCharacters?.();
          notifyLibraryChanged('characters');
          return `已删除角色 #${cid} 的${label}${extra}`;
        } catch (e) {
          showToast(toErrorMessage(e) || '删除初始状态变种失败', 'error');
          return { success: false, error: toErrorMessage(e) || '删除初始状态变种失败' };
        }
      })();
    } else if (action === 'delete_base_model') {
      // 删除初始状态；cascade=true 时连同该角色的初始状态变种图一并删除
      const cid = Number(actionParams?.characterId);
      if (!cid) return { success: false, error: '缺少 characterId' };
      const cascade = Boolean(actionParams?.cascade);
      return (async () => {
        try {
          const states = await fetchCharacterStates(cid);
          const base = states.find((s: any) => s.is_base_model);
          if (!base) return { success: false, error: '该角色尚无初始状态' };
          const derived = states.filter((s: any) => !s.is_base_model);
          await deleteCharacterState(cid, base.id, state.currentProjectId);
          if (cascade) {
            for (const s of derived) {
              try { await deleteCharacterState(cid, s.id, state.currentProjectId); } catch { /* 忽略单个失败 */ }
            }
          }
          resourceActions.fetchProjectCharacters?.();
          notifyLibraryChanged('characters');
          const msg = cascade && derived.length
            ? `已删除角色 #${cid} 的初始状态及 ${derived.length} 个初始状态变种`
            : `已删除角色 #${cid} 的初始状态${derived.length ? `；保留 ${derived.length} 个初始状态变种（将失去初始状态参考），如需一并删除请设 cascade=true` : ''}`;
          toastOk(msg);
          return msg;
        } catch (e) {
          showToast(toErrorMessage(e) || '删除初始状态失败', 'error');
          return { success: false, error: toErrorMessage(e) || '删除初始状态失败' };
        }
      })();
    }
    // 场景库（Studio）CRUD：资源面板「场景」页的真实数据源
    else if (action === 'create_studio') {
      if (!ensureProject()) return actionFail('未选择项目，未执行任何修改');
      const name = String(actionParams?.name || '').trim();
      if (!name) return { success: false, error: '缺少场景名称' };
      return createStudio({
        projectId: state.currentProjectId!,
        name,
        description: actionParams?.description,
        coverImageUrl: actionParams?.coverImageUrl,
      })
        .then((s) => {
          toastOk(`已创建场景「${s.name}」（ID:${s.id}）`);
          loadStudios();
          notifyLibraryChanged('studios');
          return `已创建场景「${s.name}」（ID:${s.id}）`;
        })
        .catch(fail('创建场景失败'));
    } else if (action === 'update_studio') {
      const id = Number(actionParams?.studioId ?? actionParams?.locationId);
      if (!id) return { success: false, error: '缺少 studioId' };
      const fields = actionParams?.fields || {};
      const payload: Record<string, any> = {};
      if (fields.name !== undefined) payload.name = String(fields.name);
      if (fields.description !== undefined) payload.description = fields.description == null ? null : String(fields.description);
      const cover = fields.coverImageUrl ?? fields.cover_image_url;
      if (cover !== undefined) payload.coverImageUrl = cover == null ? null : String(cover);
      if (typeof fields.sortOrder === 'number') payload.sortOrder = fields.sortOrder;
      return updateStudio(id, payload)
        .then((s) => {
          toastOk(`场景「${s.name}」已更新`);
          loadStudios();
          notifyLibraryChanged('studios');
          return `场景「${s.name}」（ID:${s.id}）已更新`;
        })
        .catch(fail('更新场景失败'));
    } else if (action === 'set_studio_scene_image') {
      // 智能体看图后为影棚选定出图参考场景图（九宫格单格 / 环境正面照 / 合成图 / 封面）
      return (async () => {
        if (!state.currentProjectId) return actionFail('未选择项目');
        const sid = Number(actionParams?.studioId);
        const sname = String(actionParams?.studioName || '').trim();
        const source = String(actionParams?.source || 'tile').toLowerCase();
        const studios = await listStudios(state.currentProjectId).catch(() => []);
        const studio: any = sid
          ? studios.find((x: any) => Number(x.id) === sid)
          : studios.find((x: any) => String(x.name || '').trim().toLowerCase() === sname.toLowerCase());
        if (!studio) return actionFail(sid ? `场景库中没有 ID=${sid} 的影棚` : `场景库中没有名为「${sname}」的影棚`);
        let url = '';
        let label = '';
        if (source === 'tile') {
          const idx = Number(actionParams?.index);
          if (!(idx >= 1 && idx <= 9)) {
            return actionFail('index 必须是 1-9（九宫格行优先编号：左上=1，右上=3，左下=7，右下=9）');
          }
          const tiles: string[] = Array.isArray(studio.nine_grid_tiles) ? studio.nine_grid_tiles : [];
          if (!tiles.length) {
            return actionFail('该影棚的九宫格还没有拆分出单格图，请先用 generate_studio_nine_grid 生成，或稍后重试');
          }
          url = String(tiles[idx - 1] || '');
          label = `九宫格第${idx}格`;
        } else if (source === 'environment') {
          const eid = Number(actionParams?.environmentId);
          const ename = String(actionParams?.environmentName || '').trim().toLowerCase();
          const detail = await fetch(`/api/studios/${studio.id}`)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null);
          const envs: any[] = Array.isArray(detail?.environments) ? detail.environments : [];
          const env = eid
            ? envs.find((e) => Number(e.id) === eid)
            : envs.find((e) => String(e.name || '').trim().toLowerCase() === ename);
          if (!env) return actionFail('该影棚未关联对应环境，请先确认环境名称/ID');
          if (!env.image_url) return actionFail(`环境「${env.name}」还没有正面照片，请先生成环境图`);
          url = String(env.image_url);
          label = `环境「${env.name}」正面照`;
        } else if (source === 'nine_grid') {
          url = String(studio.nine_grid_image_url || '');
          label = '九宫格合成图';
        } else if (source === 'cover') {
          url = String(studio.cover_image_url || '');
          label = '封面图';
        } else {
          return actionFail('source 必须是 tile / environment / nine_grid / cover');
        }
        if (!url) return actionFail('没有可用的候选图片');
        await updateStudio(studio.id, { sceneImageUrl: url });
        loadStudios();
        notifyLibraryChanged('studios');
        return `已为场景「${studio.name}」（ID:${studio.id}）选定场景图：${label}。后续该影棚出图会优先使用这张图作为场景参考。`;
      })();
    } else if (action === 'delete_studio') {
      const id = Number(actionParams?.studioId ?? actionParams?.locationId);
      if (!id) return { success: false, error: '缺少 studioId' };
      return deleteStudio(id)
        .then(() => {
          toastOk(`场景 #${id} 已删除`);
          loadStudios();
          notifyLibraryChanged('studios');
          return `场景 #${id} 已删除`;
        })
        .catch(fail('删除场景失败'));
    }
    // 道具库（资源面板「道具」页，data/props.json）
    else if (action === 'create_prop') {
      if (!ensureProject()) return actionFail('未选择项目，未执行任何修改');
      const name = String(actionParams?.name || '').trim();
      if (!name) return { success: false, error: '缺少道具名称 name' };
      // 道具按名称唯一：已有同名道具时改为补全字段，避免同一件物品在道具库里重复
      const existing = (state.projectProps || []).find(
        (p: any) => String(p?.name || '').trim().toLowerCase() === name.toLowerCase(),
      );
      if (existing) {
        const fields: any = {};
        if (actionParams?.description) fields.description = actionParams.description;
        if (actionParams?.category) fields.category = actionParams.category;
        if (Object.keys(fields).length === 0) {
          return `道具库已有「${existing.name}」（ID:${existing.id}），无需重复创建`;
        }
        return updateProp(existing.id, fields)
          .then(() => {
            resourceActions.fetchProjectProps?.();
            notifyLibraryChanged('props');
            return `道具库已有「${existing.name}」（ID:${existing.id}），已补全字段而非重复创建`;
          })
          .catch(fail('更新道具失败'));
      }
      return createProp({
        project_id: state.currentProjectId!,
        name,
        description: actionParams?.description || '',
        category: actionParams?.category || '',
      } as any)
        .then((created: any) => {
          resourceActions.fetchProjectProps?.();
          notifyLibraryChanged('props');
          return `已创建道具「${created.name}」（ID:${created.id}）`;
        })
        .catch(fail('创建道具失败'));
    } else if (action === 'update_prop') {
      const id = Number(actionParams?.propId);
      if (!id) return { success: false, error: '缺少 propId' };
      const fields = actionParams?.fields || {};
      return updateProp(id, fields)
        .then((p: any) => {
          resourceActions.fetchProjectProps?.();
          notifyLibraryChanged('props');
          return `道具「${p?.name ?? `#${id}`}」（ID:${id}）已更新`;
        })
        .catch(fail('更新道具失败'));
    } else if (action === 'delete_prop') {
      const id = Number(actionParams?.propId);
      if (!id) return { success: false, error: '缺少 propId' };
      return deleteProp(id)
        .then(() => {
          resourceActions.fetchProjectProps?.();
          notifyLibraryChanged('props');
          return `道具 #${id} 已删除`;
        })
        .catch(fail('删除道具失败'));
    }
    // 分镜地点（Scenes，用于分镜绑定；与场景库 Studio 独立）
    else if (action === 'create_location') {
      if (!ensureProject()) return actionFail('未选择项目，未执行任何修改');
      const name = String(actionParams?.name || '').trim() || '新地点';
      return resourceActions.createLocation({ project_id: state.currentProjectId!, name, description: actionParams?.description })
        .then((s: any) => {
          toastOk(`已创建分镜地点「${s.name}」（ID:${s.id}）`);
          resourceActions.fetchProjectScenes();
          return `已创建分镜地点「${s.name}」（ID:${s.id}）`;
        })
        .catch(fail('创建分镜地点失败'));
    } else if (action === 'update_location') {
      const id = Number(actionParams?.locationId);
      if (!id) return { success: false, error: '缺少 locationId' };
      return resourceActions.updateLocation(id, actionParams?.fields || {})
        .then(() => {
          toastOk(`分镜地点 #${id} 已更新`);
          resourceActions.fetchProjectScenes();
          return `分镜地点 #${id} 已更新`;
        })
        .catch(fail('更新分镜地点失败'));
    } else if (action === 'delete_location') {
      const id = Number(actionParams?.locationId);
      if (!id) return { success: false, error: '缺少 locationId' };
      return resourceActions.deleteLocation(id)
        .then(() => {
          toastOk(`分镜地点 #${id} 已删除`);
          resourceActions.fetchProjectScenes();
          return `分镜地点 #${id} 已删除`;
        })
        .catch(fail('删除分镜地点失败'));
    }
    // 剧本
    else if (action === 'create_script') {
      if (!ensureProject()) return actionFail('未选择项目，未执行任何修改');
      const content = String(actionParams?.content || '');
      if (!content.trim()) { showToast('剧本内容不能为空', 'warning'); return actionFail('剧本内容为空，未创建任何剧本'); }
      return createScriptApi({
        projectId: state.currentProjectId!,
        title: actionParams?.title || '新剧本',
        content,
        episodeNumber: actionParams?.episodeNumber || 1,
      })
        .then((res) => {
          toastOk(`已创建剧本「${actionParams?.title || '新剧本'}」`);
          setState('currentScriptId' as any, res.scriptId);
          // 左侧剧本列表即时刷新（与 update_script / delete_script 对齐）：
          // 只设 currentScriptId 不会重载 scripts 数组，新剧本要手动刷新才可见
          window.dispatchEvent(new CustomEvent('reload-scripts', {
            detail: {
              projectId: state.currentProjectId,
              episodeNumber: Number(actionParams?.episodeNumber) || 1,
            },
          }));
          // 剧本刚创作完：把结果与拆分口径一起回喂，避免模型未经用户确认就 auto_storyboard
          return `已创建剧本「${actionParams?.title || '新剧本'}」（ID:${res.scriptId}）并设为当前参考剧本。` +
            '请按【剧本完成后的拆分确认（默认强制）】用 ask 询问用户是否拆分为分镜，用户确认前禁止执行 auto_storyboard。';
        })
        .catch(toastErr('创建剧本失败'));
    } else if (action === 'update_script') {
      // 写入/更新剧本正文：活动栏「大纲」面板由正文实时解析渲染（无独立大纲存储）。
      // 两种写法（二选一）：
      //  - edits：局部修改某一句/某一行/某一段（原文片段或行号定位），只改命中的片段；
      //  - content：整篇重写（仅用户明确要求重写整篇时使用）。
      const rawContent = actionParams?.content;
      const partialEdits = actionParams?.edits;
      const hasPartialEdits = partialEdits != null && !(Array.isArray(partialEdits) && partialEdits.length === 0);
      const hasFullContent = rawContent != null && String(rawContent).trim() !== '';
      if (hasPartialEdits && hasFullContent) {
        return { success: false, error: 'content 与 edits 不能同时提供：局部修改只用 edits；确需整篇重写才用 content' };
      }
      if (!hasPartialEdits && !hasFullContent) {
        return { success: false, error: '缺少修改内容：局部修改请传 edits（find/replace 或 startLine/text）；整篇重写才传非空 content' };
      }
      return (async () => {
        const scriptId = Number(actionParams?.scriptId);
        const episodeNumber = Number(actionParams?.episodeNumber);
        // 目标解析以工程落盘数据为准：客户端 state.scripts 只是缓存，
        // 列表未刷新 / 刚删除 / 其它窗口新建时用它判断会误报「未找到剧本」
        // 或把更新打到已删除的 id 上（PUT 404），表现为智能体写入不了剧本。
        let scripts: any[] = [];
        try {
          const res = await fetch(`/api/scripts/project/${state.currentProjectId}`);
          if (res.ok) {
            const data = await res.json();
            scripts = Array.isArray(data.scripts) ? data.scripts : [];
          }
        } catch {
          // 读取失败才退回客户端缓存
        }
        if (scripts.length === 0 && Array.isArray(state.scripts) && state.scripts.length > 0) {
          scripts = state.scripts as any[];
        }
        let target: any = null;
        if (Number.isFinite(scriptId) && scriptId > 0) target = scripts.find((sc: any) => Number(sc.id) === scriptId);
        if (!target && Number.isFinite(episodeNumber) && episodeNumber > 0) {
          // 同一集允许多个剧本：按集数命中多个时不得自行挑选，必须让用户选择
          const matches = scripts.filter((sc: any) => Number(sc.episode_number) === episodeNumber);
          if (matches.length > 1) {
            const list = matches.map((sc: any) => `《${sc.title || '未命名'}》(ID:${sc.id})`).join('、');
            return {
              success: false,
              error: `第 ${episodeNumber} 集有多个剧本：${list}。请用 ask 列出这些剧本让用户选择，收到回答后带 scriptId 重新调用 update_script。`,
            };
          }
          target = matches[0] || null;
        }
        if (!target && state.currentScriptId) {
          target = scripts.find((sc: any) => Number(sc.id) === Number(state.currentScriptId));
        }
        if (!target) {
          const epHint = Number.isFinite(episodeNumber) && episodeNumber > 0 ? `第 ${episodeNumber} 集` : '当前集';
          return { success: false, error: `未找到${epHint}绑定的剧本。请先用 create_script（带 episodeNumber）新建该集剧本再写入大纲。` };
        }
        const title = actionParams?.title != null ? String(actionParams.title) : (target.title || `第${target.episode_number || 1}集`);
        // 只有“该集此前没有正文”才算首次定稿（即创作完剧本）；日常修订不重复追问拆分
        const prevContent = Number(target.id) === Number(state.currentScriptId)
          ? String(state.scriptContent || target.content || '')
          : String(target?.content || '');
        const isFirstDraft = !prevContent.trim();

        let content: string;
        let partialNote = '';
        if (hasPartialEdits) {
          // 局部修改以落盘正文为准（列表刚从 API 拉到，最新）；读不到才回退界面缓存
          const baseContent = String(target?.content || '') || prevContent;
          if (!baseContent.trim()) {
            return { success: false, error: '目标剧本正文为空，无法局部修改；请传 content 写入整篇正文，或先 create_script 新建该集剧本' };
          }
          const applied = applyScriptEdits(baseContent, partialEdits);
          if ('error' in applied) return { success: false, error: applied.error };
          if (!applied.changed) {
            return `局部修改未产生任何变化（替换前后正文一致），未写入；当前正文 ${baseContent.length} 字。`;
          }
          content = applied.content;
          partialNote = `已局部修改 ${applied.changes.length} 处（${applied.changes.join('；')}）：`;
        } else {
          content = String(rawContent);
        }

        try {
          await updateScriptApi(target.id, title, content);
        } catch (e: any) {
          return { success: false, error: e?.message || '更新剧本正文失败' };
        }
        // 当前集：同步工作台状态使大纲面板即时刷新；并通知剧本列表重新加载
        if (Number(target.id) === Number(state.currentScriptId)) {
          setState('scriptContent', content);
          setState('scriptTitle', title);
        }
        window.dispatchEvent(new CustomEvent('reload-scripts', { detail: { projectId: state.currentProjectId } }));
        const done = hasPartialEdits
          ? `${partialNote}${title}（#${target.id}，第${target.episode_number || 1}集）已更新，正文 ${content.length} 字，大纲面板已同步渲染`
          : `已更新${title}（#${target.id}，第${target.episode_number || 1}集）正文 ${content.length} 字，大纲面板已同步渲染`;
        return hasPartialEdits
          ? done
          : isFirstDraft
            ? `${done}\n该集大纲首次定稿，请按【剧本完成后的拆分确认（默认强制）】用 ask 询问用户是否拆分为分镜，用户确认前禁止执行 auto_storyboard。`
            : done;
      })();
    } else if (action === 'delete_script') {
      const id = Number(actionParams?.scriptId);
      if (!id) return actionFail('缺少 scriptId，未删除任何剧本');
      const target = (Array.isArray(state.scripts) ? state.scripts : [])
        .find((sc: any) => Number(sc.id) === id);
      const title = target?.title || `#${id}`;
      return deleteScriptApi(id)
        .then((res) => {
          const deletedScenes = Number(res?.deletedScenes) || 0;
          const wasCurrent = Number(state.currentScriptId) === id;
          // 删的正是当前参考集：必须解绑并清空正文，否则后续 update_script /
          // auto_storyboard 仍指向已不存在的剧本。分镜列表由 currentScriptId
          // 变化的副作用自动重载，这里不能同步调用 refreshScenes（闭包仍指向已删剧本）。
          if (wasCurrent) {
            setState('currentScriptId', null);
            setState('scriptContent', '');
            setState('scriptTitle', '');
          }
          window.dispatchEvent(new CustomEvent('reload-scripts', { detail: { projectId: state.currentProjectId } }));
          const bound = wasCurrent ? '，已解绑当前参考剧本' : '';
          return actionOk(
            `已删除剧本「${title}」(#${id})及其 ${deletedScenes} 个分镜${bound}`,
            { scriptId: id, deletedScenes, wasCurrent },
          );
        })
        .catch((e: any) => {
          const msg = toErrorMessage(e) || '删除剧本失败';
          showToast(msg, 'error');
          return actionFail(msg);
        });
    } else if (action === 'generate_base_model') {
      const cid = Number(actionParams?.characterId);
      if (!cid) { showToast('缺少 characterId', 'warning'); return actionFail('缺少 characterId，未启动初始状态生成'); }
      if (!state.currentProjectId) { showToast('未选择项目', 'warning'); return actionFail('未选择项目，未启动初始状态生成'); }
      if (!state.currentImageModel) { showToast('请先选择图像生成模型', 'warning'); return actionFail('未选择图像生成模型，未启动初始状态生成'); }
      return (async () => {
        try {
          // 重生成口径统一收口在 characterBaseModel：失败可重做、缺张只补那张、在途任务不重复付费提交
          const { plan, state: base, jobId, character } = await startBaseModelGeneration(cid, {
            projectId: state.currentProjectId,
            imageModel: state.currentImageModel,
            textModel: state.textModel || undefined,
            force: Boolean(actionParams?.force),
            views: Array.isArray(actionParams?.views) ? actionParams.views : null,
          });
          resourceActions.fetchProjectCharacters?.();
          const title = `初始状态三视图 · ${(character as any)?.name || `角色 #${cid}`}`;
          if (plan.mode === 'in_progress') {
            const runningJobId = base?.generation_job_id || jobId;
            if (runningJobId) registerLongTask({ jobId: String(runningJobId), title, kind: 'image', projectId: state.currentProjectId ?? null });
            return `${plan.reason}${runningJobId ? `（任务 #${runningJobId}，可用 get_task_status 查询）` : ''}。初始状态三视图完成前不能创建初始状态变种；本轮未重复提交生成。`;
          }
          if (plan.mode === 'ready') {
            return `${plan.reason}；确实需要换一版时请带 force=true 重新调用 generate_base_model。`;
          }
          if (jobId) {
            registerLongTask({ jobId: String(jobId), title, kind: 'image', projectId: state.currentProjectId ?? null });
          }
          toastOk(`已启动${plan.failed ? '重新' : ''}生成初始状态三视图；完成前请勿添加服装、道具或初始状态变种`);
          const detail = plan.mode === 'partial' ? `只重做 ${plan.views.join('、')} 视图，其余视图保留` : '整套重做正/侧/背三视图';
          const failedNote = plan.failed && base?.generation_error ? `上一轮失败原因：${base.generation_error}。` : '';
          return `角色 #${cid} 的初始状态 #${base?.id ?? '-'} ${plan.mode === 'first' ? '已建立并启动生成' : '已启动重生成'}：${detail}（任务 #${jobId || '-'}）。${failedNote}初始状态三视图完成前不能创建初始状态变种；可用 get_task_status 查看进度。`;
        } catch (e) {
          showToast(toErrorMessage(e) || '初始状态三视图生成失败', 'error');
          return { success: false, error: toErrorMessage(e) || '初始状态三视图生成失败' };
        }
      })();
    } else if (action === 'generate_studio_nine_grid') {
      // 出图门禁的影棚项：影棚没有场景图时，由智能体直接补生成，不必让用户去资源面板翻
      if (!ensureProject()) return actionFail('未选择项目，未执行任何修改');
      if (!state.currentImageModel) return { success: false, error: '未选择图像生成模型，请先在工程设置里选择' };
      const sid = Number(actionParams?.studioId);
      const sname = String(actionParams?.studioName || '').trim();
      const studio = sid
        ? studios.find((s) => Number(s.id) === sid)
        : sname
          ? studios.find((s) => String(s.name || '').trim().toLowerCase() === sname.toLowerCase())
          : null;
      if (!studio) {
        return { success: false, error: sid ? `场景库中没有 ID=${sid} 的影棚` : `场景库中没有名为「${sname}」的影棚，请先 create_studio` };
      }
      const reprocess = !!studio.nine_grid_image_url;
      return generateStudioNineGrid(Number(studio.id), {
        imageModel: state.currentImageModel,
        textModel: state.textModel || undefined,
      })
        .then((r: any) => {
          if (r?.jobId) {
            registerLongTask({
              jobId: String(r.jobId),
              title: `影棚九宫格 · ${studio.name}`,
              kind: 'image',
              projectId: state.currentProjectId ?? null,
            });
          }
          loadStudios();
          notifyLibraryChanged('studios');
          return `影棚「${studio.name}」（ID:${studio.id}）已启动${reprocess ? '重新' : ''}生成九宫组装图（任务 #${r?.jobId || '-'}）。完成后该影棚才有场景图，引用它的分镜才允许出图；可用 get_task_status 查看进度。`;
        })
        .catch(fail('影棚九宫格生成失败'));
    } else if (action === 'generate_prop_image') {
      // 出图门禁的道具项：已入库道具必须有道具图，缺图时由智能体补生成
      if (!ensureProject()) return actionFail('未选择项目，未执行任何修改');
      if (!state.currentImageModel) return { success: false, error: '未选择图像生成模型，请先在工程设置里选择' };
      const pid = Number(actionParams?.propId);
      const pname = String(actionParams?.propName || '').trim();
      const prop = pid
        ? (state.projectProps || []).find((p: any) => Number(p?.id) === pid)
        : pname
          ? (state.projectProps || []).find((p: any) => String(p?.name || '').trim().toLowerCase() === pname.toLowerCase())
          : null;
      if (!prop) {
        return { success: false, error: pid ? `道具库中没有 ID=${pid} 的道具` : `道具库中没有名为「${pname}」的道具，请先 create_prop` };
      }
      if (!String((prop as any)?.description || '').trim()) {
        return { success: false, error: `道具「${(prop as any)?.name}」没有描述，无法生成道具图；先用 update_prop 补全 description（材质、形状、颜色、磨损等可见特征）` };
      }
      const multiView = (actionParams as any)?.multiView !== false;
      const call = multiView
        ? generatePropViews(Number(prop.id), { imageModel: state.currentImageModel, textModel: state.textModel || undefined })
        : generatePropImage(Number(prop.id), { imageModel: state.currentImageModel, textModel: state.textModel || undefined });
      return call
        .then((r: any) => {
          if (r?.jobId) {
            registerLongTask({
              jobId: String(r.jobId),
              title: `道具图 · ${(prop as any)?.name}`,
              kind: 'image',
              projectId: state.currentProjectId ?? null,
            });
          }
          resourceActions.fetchProjectProps?.();
          notifyLibraryChanged('props');
          return `道具「${(prop as any)?.name}」（ID:${prop.id}）已启动${multiView ? '三视图设定图' : '图片'}生成（任务 #${r?.jobId || '-'}）。道具图写入后，引用它的分镜才允许出图；可用 get_task_status 查看进度。`;
        })
        .catch(fail('道具图生成失败'));
    } else if (action === 'inspect_quality') {
      showToast('请将当前分镜图片发送到 AI 助手，然后询问"检查这个分镜质量"', 'info');
    }
    // 已有剧本操作
    else if (action === 'bind_script') {
      if (actionParams?.scriptId == null) {
        setState('currentScriptId', null);
        toastOk('已解绑参考剧本');
        return actionOk('已解绑参考剧本', { scriptId: null });
      }
      const id = Number(actionParams.scriptId);
      if (!Number.isFinite(id) || id <= 0) return actionFail('scriptId 非法，未修改剧本绑定');
      return (async () => {
        // 绑定前按工程落盘清单核验存在性，防止把当前参考剧本指向已删除/不存在的 ID
        let list: any[] = Array.isArray(state.scripts) ? state.scripts : [];
        try {
          if (state.currentProjectId) {
            const res = await fetch(`/api/scripts/project/${state.currentProjectId}`);
            if (res.ok) {
              const data = await res.json();
              if (Array.isArray(data.scripts)) list = data.scripts;
            }
          }
        } catch {
          // 读盘失败回退客户端缓存
        }
        const target = list.find((sc: any) => Number(sc.id) === id);
        if (!target) {
          const existing = list.map((sc: any) => `《${sc.title || '未命名'}》(ID:${sc.id})`).join('、') || '（无）';
          return actionFail(`未找到 ID=${id} 的剧本，未修改绑定。现有剧本：${existing}`);
        }
        setState('currentScriptId', id);
        toastOk(`已绑定剧本 #${id}`);
        return actionOk(`已绑定剧本 #${id}《${target.title || '未命名'}》`, { scriptId: id });
      })();
    } else if (action === 'switch_episode') {
      const ep = Number(actionParams?.episodeNumber);
      if (!Number.isFinite(ep) || ep <= 0) { showToast('episodeNumber 非法', 'warning'); return actionFail('episodeNumber 必须是正整数，未切换集数'); }
      setState('currentEpisode', ep);
      toastOk(`已切换到第 ${ep} 集`);
      return actionOk(`已切换到第 ${ep} 集`, { episodeNumber: ep });
    }
    // 项目
    else if (action === 'update_project') {
      if (!ensureProject()) return actionFail('未选择项目，未执行任何修改');
      const fields = actionParams?.fields && typeof actionParams.fields === 'object' ? actionParams.fields : {};
      // 画风/美术风格归工程生成设置（updateProjectSettings），不是项目清单字段；
      // 本地 updateProject 只落 name/description，传 art_style 会静默无效，必须在这里拒绝并指路。
      const styleKeys = ['art_style', 'artStyle', 'artStylePrompt'].filter((k) => fields[k] !== undefined);
      if (styleKeys.length > 0) {
        return actionFail(
          `update_project 不支持修改画风/美术风格（${styleKeys.join('、')}），未做任何修改。` +
          '请改用 update_project_settings（fields.artStyle / fields.artStylePrompt）。',
        );
      }
      if (fields.name === undefined && fields.description === undefined) {
        return actionFail('update_project 缺少可更新字段（仅支持 name / description），未做任何修改');
      }
      return updateProjectApi(state.currentProjectId!, fields)
        .then(() => {
          toastOk('项目已更新');
          return actionOk('项目信息已更新', { fields: Object.keys(fields) });
        })
        .catch((e: any) => {
          const msg = toErrorMessage(e) || '项目更新失败';
          showToast(msg, 'error');
          return actionFail(msg);
        });
    }
    // 工程设置（图片/视频分辨率与画面比例，存工程 data/project_settings.json）
    else if (action === 'get_project_settings') {
      if (!ensureProject()) return { success: false, error: '未选择项目' };
      return Promise.all([
        loadProjectGenerationSettings(state.currentProjectId),
        loadEffectiveWriter(state.currentProjectId),
      ]).then(([s, writer]) => {
        const label = (v?: string) => (v && v.trim() ? v : '自动（跟随模型默认）');
        const styleLabel = findArtStylePreset(s.artStyle)?.label || '未设置';
        const tempLine = s.tempArtStylePrompt?.trim()
          ? `- 临时风格覆盖: ${s.tempArtStylePrompt.trim()}${s.tempArtStyleNote?.trim() ? `（来源：${s.tempArtStyleNote.trim()}）` : ''}（生效中，优先生成）`
          : '- 临时风格覆盖: 未启用';
        const writerLabel = writer.temp
          ? `${writer.writer?.name || '未识别'}（临时覆盖中）`
          : s.writerKey === undefined
            ? '未指派（写剧本前先 cast_writer）'
            : writer.writer?.name || '不限定（仅套通用去 AI 味清单）';
        return [
          `当前工程「${state.currentProject?.name ?? state.currentProjectId}」生成设置：`,
          `- 图片分辨率: ${label(s.imageResolution)}`,
          `- 图片画面比例: ${label(s.imageAspectRatio)}`,
          `- 视频分辨率: ${label(s.videoResolution)}`,
          `- 视频画面比例: ${label(s.videoAspectRatio)}`,
          `- 美术风格: ${styleLabel}`,
          `- 风格限定: ${s.artStylePrompt?.trim() || '未设置'}`,
          tempLine,
          `- 代笔写手: ${writerLabel}`,
          writer.stylePrompt ? `- 写手笔法: ${writer.stylePrompt.slice(0, 120)}` : '',
          writer.note ? `- 选角理由: ${writer.note}` : '',
        ].filter(Boolean).join('\n');
      });
    }
    // 临时风格覆盖：用户临时意图优先于工程锁定风格，不动工程设置
    else if (action === 'set_temp_art_style') {
      if (!ensureProject()) return { success: false, error: '未选择项目' };
      const prompt = String(actionParams?.artStylePrompt || actionParams?.prompt || '').trim().slice(0, 300);
      if (!prompt) return { success: false, error: '缺少 artStylePrompt（临时风格描述）' };
      const note = String(actionParams?.note || '').trim().slice(0, 120);
      return setTempArtStyle(state.currentProjectId!, prompt, note).then(() => {
        toastOk('临时风格已生效，工程锁定风格不变');
        return `临时风格覆盖已生效：${prompt}${note ? `（来源：${note}）` : ''}。后续所有图片/视频生成改用该风格；工程锁定风格保持不变，调用 clear_temp_art_style 可恢复。`;
      }).catch((e: any) => ({ success: false, error: e?.message || '设置临时风格失败' }));
    } else if (action === 'clear_temp_art_style') {
      if (!ensureProject()) return { success: false, error: '未选择项目' };
      return clearTempArtStyle(state.currentProjectId!).then(() => {
        toastOk('已恢复工程锁定风格');
        return '临时风格覆盖已清除，后续生成恢复使用工程锁定风格。';
      }).catch((e: any) => ({ success: false, error: e?.message || '清除临时风格失败' }));
    }
    // 代笔写手：按题材适配度指派一位大师执笔，结果锁定进工程设置供后续集复用
    else if (action === 'cast_writer') {
      if (!ensureProject()) return { success: false, error: '未选择项目' };
      // 用户点名写手时直接按名字/ key 落库，不能让按题材排名的选角改选成别人
      const explicitRaw = String(actionParams?.writerKey || actionParams?.writerName || actionParams?.writer || actionParams?.name || '').trim();
      const explicitPreset = explicitRaw
        ? (findWriterPreset(explicitRaw)
          || WRITER_PRESETS.find((w) => w.name === explicitRaw || w.nameEn.toLowerCase() === explicitRaw.toLowerCase())
          || null)
        : null;
      if (explicitRaw && !explicitPreset) {
        return {
          success: false,
          error: `未找到写手「${explicitRaw}」。可选：${WRITER_PRESETS.map((w) => `${w.name}(${w.key})`).join(' / ')}`,
        };
      }
      if (explicitPreset) {
        return loadProjectGenerationSettings(state.currentProjectId!)
          .then((cur) => saveProjectGenerationSettings(state.currentProjectId!, {
            ...cur,
            writerKey: explicitPreset.key,
            writerStylePrompt: explicitPreset.voice,
            writerNote: '用户指定写手',
          }))
          .then(() => {
            toastOk(`已指定 ${explicitPreset.name} 执笔`);
            return `已按用户点名把工程写手设为 ${explicitPreset.name}（key=${explicitPreset.key}），已写入工程设置，后续集复用。笔法要点：${explicitPreset.voice.slice(0, 160)}。本次只改设置，未重写已有剧本；如需按新笔法重写现有剧本请明确告知。`;
          })
          .catch((e: any) => ({ success: false, error: e?.message || '设置写手失败' }));
      }
      const description = String(actionParams?.description || state.currentProject?.description || '').trim();
      const title = String(actionParams?.title || '').trim();
      if (!description && !title) {
        return { success: false, error: '缺少 description（题材/故事描述），无法判断写手适配度' };
      }
      const force = actionParams?.force === true || String(actionParams?.force) === 'true';
      return castWriterForScript({
        projectId: state.currentProjectId,
        title: title || undefined,
        description: description || undefined,
        style: String(actionParams?.style || '').trim() || undefined,
        force,
      }).then((res) => {
        const ranked = (res.candidates || [])
          .map((c, i) => `${i + 1}. ${c.name}（${c.fit}）${c.reason ? `：${c.reason}` : ''}`)
          .join('\n');
        if (!res.writer?.key) {
          return `本轮未指派写手（${res.writer?.name || '不限定'}），仅套用通用去 AI 味清单。`;
        }
        return [
          `已指派 ${res.writer.name} 执笔（key=${res.writer.key}，已写入工程设置，后续集复用${res.recast ? '，本轮为强制重新选角' : ''}）。`,
          res.writer.rationale ? `选角理由：${res.writer.rationale}` : '',
          `笔法要点：${(res.writer.stylePrompt || '').slice(0, 160)}`,
          ranked ? `候选排名：\n${ranked}` : '',
          res.writer.sameWork?.work
            ? `注意：标题与 ${res.writer.sameWork.writer || res.writer.name} 的代表作《${res.writer.sameWork.work}》同名，只借笔法、不改编原作，请向用户说明。`
            : '',
          '后续 create_script / update_script / generate_script 均沿用该笔法，仍须遵守剧本格式硬约束；更换需先告知用户。',
        ].filter(Boolean).join('\n');
      }).catch((e: any) => ({ success: false, error: e?.message || '写手选角失败' }));
    } else if (action === 'set_temp_writer') {
      if (!ensureProject()) return { success: false, error: '未选择项目' };
      const key = String(actionParams?.writerKey || actionParams?.key || '').trim();
      const preset = findWriterPreset(key);
      if (!preset) {
        return { success: false, error: `writerKey 非法: ${key || '（空）'}（可选: ${WRITER_PRESETS.map((p) => p.key).join(' / ')}）` };
      }
      const note = String(actionParams?.note || '').trim().slice(0, 120);
      return setTempWriter(state.currentProjectId!, preset.key, note).then(() => {
        toastOk(`临时写手已生效：${preset.name}`);
        return `临时写手覆盖已生效：本集由 ${preset.name}（${preset.nameEn}）执笔${note ? `（来源：${note}）` : ''}。笔法：${preset.voice.slice(0, 160)}。工程锁定写手不变，用户要求恢复时调用 clear_temp_writer。`;
      }).catch((e: any) => ({ success: false, error: e?.message || '设置临时写手失败' }));
    } else if (action === 'clear_temp_writer') {
      if (!ensureProject()) return { success: false, error: '未选择项目' };
      return clearTempWriter(state.currentProjectId!).then(() => {
        toastOk('已恢复工程锁定写手');
        return '临时写手覆盖已清除，后续剧本与分镜台词恢复使用工程锁定写手。';
      }).catch((e: any) => ({ success: false, error: e?.message || '清除临时写手失败' }));
    }
    // 智能体记忆：记录 / 遗忘 / 自查
    else if (action === 'remember') {
      // 遵循「开启自动生成」总开关：关闭时 AI 不得主动记录，提示用户手动添加
      if (!loadMemoryFlags().autoLearn) {
        return { success: false, error: '用户已关闭记忆自动生成。如需记录，请引导用户在记忆面板手动添加，或请用户打开「开启自动生成」开关。' };
      }
      const content = String(actionParams?.content || '').trim();
      if (!content) return { success: false, error: '缺少 content（记忆内容）' };
      const scope: MemoryScope = actionParams?.scope === 'user' ? 'user' : 'project';
      const impRaw = String(actionParams?.importance || 'normal');
      const importance: MemoryImportance = impRaw === 'high' || impRaw === 'low' ? impRaw : 'normal';
      return addMemory(state.currentProjectId, { content, scope, importance }).then((result) => {
        if (result.status === 'invalid') return { success: false, error: '记忆内容为空' };
        const mem = result.memory;
        const scopeLabel = mem.scope === 'user' ? '用户记忆（跨工程）' : '工程记忆';
        if (result.status === 'duplicate') {
          return {
            success: true,
            memoryId: mem.id,
            message: result.wasDisabled
              ? `已存在相同记忆并重新启用（${scopeLabel}）：${mem.content}`
              : `已有相同记忆，未重复记录（${scopeLabel}）：${mem.content}`,
          };
        }
        return { success: true, memoryId: mem.id, message: `已记住（${scopeLabel}）：${mem.content}` };
      }).catch((e: any) => ({ success: false, error: e?.message || '记录记忆失败' }));
    } else if (action === 'forget') {
      const memoryId = String(actionParams?.memoryId || '').trim();
      const keyword = String(actionParams?.keyword || '').trim();
      if (memoryId) {
        return deleteMemory(state.currentProjectId, memoryId).then((ok) =>
          ok ? `已删除记忆 ${memoryId}` : { success: false, error: `未找到记忆 ${memoryId}` }
        );
      }
      if (keyword) {
        return deleteMemoriesByKeyword(state.currentProjectId, keyword).then((n) =>
          n > 0 ? `已删除 ${n} 条包含「${keyword}」的记忆` : { success: false, error: `没有包含「${keyword}」的记忆` }
        );
      }
      return { success: false, error: '缺少 memoryId 或 keyword' };
    } else if (action === 'list_memories') {
      return listMemories(state.currentProjectId).then((list) => {
        if (!list.length) return '当前没有任何记忆。';
        const scopeLabel = (m: any) => (m.scope === 'user' ? '用户' : '工程');
        const impLabel = (m: any) => (m.importance === 'high' ? '重要' : m.importance === 'low' ? '次要' : '一般');
        const lines = list.map((m) =>
          `- [${m.id}]（${scopeLabel(m)}/${impLabel(m)}${m.enabled ? '' : '/已停用'}/调用${m.useCount}次）${m.content}`
        );
        return `当前记忆（${list.length} 条）：\n${lines.join('\n')}`;
      });
    } else if (action === 'update_project_settings') {
      if (!ensureProject()) return { success: false, error: '未选择项目' };
      const ALLOWED: Partial<Record<keyof ProjectGenerationSettings, string[]>> = {
        imageResolution: ['', '720p', '1080p', '2K', '4K'],
        videoResolution: ['', '480p', '720p', '1080p'],
        imageAspectRatio: ['', '1:1', '16:9', '9:16', '4:3', '3:4', '21:9'],
        videoAspectRatio: ['', '16:9', '9:16', '1:1', '4:3', '3:4'],
      };
      const raw = actionParams?.fields && typeof actionParams.fields === 'object' ? actionParams.fields : actionParams || {};
      const patches: Partial<ProjectGenerationSettings> = {};
      for (const key of Object.keys(ALLOWED) as Array<keyof ProjectGenerationSettings>) {
        if (raw[key] === undefined) continue;
        const v = String(raw[key]).trim();
        const normalized = v === 'auto' || v === '自动' ? '' : v;
        if (!ALLOWED[key]!.includes(normalized)) {
          return { success: false, error: `${key} 取值非法: ${v}（可选: ${ALLOWED[key]!.filter(Boolean).join(' / ')}，或 auto 表示自动）` };
        }
        patches[key] = normalized;
      }
      // 美术风格：预设 key（见 ART_STYLE_PRESETS）与自由文本的风格限定
      if (raw.artStyle !== undefined) {
        const v = String(raw.artStyle).trim();
        if (!ART_STYLE_PRESETS.some((preset) => preset.key === v)) {
          return { success: false, error: `artStyle 取值非法: ${v}（可选: ${ART_STYLE_PRESETS.map((p) => p.key || 'none').join(' / ')}）` };
        }
        patches.artStyle = v;
      }
      if (raw.artStylePrompt !== undefined) {
        patches.artStylePrompt = String(raw.artStylePrompt).trim().slice(0, 300);
      }
      // 代笔写手：key 必须命中 WRITER_PRESETS（'' = 不限定）；风格文本允许用户改写，截 600 字
      if (raw.writerKey !== undefined) {
        const vRaw = String(raw.writerKey).trim();
        const v = ['none', 'auto', '无', '不限定', '不限'].includes(vRaw.toLowerCase()) ? '' : vRaw;
        if (v !== '' && !findWriterPreset(v)) {
          return { success: false, error: `writerKey 取值非法: ${vRaw}（可选: none / ${WRITER_PRESETS.map((p) => p.key).join(' / ')}；none 或空串表示不限定写手）` };
        }
        patches.writerKey = v;
        // 切换写手且未同时提供风格文本时，用新写手的内置笔法覆盖，避免沿用上一位写手的描述
        if (raw.writerStylePrompt === undefined) {
          patches.writerStylePrompt = findWriterPreset(v)?.voice ?? '';
        }
      }
      if (raw.writerStylePrompt !== undefined) {
        patches.writerStylePrompt = String(raw.writerStylePrompt).trim().slice(0, 600);
      }
      if (raw.writerNote !== undefined) {
        patches.writerNote = String(raw.writerNote).trim().slice(0, 200);
      }
      if (Object.keys(patches).length === 0) {
        return { success: false, error: '未提供可识别的设置字段（imageResolution/imageAspectRatio/videoResolution/videoAspectRatio/artStyle/artStylePrompt/writerKey/writerStylePrompt）' };
      }
      return loadProjectGenerationSettings(state.currentProjectId)
        .then((cur) => saveProjectGenerationSettings(state.currentProjectId!, { ...cur, ...patches }))
        .then(() => {
          const zh: Record<string, string> = {
            imageResolution: '图片分辨率', imageAspectRatio: '图片画面比例',
            videoResolution: '视频分辨率', videoAspectRatio: '视频画面比例',
            artStyle: '美术风格', artStylePrompt: '风格限定',
            writerKey: '代笔写手', writerStylePrompt: '写手笔法', writerNote: '选角理由',
          };
          const changed = Object.entries(patches)
            .map(([k, v]) => {
              const text = v === undefined ? '' : String(v).trim();
              if (k === 'writerKey') return `${zh[k]}=${text ? (findWriterPreset(text)?.name || text) : '不限定'}`;
              if (k === 'writerStylePrompt') return `${zh[k]}=${text ? `${text.slice(0, 40)}${text.length > 40 ? '…' : ''}` : '清空（回落写手内置笔法）'}`;
              return `${zh[k] || k}=${text || '自动'}`;
            })
            .join('，');
          return `工程设置已更新（${changed}），已打开的工作台生成时实时生效`;
        })
        .catch((e: any) => ({ success: false, error: e?.message || '保存工程设置失败' }));
    }
    // 媒体资源元数据：分辨率 / 文件大小（逐资源探测本地文件，结果回传模型汇总回答）
    else if (action === 'query_media_info') {
      if (!ensureProject()) return { success: false, error: '未选择项目' };
      const scope = String(actionParams?.scope || 'all').trim().toLowerCase();
      const keyword = String(actionParams?.keyword || '').trim().toLowerCase();
      interface Entry { group: string; label: string; src: string; kind?: MediaKind }
      const entries: Entry[] = [];
      const add = (group: string, label: string, src: any, kind?: MediaKind) => {
        if (typeof src === 'string' && src.trim()) entries.push({ group, label, src: src.trim(), kind });
      };
      // 以下清单均为本组件 render 作用域内的 memo/state；handleAction 只在渲染完成后
      // 被事件回调触发，闭包引用已初始化，无需 ref 镜像。
      (aiCharacters as any[]).forEach((c: any) => {
        add('角色', `「${c.name}」主图`, c.image_url, 'image');
      });
      (studios as any[]).forEach((s: any) => {
        add('场景库', `「${s.name}」封面`, s.cover_image_url, 'image');
        add('场景库', `「${s.name}」九宫格`, s.nine_grid_image_url, 'image');
      });
      (aiLocations as any[]).forEach((l: any) => add('分镜地点', `「${l.name}」图`, l.image_url, 'image'));
      (aiProps as any[]).forEach((p: any) => add('道具', `「${p.name}」图`, p.image_url, 'image'));
      (aiScenes as any[]).forEach((s: any) => {
        add('分镜', `#${s.index} 首帧`, s.first_frame_url, 'image');
        add('分镜', `#${s.index} 尾帧`, s.last_frame_url, 'image');
        add('分镜', `#${s.index} 视频`, s.video_url, 'video');
      });
      const SCOPE_ALIAS: Record<string, string> = {
        character: '角色', characters: '角色', studio: '场景库', studios: '场景库', scene: '场景库',
        location: '分镜地点', locations: '分镜地点', prop: '道具', props: '道具',
        storyboard: '分镜', storyboards: '分镜', frames: '分镜', video: '分镜', videos: '分镜',
      };
      const groupFilter = scope && scope !== 'all' ? SCOPE_ALIAS[scope] : undefined;
      let filtered = entries.filter((e) => {
        if (groupFilter && e.group !== groupFilter) return false;
        if (scope === 'video' || scope === 'videos') return e.kind === 'video';
        if (keyword) return `${e.group}${e.label}`.toLowerCase().includes(keyword);
        return true;
      });
      if (filtered.length === 0) {
        return `未找到匹配的媒体资源（scope=${scope || 'all'}${keyword ? `, keyword=${keyword}` : ''}）。可尝试 scope: characters/studios/props/storyboards 或留空查全部。`;
      }
      const MAX_ROWS = 150;
      const truncated = filtered.length > MAX_ROWS;
      if (truncated) filtered = filtered.slice(0, MAX_ROWS);
      onProgress?.(`正在探测 ${filtered.length} 个媒体文件…`);
      return probeMediaBatch(filtered.map((e) => ({ src: e.src, kind: e.kind }))).then((probes) => {
        const lines: string[] = [];
        let totalBytes = 0;
        let counted = 0;
        let missing = 0;
        filtered.forEach((e, i) => {
          const p = probes[i];
          if (p.missing) {
            missing += 1;
            lines.push(`- ${e.group}${e.label}: 文件缺失`);
            return;
          }
          if (p.bytes != null) { totalBytes += p.bytes; counted += 1; }
          const res = formatResolution(p.width, p.height);
          const size = formatBytes(p.bytes);
          const err = p.error ? `（探测异常: ${p.error}）` : '';
          lines.push(`- ${e.group}${e.label}: ${res} · ${size}${err}`);
        });
        const head = `媒体元数据（${filtered.length} 项${truncated ? `，已截断，共 ${entries.length} 项` : ''}）：已探测到大小 ${counted} 项，合计 ${formatBytes(totalBytes)}；缺失 ${missing} 项。分辨率/格式列为“未知”表示元素探测失败或视频元数据未加载。`;
        return `${head}\n${lines.join('\n')}`;
      });
    }
    else {
      // 未注册的动作必须明确失败：返回 undefined 会让 agent 循环把「没执行」
      // 当成「无凭证」再回喂一轮，用户看到的仍是模型含糊的承诺。
      console.warn('[AI Assistant] 未处理的 action:', action, actionParams);
      const msg = `未识别的 action「${action}」：系统没有执行任何操作。请只使用提示词清单中的动作。`;
      showToast(msg, 'warning');
      return actionFail(msg);
    }
  };

  // ===== 数据映射（注册到全局 AI 助手上下文） =====
  const frame: AIAssistantFrameContext | null = selectedSceneData ? {
    id: selectedSceneData.id,
    index: scenes.findIndex((s) => s.id === selectedSceneData.id) + 1,
    first_frame_url: selectedSceneData.startFrame,
    last_frame_url: selectedSceneData.endFrame,
    video_url: selectedSceneData.videoUrl,
    scene_description: selectedSceneData.description,
    first_frame_prompt: selectedSceneData.firstFramePrompt,
    last_frame_prompt: selectedSceneData.lastFramePrompt,
    video_prompt: selectedSceneData.videoPrompt,
  } : null;

  const aiScenes: AIAssistantSceneSummary[] = useMemo(() => scenes.map((s, idx) => ({
    id: s.id!,
    index: idx + 1,
    description: s.description,
    props: Array.isArray(s.props) && s.props.length > 0 ? s.props : undefined,
    // 台词必须逐句带给智能体：视频模型只认外貌特征不认角色名，
    // 智能体要靠「说话人名 → 外貌特征」的对应关系把台词写进正确的主体指代。
    dialogues: (s.dialogues || []).map((d: any) => ({
      character: String(d?.character || '').trim(),
      line: String(d?.line || '').trim(),
    })).filter((d: any) => d.line),
    first_frame_url: s.startFrame,
    last_frame_url: s.endFrame,
    video_url: s.videoUrl,
    first_frame_prompt: s.firstFramePrompt,
    last_frame_prompt: s.lastFramePrompt,
    video_prompt: s.videoPrompt,
  })), [scenes]);

  const aiCharacters = useMemo(() =>
    (state.projectCharacters || []).map((c: any) => ({
      id: c.id,
      name: c.name,
      description: c.description || c.base_appearance || c.outfit_appearance,
      appearance: c.appearance || c.base_appearance || undefined,
      base_appearance: c.base_appearance,
      outfit_appearance: c.outfit_appearance,
      active_state_name: c.active_state_name,
      active_state_outfit: c.active_state_outfit,
      states_count: c.states_count,
      has_base_model_views: !!c.has_base_model_views,
      image_url: c.image_url || c.active_state_image_url || c.base_model_image_url || c.first_state_front_view_url,
    })),
    [state.projectCharacters]
  );
  const aiLocations = useMemo(() =>
    (state.projectScenes || []).map((l: any) => ({
      id: l.id,
      name: l.name,
      description: l.description,
      image_url: l.image_url,
      environment: l.environment,
      buildings: Array.isArray(l.buildings)
        ? l.buildings.map((b: any) => (typeof b === 'string' ? b : b?.name)).filter(Boolean)
        : undefined,
    })),
    [state.projectScenes]
  );
  // 道具库清单：工作台已随工程加载 projectProps（data/props.json），直接映射注入 AI 上下文
  const aiProps = useMemo(() =>
    (state.projectProps || []).map((p: any) => ({
      id: p.id,
      name: p.name,
      description: p.description || undefined,
      category: p.category || undefined,
      image_url: p.image_url || undefined,
    })),
    [state.projectProps]
  );

  const aiScripts = useMemo(() =>
    (state.scripts || []).map((sc: any) => ({
      id: sc.id,
      episode_number: sc.episode_number,
      title: sc.title,
      // 关键：把剧本正文一并注入，否则智能体只能看到标题、读不到剧情。
      // 当前绑定剧本优先用工作台已加载的完整正文（state.scriptContent），
      // 其余剧本用列表自带正文（若有）。
      content: (sc.id === state.currentScriptId && state.scriptContent)
        ? state.scriptContent
        : sc.content,
    })),
    [state.scripts, state.currentScriptId, state.scriptContent]
  );

  useAIAssistantWorkbenchContext({
    frame,
    scenes: aiScenes,
    characters: aiCharacters,
    locations: aiLocations,
    studios,
    props: aiProps,
    scripts: aiScripts,
    onAction: handleAction,
    projectName: state.currentProject?.name ?? null,
    projectDescription: state.currentProject?.description ?? null,
  });
}
