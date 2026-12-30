// 角色一致性校验（出视频前置）：首帧 vs 角色定妆参考图
//
// 智能体/界面触发出视频（scene_video / video_generation）前，由 localWorkflow.start 调用本模块：
//  1) 取分镜当前首帧 + 分镜引用的角色（定妆参考图取当前激活状态正面图 → 初始状态正面图 → 设定图）；
//  2) 用多模态模型逐角色判定是否同一人物（发型发色/脸型五官/年龄体型/服装款式主色/配饰）；
//  3) 不相似 → 带参考图 + 修正提示自动重出首帧（默认最多 2 次），每次重出后复检并写入历史版本；
//  4) 重出后仍不相似 → 阻断视频生成并返回明确原因，避免把不一致画面做成昂贵视频。
//
// 容错：未引用角色 / 资产未就绪 / 未配置视觉模型 / 判定解析失败 → checked=false 且不阻断（交由既有门禁或照常出视频）。
// 付费约束：仅判定为「不相似」才重出图；单次生成失败不自动重试；重出次数上限默认 2（可传 maxRegenerations 0-3）。

import {
  chatText,
  generateImage,
  getOfflineModels,
  resolveModel,
  type OfflineModel,
} from './localAI';
import { toVisionImageUrls } from './mediaInfo';
import { readDoc, readProjectDoc, resolveLocalPath } from './localStore';
import {
  loadAssetSnapshot,
  checkStoryboardReadiness,
  appendReferenceClause,
  isNonCharacterEntity,
} from './sceneReadiness';
import {
  loadProjectGenerationSettings,
  loadEffectiveArtStylePrompt,
  applyArtStyleConstraint,
} from './projectSettings';
import { persistGeneratedMedia } from './localMedia';
import { applySceneMediaPatch } from './frameHistory';
import {
  buildConsistencyPrompt,
  parseConsistencyVerdict,
  collectMismatchIssues,
  buildCorrectionClause,
  verdictNeedsRegen,
  type ConsistencyCharacterVerdict,
} from './characterConsistencyModel';
import { toErrorMessage } from '../utils/errorMessage';

export interface ConsistencyCharacterResult extends ConsistencyCharacterVerdict {
  refUrl?: string;
}

export interface ConsistencyReport {
  /** 是否真正完成了一次模型判定（false 表示跳过/无法判定，不阻断） */
  checked: boolean;
  similar: boolean | null;
  score: number | null;
  summary: string;
  characters: ConsistencyCharacterResult[];
  issues: string[];
  reason?: string;
  model?: string | null;
  frameUrl?: string | null;
}

export interface ConsistencyAttempt {
  attempt: number;
  frameUrl: string | null;
  similar: boolean | null;
  score: number | null;
  summary: string;
  issues: string[];
}

export interface ConsistencyRunResult extends ConsistencyReport {
  skipped?: boolean;
  blocked?: boolean;
  regenerated?: boolean;
  frameRegeneratedCount?: number;
  attempts?: ConsistencyAttempt[];
  error?: string;
}

interface SceneLike {
  id: number;
  description?: string;
  prompt_template?: string;
  first_frame_prompt?: string;
  video_prompt?: string;
  first_frame_url?: string | null;
  last_frame_url?: string | null;
  image_ref?: string | null;
  video_url?: string | null;
  variables?: { characters?: unknown; duration?: number };
}

const VISION_MODEL_PREFERENCE = [
  'qwen3.8-flash',
  'qwen3.6-flash',
  'qwen4-35b-a3b',
  'deepseek-v4.1-flash',
  'glm-5.4',
  'qwen3.7-plus',
  'qwen3.8-max',
  'qwen4-max',
  'deepseek-flash',
  'auto',
];

function namesOf(v: unknown): string[] {
  const arr = Array.isArray(v) ? v : v ? [v] : [];
  return arr
    .map((x: any) => String(typeof x === 'string' ? x : (x?.name ?? '')).trim())
    .filter(Boolean);
}

function normalizeUrl(v: unknown): string | null {
  const s = String(v ?? '').trim();
  return s || null;
}

