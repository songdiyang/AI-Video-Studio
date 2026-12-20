// 本地 API 服务
// 使用 Tauri 命令完成本地能力，不依赖任何后端服务器
// 非 Tauri 环境下降级为 localStorage 等浏览器原生能力（仅作本地实现，非联网后端）

import { makeUniqueName } from './uniqueName';
import { toErrorMessage } from '../utils/errorMessage';

// 类型定义
export interface AIModelConfig {
  provider: string;
  model_name: string;
  api_key: string;
  api_base?: string;
  /** 接口协议：openai=chat/completions 兼容（默认），anthropic=messages 兼容 */
  api_protocol?: 'openai' | 'anthropic';
  enabled?: boolean;
  is_default?: boolean;
  /** 桌面端：密钥已存入 DPAPI 保险箱，api_key 字段留空，读取时水合 */
  key_stored?: boolean;
}

export interface ProjectMetadata {
  schema_version?: number;
  id: string;
  name: string;
  description?: string;
  project_type: string;
  created_at: string;
  updated_at: string;
  thumbnail_path?: string;
  /** 工程文件夹绝对路径（本地 .jzp 工程） */
  path?: string;
}

export interface MediaFileInfo {
  id: string;
  file_name: string;
  file_path: string;
  file_type: string;
  file_size: number;
  mime_type: string;
  duration?: number;
  width?: number;
  height?: number;
  thumbnail_path?: string;
}

export interface CreateProjectParams {
  name: string;
  description?: string;
  project_type: string;
  /** 工程文件夹父目录；缺省为 文档\AI-Video-Studio作品 */
  parent_dir?: string | null;
}

// 检查是否为 Tauri 环境
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI__' in window;
}

// 动态导入 Tauri API
async function getTauriApi() {
  if (!isTauri()) {
    throw new Error('Not in Tauri environment');
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return { invoke };
}

// ==================== AI 模型配置 ====================
// 配置元数据（provider / model_name / api_base / 启用与默认标记）存 localStorage。
// 密钥本体：桌面端交给 Rust DPAPI 保险箱（app_docs/secrets/，按当前 Windows 用户加密），
// 配置里只留 key_stored 标记；listAIModelConfigs 读取时解密水合回 api_key，
// 下游请求代码（localAI 等）无感知。浏览器降级形态（非 Tauri）无系统凭据库可用，沿用 localStorage 明文。

const AI_CONFIGS_KEY = 'ai_model_configs';

// ==================== 密钥保险箱（Rust DPAPI） ====================

/** 密钥在保险箱中的名字：provider_model 清洗为字母数字与 -_ */
function secretKeyId(provider: string, modelName: string): string {
  return `ai_key_${provider}_${modelName}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200);
}

async function secretSet(name: string, value: string): Promise<void> {
  const { invoke } = await getTauriApi();
  await invoke('secret_set', { name, value });
}

async function secretGet(name: string): Promise<string | null> {
  const { invoke } = await getTauriApi();
  return await invoke<string | null>('secret_get', { name });
}

async function secretDelete(name: string): Promise<void> {
  const { invoke } = await getTauriApi();
  await invoke('secret_delete', { name });
}

// 各提供商默认 API Base（用于连接测试时未填写 api_base 的情况）
export const DEFAULT_API_BASES: Record<string, string> = {
  deepseek: 'https://api.deepseek.com/v1',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  qianwenai: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  openai: 'https://api.openai.com/v1',
  kling: 'https://api.klingai.com',
};

/** 是否为千问 MaaS 网关（OpenAI 兼容文本 + DashScope 原生媒体接口） */
export function isQianwenMaas(config: { provider?: string }): boolean {
  return (config.provider || '').toLowerCase() === 'qianwenai';
}

/** 获取模型的 API Base URL（去除末尾斜杠） */
export function getApiBase(config: AIModelConfig): string {
  return (config.api_base || DEFAULT_API_BASES[config.provider] || '').replace(/\/$/, '');
}

/** 千问 MaaS：从 OpenAI 兼容 base 推导 DashScope 原生根（图片/视频在 /api/v1 下） */
export function dashscopeRoot(base: string): string {
  const hit = /^(.*?)\/compatible-mode\/v1\/?$/.exec(base || '');
  return hit ? hit[1] : (base || '').replace(/\/$/, '');
}

function readAIConfigs(): AIModelConfig[] {
  try {
    const list = JSON.parse(localStorage.getItem(AI_CONFIGS_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writeAIConfigs(list: AIModelConfig[]): void {
  localStorage.setItem(AI_CONFIGS_KEY, JSON.stringify(list));
}

export async function saveAIModelKey(config: AIModelConfig): Promise<void> {
  const configs = readAIConfigs();
  const index = configs.findIndex((c) => c.provider === config.provider && c.model_name === config.model_name);
  // 桌面端：密钥本体进 DPAPI 保险箱，配置文档只留标记。
  // 空密钥提交（仅改元数据）不清空已有保险箱密钥。
  let stored: AIModelConfig = config;
  if (isTauri()) {
    if (config.api_key && config.api_key.trim()) {
      await secretSet(secretKeyId(config.provider, config.model_name), config.api_key.trim());
      stored = { ...config, api_key: '', key_stored: true };
    } else {
      stored = { ...config, api_key: '', key_stored: (index >= 0 ? configs[index].key_stored : undefined) ?? config.key_stored };
    }
  }
  if (index >= 0) {
    // 更新：保留原有的 enabled / is_default 标记
    configs[index] = {
      ...configs[index],
      ...stored,
      enabled: stored.enabled ?? configs[index].enabled,
      is_default: stored.is_default ?? configs[index].is_default,
    };
  } else {
    const isFirst = configs.length === 0;
    configs.push({ ...stored, enabled: stored.enabled ?? true, is_default: stored.is_default ?? isFirst });
  }
  writeAIConfigs(configs);
}
export async function listAIModelConfigs(): Promise<AIModelConfig[]> {
  const configs = readAIConfigs();
  if (!isTauri()) return configs;
  // 水合：从保险箱解密回 api_key
  const hydrated: AIModelConfig[] = [];
  for (const c of configs) {
    const keyId = secretKeyId(c.provider, c.model_name);
    if (c.key_stored) {
      try {
        const key = await secretGet(keyId);
        hydrated.push({ ...c, api_key: key ?? '' });
        continue;
      } catch (e) {
        console.warn('[localApi] 密钥水合失败:', e);
      }
    }
    hydrated.push(c);
  }
  return hydrated;
}

export async function deleteAIModelConfig(provider: string, modelName: string): Promise<void> {
  const configs = readAIConfigs();
  const wasDefault = configs.some((c) => c.provider === provider && c.model_name === modelName && c.is_default);
  const filtered = configs.filter((c) => !(c.provider === provider && c.model_name === modelName));
  if (wasDefault && filtered.length > 0 && !filtered.some((c) => c.is_default)) {
    const fallback = filtered.find((c) => c.enabled !== false) || filtered[0];
    fallback.is_default = true;
  }
  writeAIConfigs(filtered);
  // 配置删除后同步清掉保险箱里的密钥，不留孤儿密文
  if (isTauri()) {
    try {
      await secretDelete(secretKeyId(provider, modelName));
    } catch (e) {
      console.warn('[localApi] 保险箱密钥清理失败:', e);
    }
  }
}

// 更新启用 / 默认标记
export async function updateAIModelConfigFlags(
  provider: string,
  modelName: string,
  patch: { enabled?: boolean; is_default?: boolean },
): Promise<void> {
  const configs = readAIConfigs();
  const target = configs.find((c) => c.provider === provider && c.model_name === modelName);
  if (!target) return;
  if (patch.is_default === true) {
    // 全局唯一默认
    configs.forEach((c) => { c.is_default = false; });
    target.is_default = true;
    if (patch.enabled === undefined) target.enabled = true;
  }
  if (patch.is_default === false) {
    target.is_default = false;
  }
  if (typeof patch.enabled === 'boolean') {
    target.enabled = patch.enabled;
    if (!patch.enabled) target.is_default = false;
  }
  writeAIConfigs(configs);
}
export interface ConnectionTestResult {
  ok: boolean;
  status: 'success' | 'failed' | 'unknown';
  message: string;
  /** 详细错误信息（用于展示给用户） */
  detail?: string;
}

// 连接测试：向兼容 OpenAI 的 /models 端点发起轻量鉴权请求
export async function testAIModelConnection(config: AIModelConfig): Promise<ConnectionTestResult> {
  if (!config.api_key || !config.api_key.trim()) {
    return { ok: false, status: 'failed', message: 'API Key 为空' };
  }
  const base = getApiBase(config);
  if (!base) {
    return { ok: false, status: 'failed', message: '缺少 API Base，无法测试' };
  }
  const url = `${base.replace(/\/$/, '')}/models`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.api_key}` },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      return { ok: true, status: 'success', message: '连接成功，密钥有效' };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: 'failed', message: `鉴权失败（${res.status}），请检查密钥` };
    }
    if (res.status === 404) {
      return { ok: false, status: 'unknown', message: '端点不存在（404），该服务商可能不支持 /models' };
    }
    return { ok: false, status: 'failed', message: `请求失败（${res.status}）` };
  } catch (err: any) {
    const msg = err?.name === 'AbortError' ? '连接超时（8s）' : (err?.message || '网络错误 / CORS 受限');
    return { ok: false, status: 'unknown', message: `${msg}，无法从当前环境验证` };
  }
}