async function loadScene(projectPath: string, storyboardId: number): Promise<SceneLike> {
  const doc = await readDoc<{ scenes?: SceneLike[] }>(projectPath, 'storyboards', { nextId: 1, scenes: [] } as any);
  const scene = (doc?.scenes || []).find((s) => Number(s?.id) === Number(storyboardId));
  if (!scene) throw new Error(`分镜 ${storyboardId} 不存在`);
  return scene;
}

/** 选视觉模型：显式指定 → 项目多模态/文本选择（若为多模态）→ 偏好便宜 flash 型号 → 任一多模态 */
export async function pickVisionModel(preferred?: string): Promise<OfflineModel | null> {
  const models = await getOfflineModels();
  const multimodal = models.filter((m) => m.type === 'MULTIMODAL');
  if (preferred) {
    const hit = await resolveModel(preferred);
    if (hit && hit.type === 'MULTIMODAL') return hit;
  }
  for (const name of VISION_MODEL_PREFERENCE) {
    const hit = multimodal.find((m) => m.model_name === name);
    if (hit) return hit;
  }
  return multimodal[0] || null;
}

async function pickImageModelForProject(projectId: number, preferred?: string): Promise<OfflineModel | null> {
  if (preferred) {
    const hit = await resolveModel(preferred);
    if (hit && hit.type === 'IMAGE') return hit;
  }
  try {
    const doc = await readProjectDoc<{ useModels?: Record<string, string> }>(projectId, 'aiModelSelection', { useModels: {} });
    const selected = doc?.useModels?.IMAGE;
    if (selected) {
      const hit = await resolveModel(selected);
      if (hit && hit.type === 'IMAGE') return hit;
    }
  } catch { /* 读不到项目模型选择时走兜底 */ }
  const all = (await getOfflineModels()).filter((m) => m.type === 'IMAGE');
  if (!all.length) return null;
  return (
    all.find((m) => /flash|mini/i.test(m.model_name))
    || all.find((m) => m.model_name === 'wan2.7-image')
    || all.find((m) => m.model_name === 'happywan')
    || all[0]
  );
}

/**
 * 仅判定首帧与角色参考图是否相似（不生成、不改写分镜）。
 * frameUrl 可覆盖（用于测试/外部审核指定画面）。
 */