// ─── 分类别模型功能测试 ──────────────────────────────────────

/** 测试用的双色 PNG（64×64，左半红右半蓝）base64。
 *  图片是艺术创作的主链路：添加文本/多模态模型时发送该图并要求说出两个颜色，
 *  同时包含红与蓝才算通过——静默丢图或瞎猜的模型会露馅，不允许录入。 */
const TEST_IMAGE_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAU0lEQVR42u3PMQ0AAAgDMERMDv5VIAYJXHxNaqA1yav0vCoBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBgcsC6vSBAD9qCYMAAAAASUVORK5CYII=';

/** 将厂商（尤其火山方舟 Ark）常见业务错误转成中文可操作提示；无法识别时返回 null */
function humanizeApiError(status: number, raw: string): string | null {
  const s = raw.toLowerCase();
  if (s.includes('has not activated') || s.includes('not activated') || s.includes('modelnotopen') || s.includes('please activate') || s.includes('not been opened')) {
    return '模型未开通：该模型存在，但当前账号尚未在「火山方舟控制台 → 开通管理」开通其服务。请开通后重试，或改用已开通的模型。';
  }
  if (status === 401 || s.includes('invalid api key') || s.includes('incorrect api key') || s.includes('authentication')) {
    return 'API Key 无效或未授权，请检查密钥是否填写正确。';
  }
  if (status === 403 || s.includes('permission') || s.includes('forbidden')) {
    return '无访问权限：账号可能未获授权访问该模型或接口。';
  }
  if (status === 429 || s.includes('rate limit') || s.includes('too many requests') || s.includes('quota')) {
    return '触发限流或额度不足：请稍后重试，或检查账号额度/欠费。';
  }
  if (status === 404) {
    return '接口或模型不存在：请检查 API Base 与模型 ID 是否正确。';
  }
  return null;
}

/** 从错误响应体中提取可读信息，并尽量映射为中文可操作提示 */
async function extractErrorMessage(res: Response): Promise<string> {
  let raw = '';
  try {
    const body = await res.text();
    // 尝试解析 JSON 错误
    try {
      const json = JSON.parse(body);
      const msg = json?.error?.message || json?.message || json?.error?.code || json?.code;
      raw = msg ? String(msg) : body;
    } catch { /* 非 JSON */ raw = body; }
    if (raw.length > 300) raw = raw.slice(0, 300) + '…';
    if (!raw) raw = res.statusText;
  } catch {
    raw = res.statusText;
  }
  const hint = humanizeApiError(res.status, raw);
  return hint ? `${res.status}: ${hint}（原始信息：${raw}）` : `${res.status}: ${raw}`;
}

/** 通用 fetch 带超时 */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 15000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // 清理请求头中的非 ASCII 字符
    const cleanInit = { ...init };
    if (cleanInit.headers) {
      const headers = cleanInit.headers as Record<string, string>;
      const cleanHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(headers)) {
        // 移除所有非 ISO-8859-1 字符
        cleanHeaders[key] = value.replace(/[^\x00-\xFF]/g, '');
      }
      cleanInit.headers = cleanHeaders;
    }
    
    const res = await fetch(url, { ...cleanInit, signal: controller.signal });
    clearTimeout(timer);
    return res;
  } catch (err: any) {
    clearTimeout(timer);
    if (err?.name === 'AbortError') throw new Error(`请求超时（${timeoutMs / 1000}s）`);
    
    // 检测非 ISO-8859-1 字符错误
    if (err?.message?.includes('non ISO-8859-1')) {
      throw new Error('API 密钥包含非法字符（可能包含中文或特殊符号），请检查密钥是否正确复制');
    }
    
    throw err;
  }
}

/**
 * 通过 Tauri `ai_proxy`（Rust reqwest）代发厂商 HTTP 请求，规避 WebView/浏览器 CORS 限制；
 * 非 Tauri 环境或命令缺失（旧构建）时回退浏览器直连 fetchWithTimeout。
 * 返回标准 Response，调用方（res.ok / res.json() / extractErrorMessage）无需改动。
 */
async function proxyVendorFetch(url: string, init: RequestInit, timeoutMs = 15000): Promise<Response> {
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const headers = (init.headers || {}) as Record<string, string>;
      const res: any = await invoke('ai_proxy', {
        req: { url, method: init.method || 'POST', headers, body: typeof init.body === 'string' ? init.body : undefined },
      });
      const status = res?.status ?? 200;
      const bodyText = typeof res?.body === 'string' ? res.body : JSON.stringify(res?.body ?? null);
      return new Response(bodyText, { status, headers: { 'Content-Type': 'application/json' } });
    } catch (err) {
      // 仅当 ai_proxy 命令不存在时回退直连；其他错误继续抛出由上层捕获
      if (!/ai_proxy|command not found|unknown command/i.test(toErrorMessage(err) || '')) throw err;
    }
  }
  return fetchWithTimeout(url, init, timeoutMs);
}

/**
 * 文本/多模态模型测试：必须通过图像分析。
 * 图片是艺术创作的主链路——发送双色测试图（左红右蓝），回复需同时识别出红与蓝；
 * 不支持图片（400）或静默忽略图片（回答对不上颜色）的模型一律不允许录入。
 */