export async function evaluateCharacterConsistency(
  projectId: number,
  storyboardId: number,
  opts: { frameUrl?: string; modelName?: string } = {},
): Promise<ConsistencyReport> {
  const projectPath = await resolveLocalPath(projectId);
  if (!projectPath) throw new Error('未找到本地工程目录，无法校验角色一致性');
  const scene = await loadScene(projectPath, storyboardId);

  const base: ConsistencyReport = {
    checked: false,
    similar: null,
    score: null,
    summary: '',
    characters: [],
    issues: [],
    frameUrl: null,
  };

  const frameUrl = normalizeUrl(opts.frameUrl) || normalizeUrl(scene.first_frame_url) || normalizeUrl(scene.image_ref);
  if (!frameUrl) return { ...base, reason: '首帧未生成，跳过角色一致性校验' };

  const names = namesOf(scene.variables?.characters).filter((n) => !isNonCharacterEntity(n));
  if (!names.length) return { ...base, frameUrl, reason: '该分镜未引用角色，无需校验' };

  const snapshot = await loadAssetSnapshot(projectId);
  if (!snapshot) return { ...base, frameUrl, reason: '读取工程资产失败，跳过角色一致性校验' };

  const chars: Array<{ name: string; refUrl: string }> = [];
  for (const name of names) {
    const hit = snapshot.characters.find((c) => c.name.trim().toLowerCase() === name.toLowerCase());
    const refUrl = normalizeUrl(hit?.refUrl) || normalizeUrl(hit?.views?.front);
    if (!hit || !refUrl) {
      return { ...base, frameUrl, reason: `角色「${name}」缺少定妆参考图，跳过角色一致性校验` };
    }
    chars.push({ name, refUrl });
  }

  const model = await pickVisionModel(opts.modelName);
  if (!model) return { ...base, frameUrl, reason: '未配置支持图像理解的多模态模型，跳过角色一致性校验' };

  try {
    const converted = await toVisionImageUrls([frameUrl, ...chars.map((c) => c.refUrl)]);
    const frameData = converted[0]?.dataUrl;
    if (!frameData) {
      return { ...base, frameUrl, model: model.model_name, reason: `读取首帧图片失败：${converted[0]?.error || '未知错误'}` };
    }
    const refItems: Array<{ name: string; imageIndex: number; dataUrl: string; refUrl: string }> = [];
    chars.forEach((c, i) => {
      const dataUrl = converted[i + 1]?.dataUrl;
      if (dataUrl) refItems.push({ name: c.name, imageIndex: i + 2, dataUrl, refUrl: c.refUrl });
    });
    if (!refItems.length) {
      return { ...base, frameUrl, model: model.model_name, reason: '读取角色参考图失败，跳过角色一致性校验' };
    }

    const prompt = buildConsistencyPrompt(refItems.map((r) => ({ name: r.name, imageIndex: r.imageIndex })), 1);
    const content: any[] = [
      { type: 'text', text: prompt },
      { type: 'text', text: '图片1（待审核画面）：' },
      { type: 'image_url', image_url: { url: frameData } },
    ];
    for (const ref of refItems) {
      content.push({ type: 'text', text: `图片${ref.imageIndex}（角色「${ref.name}」定妆参考图）：` });
      content.push({ type: 'image_url', image_url: { url: ref.dataUrl } });
    }

    const { content: rawText } = await chatText({
      model,
      temperature: 0.1,
      maxTokens: 900,
      messages: [
        { role: 'system', content: '你是严谨的动画角色一致性审核员，只输出 JSON。' },
        { role: 'user', content },
      ],
    });
    const verdict = parseConsistencyVerdict(rawText, chars.map((c) => c.name));
    if (!verdict) {
      return {
        ...base,
        frameUrl,
        model: model.model_name,
        reason: '一致性判定结果无法解析，跳过本次校验',
      };
    }

    const characters: ConsistencyCharacterResult[] = verdict.characters.map((c) => ({
      ...c,
      refUrl: refItems.find((r) => r.name.toLowerCase() === c.name.toLowerCase())?.refUrl,
    }));
    return {
      checked: true,
      similar: verdict.similar,
      score: verdict.score,
      summary: verdict.summary,
      characters,
      issues: collectMismatchIssues(verdict),
      model: model.model_name,
      frameUrl,
    };
  } catch (err) {
    console.warn('[characterConsistency] 校验调用失败，跳过阻断:', err);
    return {
      ...base,
      frameUrl,
      model: model.model_name,
      reason: `一致性校验调用失败：${toErrorMessage(err) || '未知错误'}`,
    };
  }
}

export interface EnsureConsistencyOptions {
  /** 不相似时最多自动重出首帧次数（默认 2，范围 0-3） */
  maxRegenerations?: number;
  imageModel?: string;
  modelName?: string;
  aspectRatio?: string;
  resolution?: string;
  onProgress?: (message: string) => void;
}

/**
 * 出视频前置：校验角色一致性，不一致则自动重出首帧并复检。
 * 返回结果里 blocked=true 表示重出后仍不一致（或无法重出），调用方应阻断视频生成。
 */
export async function ensureCharacterConsistentBeforeVideo(
  projectId: number,
  storyboardId: number,
  opts: EnsureConsistencyOptions = {},
): Promise<ConsistencyRunResult> {
  const projectPath = await resolveLocalPath(projectId);
  if (!projectPath) throw new Error('未找到本地工程目录，无法校验角色一致性');
  const scene = await loadScene(projectPath, storyboardId);

  const emptyRun: ConsistencyRunResult = {
    checked: false,
    similar: null,
    score: null,
    summary: '',
    characters: [],
    issues: [],
    skipped: true,
    blocked: false,
    regenerated: false,
    frameRegeneratedCount: 0,
    attempts: [],
  };

  // 资产/提示词未就绪时交由既有门禁给出缺失清单（这里不重复报错、不产生模型调用）
  const readiness = await checkStoryboardReadiness(projectId, storyboardId, 'frame');
  if (!readiness || !readiness.ready) {
    return { ...emptyRun, reason: '资产或提示词未就绪，交由既有门禁处理' };
  }
  const firstFrame = normalizeUrl(scene.first_frame_url) || normalizeUrl(scene.image_ref);
  if (!firstFrame) {
    return { ...emptyRun, reason: '首帧尚未生成，交由既有门禁处理' };
  }

  let current = await evaluateCharacterConsistency(projectId, storyboardId, { modelName: opts.modelName });
  const attempts: ConsistencyAttempt[] = [];
  if (current.checked) {
    attempts.push({
      attempt: 0,
      frameUrl: current.frameUrl || firstFrame,
      similar: current.similar,
      score: current.score,
      summary: current.summary,
      issues: current.issues,
    });
  }
  if (!current.checked || current.similar === true) {
    return {
      ...current,
      skipped: !current.checked,
      blocked: false,
      regenerated: false,
      frameRegeneratedCount: 0,
      attempts,
    };
  }

  const rawMax = Number(opts.maxRegenerations);
  const maxRegens = Number.isFinite(rawMax) ? Math.max(0, Math.min(3, Math.round(rawMax))) : 2;
  const projectCharsDoc = await readDoc<{ items?: any[] }>(projectPath, 'characters', { nextId: 1, items: [] } as any);

  let count = 0;
  let lastError = '';
  while (verdictNeedsRegen(current) && count < maxRegens) {
    count += 1;
    try {
      opts.onProgress?.(`角色一致性不一致，正在重新生成首帧（第 ${count}/${maxRegens} 次）…`);
      const imageModel = await pickImageModelForProject(projectId, opts.imageModel);
      if (!imageModel) {
        lastError = '未找到可用的图片模型，无法自动重出首帧';
        break;
      }
      const settings = await loadProjectGenerationSettings(projectId);
      const artStyle = await loadEffectiveArtStylePrompt(projectId);
      const rawBase = String(
        scene.first_frame_prompt || scene.prompt_template || scene.description || scene.video_prompt || '',
      ).trim();
      if (!rawBase) {
        lastError = '首帧提示词为空，无法自动重出首帧';
        break;
      }
      const refs = readiness.references || [];
      let prompt = appendReferenceClause(rawBase, refs);
      prompt = applyArtStyleConstraint(prompt, artStyle);
      const descriptions = namesOf(scene.variables?.characters)
        .filter((n) => !isNonCharacterEntity(n))
        .map((name) => {
          const ch = (projectCharsDoc?.items || []).find(
            (c: any) => String(c?.name || '').trim().toLowerCase() === name.toLowerCase(),
          );
          return {
            name,
            appearance: ch ? String(ch.appearance || ch.base_appearance || ch.description || '') : '',
          };
        });
      const correction = buildCorrectionClause({ issues: current.issues, descriptions });
      prompt = `${prompt}${/[。.!！?？]$/.test(prompt) ? '' : '。'}${correction}`;

      const aspectRatio = opts.aspectRatio || settings.imageAspectRatio || undefined;
      const resolution = opts.resolution || settings.imageResolution || undefined;
      const img = await generateImage({
        model: imageModel,
        prompt,
        refImageUrls: refs.map((r) => r.url),
        aspectRatio,
        resolution,
      });
      const rawUrl = img.url || (img.b64 ? `data:image/png;base64,${img.b64}` : null);
      if (!rawUrl) throw new Error('图片模型未返回图片地址');
      const localUrl = await persistGeneratedMedia(projectId, rawUrl, 'frame');
      await applySceneMediaPatch(
        projectPath,
        storyboardId,
        { firstFrameUrl: localUrl, imageUrl: localUrl },
        { origin: 'ai_fix', prompt: rawBase, dispatchFrameRegenerated: true },
      );

      const recheck = await evaluateCharacterConsistency(projectId, storyboardId, {
        frameUrl: localUrl,
        modelName: opts.modelName,
      });
      current = recheck;
      if (recheck.checked) {
        attempts.push({
          attempt: count,
          frameUrl: localUrl,
          similar: recheck.similar,
          score: recheck.score,
          summary: recheck.summary,
          issues: recheck.issues,
        });
        if (recheck.similar === true) break;
      } else {
        // 复检无法判定：不再继续烧图，交由调用方放行
        break;
      }
    } catch (err) {
      // 付费生成失败不自动重试，交由调用方/用户决定
      lastError = toErrorMessage(err) || '自动重出首帧失败';
      break;
    }
  }

  const blocked = verdictNeedsRegen(current);
  return {
    ...current,
    skipped: false,
    blocked,
    regenerated: count > 0,
    frameRegeneratedCount: count,
    attempts,
    ...(lastError ? { error: lastError } : {}),
  };
}