async function testTextModel(base: string, apiKey: string, modelId: string, protocol?: 'openai' | 'anthropic'): Promise<ConnectionTestResult> {
  const anthropic = protocol === 'anthropic';
  const url = anthropic ? `${base}/messages` : `${base}/chat/completions`;
  const headers: Record<string, string> = anthropic
    ? { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
  const question = '这张图片左半边和右半边分别是什么颜色？只回答两个颜色。';
  const visionContent = anthropic
    ? [
        { type: 'text', text: question },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TEST_IMAGE_BASE64 } },
      ]
    : [
        { type: 'text', text: question },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${TEST_IMAGE_BASE64}` } },
      ];
  try {
    const res = await proxyVendorFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: modelId, max_tokens: 200, messages: [{ role: 'user', content: visionContent }] }),
    });
    if (!res.ok) {
      const detail = await extractErrorMessage(res);
      if (res.status === 401) {
        return {
          ok: false, status: 'failed', message: 'API 密钥认证失败',
          detail: '请检查：\n1. API 密钥是否正确（没有多余空格）\n2. 密钥是否已过期或被撤销\n3. 账户是否有余额或配额\n\n原始错误: ' + detail,
        };
      }
      return { ok: false, status: 'failed', message: '图像分析测试失败：该模型不支持图像输入，无法录入', detail };
    }
    const data = await res.json();
    const reply = anthropic
      ? (Array.isArray(data?.content) ? data.content : []).filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('')
      : data?.choices?.[0]?.message?.content || '';
    const sawWarm = /(红|red|pink|crimson|scarlet|magenta)/i.test(reply);
    const sawCool = /(蓝|blue|navy|cyan|青|靛)/i.test(reply);
    if (!(sawWarm && sawCool)) {
      return {
        ok: false, status: 'failed',
        message: '图像分析测试未通过：模型没有正确识别测试图（可能静默忽略图片），无法录入',
        detail: `模型回复："${String(reply).slice(0, 80)}"（测试图左红右蓝，应同时说出红色与蓝色）`,
      };
    }
    return { ok: true, status: 'success', message: `图像分析测试通过，模型识别出测试图：${reply.slice(0, 60)}` };
  } catch (err) {
    return { ok: false, status: 'failed', message: '模型请求异常（图像分析测试未完成，不允许录入）', detail: toErrorMessage(err) || '网络错误' };
  }
}

/** 多模态模型测试：与文本测试同一口径——必须通过图像分析（颜色双校验） */
async function testMultimodalModel(base: string, apiKey: string, modelId: string, protocol?: 'openai' | 'anthropic'): Promise<ConnectionTestResult> {
  return testTextModel(base, apiKey, modelId, protocol);
}

/** 图片模型测试：请求生成一张极简图片；千问 MaaS 媒体接口走 DashScope 多模态生成 */
async function testImageModel(base: string, apiKey: string, modelId: string, provider?: string): Promise<ConnectionTestResult> {
  const maas = isQianwenMaas({ provider });
  const url = maas
    ? `${dashscopeRoot(base)}/api/v1/services/aigc/multimodal-generation/generation`
    : `${base}/images/generations`;
  // Seedream 全系要求成图面积 ≥ 921600 像素（256x256 会被方舟拒绝）；
  // 2K 是 Seedream 5.0 pro/flash、5.0 lite、4.5、4.0 共同支持的分辨率档位。
  const size = /^doubao-seedream/i.test(modelId) ? '2K' : '256x256';
  try {
    const res = await proxyVendorFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(maas
        ? { model: modelId, input: { messages: [{ role: 'user', content: [{ text: 'a red dot on white background' }] }] }, parameters: { size: '1024*1024', n: 1 } }
        : { model: modelId, prompt: 'a red dot on white background', n: 1, size }),
    }, 60000);
    if (res.ok) {
      return { ok: true, status: 'success', message: '图片模型测试通过，成功生成图片' };
    }
    const detail = await extractErrorMessage(res);
    return { ok: false, status: 'failed', message: '图片模型测试失败', detail };
  } catch (err) {
    return { ok: false, status: 'failed', message: '图片模型请求异常', detail: toErrorMessage(err) || '网络错误' };
  }
}

/** 视频模型测试：请求生成最低分辨率、最短时长的小猫走路视频，尽量少耗额度/时间 */
async function testVideoModel(base: string, apiKey: string, modelId: string, provider?: string): Promise<ConnectionTestResult> {
  const maas = isQianwenMaas({ provider });
  // Ark：POST /contents/generations/tasks；千问 MaaS：DashScope 异步 video-synthesis
  const url = maas
    ? `${dashscopeRoot(base)}/api/v1/services/aigc/video-generation/video-synthesis`
    : `${base}/contents/generations/tasks`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
  if (maas) headers['X-DashScope-Async'] = 'enable';
  try {
    const res = await proxyVendorFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(maas
        ? { model: modelId, input: { prompt: 'A small cat walking on a white floor, minimal quality' }, parameters: { size: '832*480', duration: 5 } }
        : {
            model: modelId,
            content: [{ type: 'text', text: 'A small cat walking on a white floor, minimal quality' }],
            // 测试统一用最低分辨率 + 最短时长（方舟 Seedance 全系最低 480p、最短 4s）
            resolution: '480p',
            duration: 4,
          }),
    }, 30000);
    if (res.ok || res.status === 202) {
      const data = await res.json().catch(() => null);
      const taskId = data?.output?.task_id || data?.id || data?.task_id || data?.data?.id;
      if (taskId || res.status === 202) {
        return { ok: true, status: 'success', message: '视频模型测试通过，视频生成任务已提交' };
      }
      return { ok: false, status: 'failed', message: '视频模型测试失败：端点已响应但未返回任务 ID', detail: JSON.stringify(data || {}).slice(0, 300) };
    }
    const detail = await extractErrorMessage(res);
    return { ok: false, status: 'failed', message: '视频模型测试失败', detail };
  } catch (err) {
    return { ok: false, status: 'failed', message: '视频模型请求异常', detail: toErrorMessage(err) || '网络错误' };
  }
}

/**
 * 按模型类别执行功能测试
 * @param category 模型类别
 * @param config 模型配置（含 provider / model_name / api_key / api_base）
 */
export async function testModelByCategory(
  category: 'text' | 'multimodal' | 'image' | 'video',
  config: AIModelConfig,
): Promise<ConnectionTestResult> {
  if (!config.api_key?.trim()) {
    return { ok: false, status: 'failed', message: 'API Key 为空' };
  }
  const base = getApiBase(config);
  if (!base) {
    return { ok: false, status: 'failed', message: '缺少 API Base，无法测试' };
  }
  const modelId = config.model_name;
  if (!modelId) {
    return { ok: false, status: 'failed', message: '未指定模型 ID' };
  }

  switch (category) {
    case 'text':
      return testTextModel(base, config.api_key, modelId, config.api_protocol);
    case 'multimodal':
      return testMultimodalModel(base, config.api_key, modelId, config.api_protocol);
    case 'image':
      return testImageModel(base, config.api_key, modelId, config.provider);
    case 'video':
      return testVideoModel(base, config.api_key, modelId, config.provider);
    default:
      return { ok: false, status: 'failed', message: `未知的模型类别: ${category}` };
  }
}

// ==================== 项目管理（本地 .jzp 工程） ====================
// 桌面端：工程 = 用户目录下的一个文件夹，内含 <名称>.jzp 清单文件，
//         注册表由 Rust 侧 recent_projects.json 维护。
// 浏览器开发模式：用 localStorage 模拟同样的形状，便于 UI 联调。

const BROWSER_PROJECTS_KEY = 'local_projects';

function readBrowserProjects(): ProjectMetadata[] {
  try {
    return JSON.parse(localStorage.getItem(BROWSER_PROJECTS_KEY) || '[]');
  } catch {
    return [];
  }
}

function writeBrowserProjects(list: ProjectMetadata[]) {
  localStorage.setItem(BROWSER_PROJECTS_KEY, JSON.stringify(list));
}

/**
 * 同名工程处理。
 *
 * 为什么必须消歧：工程列表只展示名称，重名会让人分不清点进去的是哪一个；
 * 更关键的是浏览器模拟模式下工程数据按 `local_project_data:<path>:<file>` 存放，
 * 而 path 早期由名称拼出——两个同名工程会落到同一份数据上互相串写。
 * Rust 侧只对**文件夹**追加了 `-1/-2`，显示名仍然重复，所以名称这一层在前端收口。
 *
 * `excludePath` 用于改名场景：不能把自己算作冲突项。
 */
async function uniqueProjectName(name: string, excludePath?: string): Promise<string> {
  const clean = String(name || '').trim();
  if (!clean) return clean;
  const taken = await listProjects().catch(() => [] as ProjectMetadata[]);
  const others = taken.filter((p) => !excludePath || p.path !== excludePath).map((p) => p.name);
  return makeUniqueName(clean, others) || clean;
}

export async function createProject(params: CreateProjectParams): Promise<ProjectMetadata> {
  const finalName = await uniqueProjectName(params.name);
  if (!isTauri()) {
    const now = new Date().toISOString();
    const list = readBrowserProjects();
    // id 同时充当 path 与数据键的一部分，必须唯一；同一毫秒连点时向后递增
    // （本地工程数值 ID 约定 ≥2e9，Date.now() 递增后仍满足）
    const taken = new Set(list.map((p) => p.id));
    let id = Date.now().toString();
    while (taken.has(id)) id = String(Number(id) + 1);
    const project: ProjectMetadata = {
      schema_version: 1,
      id,
      name: finalName,
      description: params.description,
      project_type: params.project_type,
      created_at: now,
      updated_at: now,
      // path 用 id 而非名称：同名工程必须是两份互不相干的存储
      path: `local://projects/${id}`,
    };
    list.unshift(project);
    writeBrowserProjects(list);
    return project;
  }
  const { invoke } = await getTauriApi();
  return await invoke('create_project', { params: { ...params, name: finalName } });
}

export async function listProjects(): Promise<ProjectMetadata[]> {
  if (!isTauri()) {
    return readBrowserProjects();
  }
  const { invoke } = await getTauriApi();
  return await invoke('list_projects');
}

/** 打开工程（校验清单 + 更新最近打开） */
export async function openProject(path: string): Promise<ProjectMetadata> {
  if (!isTauri()) {
    const project = readBrowserProjects().find((p) => p.path === path);
    if (!project) throw new Error(`工程不存在: ${path}`);
    return project;
  }
  const { invoke } = await getTauriApi();
  return await invoke('open_project', { path });
}

/** 已授过 asset 协议权限的工程路径（进程内去重，避免启动时重复 IPC） */
const grantedProjectScopes = new Set<string>();

/**
 * 授权工程 media/ 目录供 asset 协议读取。
 * 冷启动恢复上次工程时只读注册表清单、不会走 open_project，需显式补授权；
 * 失败（旧构建缺命令、路径失效）时静默跳过。
 */
export async function grantProjectScope(path: string): Promise<void> {
  if (!isTauri() || grantedProjectScopes.has(path)) {
    return;
  }
  // 先占位再发请求，避免并发调用重复 IPC；失败则回退占位以便下次重试
  grantedProjectScopes.add(path);
  try {
    const { invoke } = await getTauriApi();
    await invoke('grant_project_scope', { path });
  } catch (err: any) {
    grantedProjectScopes.delete(path);
    console.warn('[localApi] 授予工程 asset 协议权限失败:', err);
  }
}

// ==================== 系统夜间模式 ====================

/**
 * 查询 Windows 夜间模式是否开启。
 * 浏览器模式或旧构建缺命令时回退到系统深色偏好（prefers-color-scheme）。
 */
export async function getNightLightEnabled(): Promise<boolean> {
  if (!isTauri()) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  try {
    const { invoke } = await getTauriApi();
    return await invoke<boolean>('get_night_light_enabled');
  } catch (err) {
    console.warn('[localApi] 读取夜间模式状态失败，回退系统深色偏好:', err);
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
}

/**
 * 订阅夜间模式状态变化，返回取消订阅函数。
 * 浏览器模式下退化为监听 prefers-color-scheme 变化。
 */
export async function onNightLightChanged(handler: (enabled: boolean) => void): Promise<() => void> {
  if (!isTauri()) {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = (e: MediaQueryListEvent) => handler(e.matches);
    mediaQuery.addEventListener('change', listener);
    return () => mediaQuery.removeEventListener('change', listener);
  }

  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen<boolean>('night-light-changed', (e) => handler(e.payload));
    return unlisten;
  } catch (err) {
    console.warn('[localApi] 订阅夜间模式变化失败:', err);
    return () => {};
  }
}

/**
 * 新建窗口（同进程多窗口）。传 path 则直接绑定该工程，不传则开空白独立窗口。
 * 浏览器模式退化为新标签页，URL 参数与 Tauri 窗口一致。
 */
export async function openProjectWindow(path?: string | null, title?: string): Promise<void> {
  if (!isTauri()) {
    const url = new URL(window.location.href);
    url.searchParams.set('window', 'detached');
    if (path) url.searchParams.set('windowProject', path);
    else url.searchParams.delete('windowProject');
    window.open(url.toString(), '_blank', 'noopener');
    return;
  }
  const { invoke } = await getTauriApi();
  await invoke('open_project_window', { path: path || null, title: title ?? null });
}

/** 注册一个已存在的工程文件夹或其 project.json */
export async function registerProject(path: string): Promise<ProjectMetadata> {
  if (!isTauri()) {
    throw new Error('浏览器模式不支持注册本地工程');
  }
  const { invoke } = await getTauriApi();
  return await invoke('register_project', { path });
}

/** 导入 .jzp 工程包（解包到作品目录并注册；同一清单 id 已注册则直接打开） */
export async function importProjectPackage(path: string, parentDir?: string | null): Promise<ProjectMetadata> {
  if (!isTauri()) {
    throw new Error('浏览器模式不支持导入 .jzp 工程包');
  }
  const { invoke } = await getTauriApi();
  return await invoke('import_project_package', { path, parentDir: parentDir ?? null });
}

/** 把工程打包为 .jzp（ZIP：project.json + data/ + media/） */
export async function exportProjectPackage(projectPath: string, destPath: string): Promise<string> {
  if (!isTauri()) {
    throw new Error('浏览器模式不支持导出 .jzp 工程包');
  }
  const { invoke } = await getTauriApi();
  return await invoke('export_project_package', { projectPath, destPath });
}

/** 取走双击 .jzp 后待打开的工程路径（前端就绪时调用） */
export async function takePendingProject(): Promise<string | null> {
  if (!isTauri()) return null;
  const { invoke } = await getTauriApi();
  return await invoke('take_pending_project');
}

/** 注册 .jzp 文件关联到当前程序（Windows；免安装/开发环境也可用） */
export async function registerJzpAssociation(): Promise<string> {
  if (!isTauri()) {
    throw new Error('仅桌面端支持注册文件关联');
  }
  const { invoke } = await getTauriApi();
  return await invoke('register_jzp_association');
}

/** 移除工程（仅注销 / 或连文件一起删除） */
export async function deleteProject(path: string, deleteFiles = false): Promise<void> {
  if (!isTauri()) {
    writeBrowserProjects(readBrowserProjects().filter((p) => p.path !== path));
    return;
  }
  const { invoke } = await getTauriApi();
  return await invoke('delete_project', { path, deleteFiles });
}

/** 更新工程清单的名称/描述（原地覆写 .jzp） */
export async function updateProjectManifest(
  projectPath: string,
  patch: { name?: string; description?: string },
): Promise<ProjectMetadata> {
  // 改名同样走同名消歧：excludePath 把自己排除掉，改成原名不会莫名多出 " (2)"
  const finalName = patch.name?.trim() ? await uniqueProjectName(patch.name, projectPath) : patch.name;
  if (!isTauri()) {
    const list = readBrowserProjects();
    const project = list.find((p) => p.path === projectPath);
    if (!project) throw new Error(`工程不存在: ${projectPath}`);
    if (finalName?.trim()) project.name = finalName.trim();
    if (patch.description !== undefined) project.description = patch.description;
    project.updated_at = new Date().toISOString();
    writeBrowserProjects(list);
    return project;
  }
  const { invoke } = await getTauriApi();
  return await invoke('update_project_manifest', {
    projectPath,
    name: finalName ?? null,
    description: patch.description ?? null,
  });
}

/** 写入工程 data/ 目录下的 JSON 数据文件 */
export async function saveProjectData(projectPath: string, fileName: string, content: string): Promise<void> {
  if (!isTauri()) {
    localStorage.setItem(`local_project_data:${projectPath}:${fileName}`, content);
    return;
  }
  const { invoke } = await getTauriApi();
  return await invoke('save_project_data', { projectPath, fileName, content });
}

/** 读取工程 data/ 目录下的 JSON 数据文件（不存在返回 null） */
export async function loadProjectData(projectPath: string, fileName: string): Promise<string | null> {
  if (!isTauri()) {
    return localStorage.getItem(`local_project_data:${projectPath}:${fileName}`);
  }
  const { invoke } = await getTauriApi();
  return await invoke('load_project_data', { projectPath, fileName });
}

/** 读应用级数据文档（应用数据目录 app_docs/<name>；浏览器模式返回 null） */
export async function readAppDoc(name: string): Promise<string | null> {
  if (!isTauri()) return null;
  const { invoke } = await getTauriApi();
  return await invoke<string | null>('read_app_doc', { name });
}

/** 写应用级数据文档（临时文件 + 原子替换；浏览器模式为空操作） */
export async function writeAppDoc(name: string, content: string): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await getTauriApi();
  await invoke('write_app_doc', { name, content });
}

/** 默认工程根目录（新建对话框预填） */
export async function getDefaultProjectsRoot(): Promise<string> {
  if (!isTauri()) {
    return '文档/AI-Video-Studio作品（浏览器模拟）';
  }
  const { invoke } = await getTauriApi();
  return await invoke('get_default_projects_root');
}

/** localStorage 键：用户自定义的默认工程根目录（空表示使用系统默认） */
const PROJECTS_ROOT_KEY = 'local_default_projects_root';

/** 读取用户设置的默认工程根目录（空串表示沿用系统默认） */
export function getProjectsRootOverride(): string {
  try {
    return localStorage.getItem(PROJECTS_ROOT_KEY) || '';
  } catch {
    return '';
  }
}

/** 设置默认工程根目录（传空串恢复系统默认） */
export function setProjectsRootOverride(dir: string): void {
  try {
    const v = (dir || '').trim();
    if (v) localStorage.setItem(PROJECTS_ROOT_KEY, v);
    else localStorage.removeItem(PROJECTS_ROOT_KEY);
  } catch {
    // 忽略持久化失败
  }
}

/** 生效的工程根目录：优先用户设置，否则系统默认 */
export async function getEffectiveProjectsRoot(): Promise<string> {
  const override = getProjectsRootOverride();
  if (override) return override;
  return getDefaultProjectsRoot();
}


// ==================== 文件操作 ====================

export async function selectFile(title: string, filters?: { name: string; extensions: string[] }[]): Promise<string | null> {
  if (!isTauri()) {
    console.warn('Not in Tauri environment, file selection not available');
    return null;
  }
  const { open } = await import('@tauri-apps/plugin-dialog');
  const result = await open({
    title,
    filters: filters?.map(f => ({ name: f.name, extensions: f.extensions })),
    multiple: false,
  });
  return result as string | null;
}

/** 保存文件对话框（打包导出等场景） */
export async function saveFile(title: string, defaultPath?: string, filters?: { name: string; extensions: string[] }[]): Promise<string | null> {
  if (!isTauri()) {
    console.warn('Not in Tauri environment, save dialog not available');
    return null;
  }
  const { save } = await import('@tauri-apps/plugin-dialog');
  const result = await save({
    title,
    defaultPath,
    filters: filters?.map(f => ({ name: f.name, extensions: f.extensions })),
  });
  return (result as string | null) ?? null;
}
export async function selectDirectory(title: string): Promise<string | null> {
  if (!isTauri()) {
    console.warn('Not in Tauri environment, directory selection not available');
    return null;
  }
  const { open } = await import('@tauri-apps/plugin-dialog');
  const result = await open({
    title,
    directory: true,
  });
  return result as string | null;
}