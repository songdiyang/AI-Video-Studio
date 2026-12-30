// 离线 AI 直连层（localAI）
//
// 桌面离线模式下，前端直接使用用户在「AI 模型配置」中保存的密钥，
// 按各厂商协议直连 HTTPS 端点完成 文本 / 出图 / 出视频 调用。
// 端点与请求体逻辑移植自原后端 customHandlers（seedream / seedance / kling / deepseek，backend 目录已删除）。
//
// CORS 回退：若浏览器内核（WebView）对某些端点存在跨域限制，则通过 Tauri Rust 命令
// `ai_proxy`（http 插件）代为转发；可灵 JWT 的 HS256 签名因涉及 SecretKey 一律走 Rust `kling_sign_jwt`。

import { isTauri, getApiBase, dashscopeRoot, isQianwenMaas } from './localApi';
import { listAIModelConfigs, AIModelConfig } from './localApi';
import type { HttpStep, PollSpec, TaskStep, TaskPlan } from './queueTypes';
import { toErrorMessage } from '../utils/errorMessage';

export type AICategory = 'TEXT' | 'IMAGE' | 'VIDEO' | 'MULTIMODAL';

export interface OfflineModel extends AIModelConfig {
  type: AICategory;
  supportedAspectRatios: string[];
  /** 视频模型能力（仅 type==='VIDEO' 时填充） */
  videoCapability?: VideoModelCapability;
}

const DEFAULT_RATIOS_TEXT = ['16:9', '9:16', '1:1', '4:3', '3:4'];

// ==================== 视频模型能力表（数据源：火山方舟 Seedance model-list 文档） ====================

/** 视频模型可切换能力：分辨率 / 时长范围 / 输出格式（方舟 Seedance 帧率固定 24fps，不做切换） */
export interface VideoModelCapability {
  resolutions: string[];
  minDuration: number;
  maxDuration: number;
  formats: string[];
}

/** 保守默认（未知或其他 video 模型） */
export const DEFAULT_VIDEO_CAPABILITY: VideoModelCapability = {
  resolutions: ['480p', '720p', '1080p'],
  minDuration: 4,
  maxDuration: 12,
  formats: ['mp4'],
};

/**
 * 已知方舟视频模型能力映射（按 model_name 子串匹配）。
 * 顺序敏感：更具体的子型号（fast/mini/带日期后缀）须排在通用前缀之前，避免被误吞。
 */
const VIDEO_MODEL_CAPABILITIES: Array<{ match: string; capability: VideoModelCapability }> = [
  {
    match: 'seedance-2-5',
    capability: { resolutions: ['480p', '720p', '1080p'], minDuration: 4, maxDuration: 30, formats: ['mp4', 'mov'] },
  },
  {
    match: 'seedance-2-0-fast',
    capability: { resolutions: ['480p', '720p'], minDuration: 4, maxDuration: 15, formats: ['mp4'] },
  },
  {
    match: 'seedance-2-0-mini',
    capability: { resolutions: ['480p', '720p'], minDuration: 4, maxDuration: 15, formats: ['mp4'] },
  },
  {
    match: 'seedance-2-0-260128',
    capability: { resolutions: ['480p', '720p', '1080p', '4k'], minDuration: 4, maxDuration: 15, formats: ['mp4'] },
  },
  {
    match: 'seedance-1-0-pro-fast',
    capability: { resolutions: ['480p', '720p', '1080p'], minDuration: 2, maxDuration: 12, formats: ['mp4'] },
  },
  {
    match: 'seedance-1-0-pro',
    capability: { resolutions: ['480p', '720p', '1080p'], minDuration: 2, maxDuration: 12, formats: ['mp4'] },
  },
  {
    // 千问 MaaS（DashScope 万相）：时长档位以官方 5s/10s 为主，按 5-10s 保守约束
    match: 'wan3.0-video',
    capability: { resolutions: ['480p', '720p', '1080p'], minDuration: 5, maxDuration: 10, formats: ['mp4'] },
  },
  {
    match: 'happyhorse',
    capability: { resolutions: ['480p', '720p', '1080p'], minDuration: 5, maxDuration: 10, formats: ['mp4'] },
  },
];

/** 依据模型名解析视频能力，命中已知方舟型号返回其能力，否则回退保守默认 */
export function getVideoModelCapabilities(modelName: string): VideoModelCapability {
  const n = (modelName || '').toLowerCase();
  const hit = VIDEO_MODEL_CAPABILITIES.find((e) => n.includes(e.match));
  return hit ? hit.capability : DEFAULT_VIDEO_CAPABILITY;
}

// ==================== 视频输出格式偏好（软件设置，localStorage 持久化） ====================

const VIDEO_OUTPUT_FORMAT_KEY = 'video_output_format';

/** 读取用户偏好的视频输出格式，默认 mp4 */
export function getPreferredVideoFormat(): string {
  try {
    const v = localStorage.getItem(VIDEO_OUTPUT_FORMAT_KEY);
    return v === 'mov' ? 'mov' : 'mp4';
  } catch {
    return 'mp4';
  }
}

/** 保存用户偏好的视频输出格式（仅接受 mp4/mov） */
export function setPreferredVideoFormat(fmt: string): void {
  try {
    localStorage.setItem(VIDEO_OUTPUT_FORMAT_KEY, fmt === 'mov' ? 'mov' : 'mp4');
  } catch {
    // ignore
  }
}

// ==================== 文件上传 API ====================

/** 文件上传响应 */
interface FileUploadResponse {
  id: string;
  object: 'file';
  bytes: number;
  created_at: number;
  filename: string;
  purpose: string;
  expires_at?: number;
}

/**
 * 上传文件到 AI 服务（DeepSeek / 豆包等）
 * @param file 文件对象
 * @param model 模型配置
 * @returns file_id
 */
export async function uploadFileToAI(file: File, model: OfflineModel): Promise<string> {
  const base = getApiBase(model);
  const apiKey = model.api_key;
  
  if (!apiKey) {
    throw new Error('API Key 未配置');
  }

  // 构建 FormData
  const formData = new FormData();
  formData.append('file', file);
  formData.append('purpose', 'user_data'); // DeepSeek 使用 user_data

  // 根据提供商选择上传端点
  const provider = model.provider.toLowerCase();
  let uploadUrl = '';
  
  if (provider.includes('deepseek')) {
    uploadUrl = `${base}/files`;
  } else if (provider.includes('doubao') || provider.includes('volces')) {
    uploadUrl = `${base}/files`;
  } else {
    throw new Error(`提供商 ${model.provider} 暂不支持文件上传`);
  }

  try {
    const response = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`文件上传失败: ${response.status} ${error}`);
    }

    const data: FileUploadResponse = await response.json();
    return data.id;
  } catch (error) {
    console.error('[File Upload] 上传失败:', error);
    throw new Error(`文件上传失败: ${toErrorMessage(error)}`);
  }
}

/**
 * 判断是否应该使用文件上传 API（而不是 Base64）
 * @param file 文件对象
 * @param model 模型配置
 * @returns 是否使用文件上传
 */
export function shouldUseFileUpload(file: File, model: OfflineModel): boolean {
  const provider = model.provider.toLowerCase();
  
  // 只有 DeepSeek 和豆包支持文件上传
  const supportsUpload = provider.includes('deepseek') || provider.includes('doubao') || provider.includes('volces');
  if (!supportsUpload) return false;

  // 文件大于 5MB 时使用文件上传
  const MAX_BASE64_SIZE = 5 * 1024 * 1024; // 5MB
  return file.size > MAX_BASE64_SIZE;
}

/** 依据模型名/提供商推断能力类别（Ark 同域下靠模型名区分 文本/图/视频） */
export function inferCategory(modelName: string, provider: string): AICategory {
  const n = (modelName || '').toLowerCase();
  const p = (provider || '').toLowerCase();
  
  // IMAGE 模型
  if (n.includes('seedream') || /(^|[^a-z])image([^a-z]|$)/.test(n) || n.includes('t2i') || n.includes('i2i') || n.includes('dall-e')) return 'IMAGE';
  // 千问 MaaS 的图片模型：happywan 名称看不出类别，单独识别
  if (p.includes('qianwenai') && n.startsWith('happywan')) return 'IMAGE';
  
  // VIDEO 模型
  if (n.includes('seedance') || p.includes('kling') || n.includes('video') || n.includes('i2v') || n.includes('t2v') || n.includes('r2v') || n.includes('sora') || n.includes('cogvideo') || n.includes('vidu')) return 'VIDEO';
  
  // MULTIMODAL 模型（支持文本+图像/视频输入）
  // 千问 MaaS 网关文本模型实测支持图像理解（2026-12 实测；qwen3.7-max 与 deepseek-v4-pro 不收图）
  if (p.includes('qianwenai')) {
    const vision = new Set(['auto', 'qwen4-max', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus', 'qwen3.6-flash',
      'qwen4-35b-a3b', 'deepseek-v4.1-flash', 'glm-5.4']);
    if (vision.has(n)) return 'MULTIMODAL';
  }
  if (
    n.includes('vision') || 
    n.includes('multimodal') || 
    n.includes('-vl') || 
    n.includes('imageunderstanding') ||
    n.includes('reasoner') || // DeepSeek Reasoner 是多模态模型
    (p.includes('deepseek') && n.includes('flash')) || // V4.x Flash 系列支持图像理解（官方文档）
    n.includes('gpt-4o') || // GPT-4o 系列是多模态
    n.includes('gpt-4-vision') ||
    n.includes('glm-4v') || // 智谱 GLM-4V 系列
    n.includes('qwen-vl') // 通义千问 VL 系列
  ) return 'MULTIMODAL';
  
  // 默认为 TEXT 模型
  return 'TEXT';
}


/** 获取离线可用模型目录（由用户本地已保存且启用的配置推导） */
export async function getOfflineModels(): Promise<OfflineModel[]> {
  const configs = await listAIModelConfigs();
  return configs
    .filter((c) => c.enabled !== false && c.api_key)
    .map((c) => {
      const type = inferCategory(c.model_name, c.provider);
      return {
        ...c,
        type,
        supportedAspectRatios: type === 'TEXT' ? [] : DEFAULT_RATIOS_TEXT,
        videoCapability: type === 'VIDEO' ? getVideoModelCapabilities(c.model_name) : undefined,
      };
    });
}

/** 按模型名解析配置（跨 provider 唯一名匹配，其次 model_name 子串匹配） */
export async function resolveModel(modelName: string): Promise<OfflineModel | null> {
  const models = await getOfflineModels();
  if (!modelName) return models[0] || null;
  return (
    models.find((m) => m.model_name === modelName) ||
    models.find((m) => m.model_name.toLowerCase().includes(modelName.toLowerCase())) ||
    models.find((m) => modelName.toLowerCase().includes(m.model_name.toLowerCase())) ||
    null
  );
}

// ==================== HTTP 传输（直连 or ai_proxy 回退） ====================

export interface VendorRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** 发起对厂商的 HTTP 调用；Tauri 下优先用 Rust ai_proxy 规避 CORS，失败再直连。 */
async function vendorFetch(req: VendorRequest): Promise<any> {
  const payload = {
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
  };

  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const res: any = await invoke('ai_proxy', { req: payload });
      // Rust 侧返回 { status, body(text) }
      const status = res?.status ?? 200;
      const text = typeof res?.body === 'string' ? res.body : JSON.stringify(res?.body ?? null);
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (status >= 200 && status < 300) return data;
      throw new Error(extractErrorMessage(data) || `HTTP ${status}`);
    } catch (err) {
      // ai_proxy 命令未实现（旧构建）→ 回退浏览器直连
      if (/ai_proxy|command not found|unknown command/i.test(toErrorMessage(err) || '')) {
        return directFetch(req);
      }
      throw err;
    }
  }
  return directFetch(req);
}

async function directFetch(req: VendorRequest): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180000);
  try {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) throw new Error(extractErrorMessage(data) || `HTTP ${res.status}`);
    return data;
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new Error('AI 请求超时（180秒）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function extractErrorMessage(data: any): string | null {
  if (!data) return null;
  if (typeof data === 'string') return data.slice(0, 200);
  return data?.error?.message || data?.message || data?.msg || null;
}

// ==================== 可灵 JWT（Rust 签名） ====================
async function klingAuth(apiKey: string): Promise<string> {
  if (!isTauri()) {
    throw new Error('可灵 API 需在桌面端通过本地 Rust 命令签名 JWT');
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return (await invoke('kling_sign_jwt', { apiKey })) as string;
}

// ==================== 文本对话 ====================
export interface ChatResult {
  content: string;
  usage?: { input_tokens: number; output_tokens: number; total_tokens: number } | null;
}

/** 把内部消息 content（字符串或多模态数组）转为 OpenAI chat/completions 的 content 形状 */
function toOpenAiContent(content: unknown): unknown {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c: any) => {
      if (c.type === 'input_image' || c.type === 'image') {
        return { type: 'image_url', image_url: { url: c.image_url || c.url || '' } };
      }
      if (c.type === 'image_url') {
        // 已是 OpenAI image_url 形状，原样透传
        return { type: 'image_url', image_url: { url: c.image_url?.url || c.url || '' } };
      }
      if (c.type === 'file') {
        // DeepSeek 文件引用：{ type:'file', file_id } 原样透传
        if (c.file_id) return { type: 'file', file_id: c.file_id };
        return c;
      }
      if (c.type === 'input_text' || c.type === 'text') {
        return { type: 'text', text: c.text || '' };
      }
      return { type: 'text', text: typeof c === 'string' ? c : JSON.stringify(c) };
    });
  }
  return String(content ?? '');
}

function extractUsageFromData(data: any): ChatResult['usage'] {
  const u = data?.usage;
  if (!u) return null;
  const input = u.prompt_tokens || u.input_tokens || 0;
  const output = u.completion_tokens || u.output_tokens || 0;
  return { input_tokens: input, output_tokens: output, total_tokens: u.total_tokens || input + output };
}

// ---- Anthropic messages 协议（api_protocol === 'anthropic'）----
// 与 OpenAI 的差异：system 是顶层字段、content 用 block 数组、鉴权用 x-api-key + anthropic-version。

function toAnthropicBlocks(content: unknown): any {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  const blocks: any[] = [];
  for (const c of content as any[]) {
    if (!c) continue;
    if (c.type === 'input_text' || c.type === 'text') {
      blocks.push({ type: 'text', text: String(c.text ?? '') });
    } else if (c.type === 'input_image' || c.type === 'image' || c.type === 'image_url') {
      const url = String(c.image_url?.url || c.image_url || c.url || '');
      const data = /^data:(image\/[\w.+-]+);base64,(.+)$/i.exec(url);
      if (data) blocks.push({ type: 'image', source: { type: 'base64', media_type: data[1], data: data[2] } });
      else if (url) blocks.push({ type: 'text', text: `[图片：${url}]` });
    } else if (typeof c === 'string') {
      blocks.push({ type: 'text', text: c });
    }
  }
  return blocks.length ? blocks : '';
}

function splitAnthropicMessages(messages: Array<{ role: string; content: unknown }>): {
  system?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: any }>;
} {
  const systemParts: string[] = [];
  const rest: Array<{ role: 'user' | 'assistant'; content: any }> = [];
  for (const m of messages) {
    if (m.role === 'system') {
      const text = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content) ? m.content.map((c: any) => c?.text || '').join('') : String(m.content ?? '');
      if (text) systemParts.push(text);
      continue;
    }
    rest.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: toAnthropicBlocks(m.content) });
  }
  return { system: systemParts.join('\n\n') || undefined, messages: rest };
}

function extractAnthropicText(data: any): string {
  const blocks = Array.isArray(data?.content) ? data.content : [];
  return blocks.filter((b: any) => b?.type === 'text').map((b: any) => b.text || '').join('');
}

/** 输出 token 缺省上限：OpenAI 兼容厂商普遍支持到 8192，超限时再按报错降级 */
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const FALLBACK_MAX_OUTPUT_TOKENS = 4096;
/** 各模型被厂商告知的 max_tokens 上限（按 provider:model 缓存，避免每次都先撞一次上限） */
const maxTokensCaps = new Map<string, number>();

function maxTokensCacheKey(model: OfflineModel): string {
  return `${model.provider || ''}:${model.model_name || ''}`;
}

/**
 * 从「max_tokens 超出厂商上限」类报错里解析允许的最大值；非此类错误返回 null。
 * 例：integer above maximum value, expected a value <= 4096
 */
function parseRejectedMaxTokens(message: string): number | null {
  if (!/max_tokens|max_completion_tokens/i.test(message)) return null;
  if (!/max|maximum|exceed|above|too\s+large|limit|超过|上限|最大/i.test(message)) return null;
  const parsed = message.match(/(?:<=|≤|不超过|above)\s*(\d+)/i);
  const cap = parsed ? Number(parsed[1]) : NaN;
  return Number.isFinite(cap) && cap > 0 ? cap : FALLBACK_MAX_OUTPUT_TOKENS;
}

export async function chatText(opts: {
  model: OfflineModel;
  messages: Array<{ role: string; content: unknown }>;
  temperature?: number;
  /** 输出 token 上限；缺省 8192，厂商上限更低时自动降级重试 */
  maxTokens?: number;
}): Promise<ChatResult> {
  const base = getApiBase(opts.model);
  const anthropic = opts.model.api_protocol === 'anthropic';
  const cacheKey = maxTokensCacheKey(opts.model);
  const startMax = opts.maxTokens ?? maxTokensCaps.get(cacheKey) ?? DEFAULT_MAX_OUTPUT_TOKENS;

  const attempt = async (maxTokens: number): Promise<ChatResult> => {
    // ---- Anthropic messages 协议 ----
    if (anthropic) {
      const { system, messages } = splitAnthropicMessages(opts.messages);
      const data = await vendorFetch({
        url: `${base}/messages`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': opts.model.api_key, 'anthropic-version': '2023-06-01' },
        body: { model: opts.model.model_name, max_tokens: maxTokens, ...(system ? { system } : {}), messages, temperature: opts.temperature ?? 0.7, stream: false },
      });
      return { content: extractAnthropicText(data) || data?.output_text || '', usage: extractUsageFromData(data) };
    }
    const data = await vendorFetch({
      url: `${base}/chat/completions`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.model.api_key}` },
      body: {
        model: opts.model.model_name,
        messages: opts.messages.map((m) => ({ role: m.role, content: toOpenAiContent(m.content) })),
        max_tokens: maxTokens,
        temperature: opts.temperature ?? 0.7,
        stream: false,
      },
    });
    const content =
      data?.choices?.[0]?.message?.content ?? data?.output_text ?? '';
    return { content, usage: extractUsageFromData(data) };
  };

  try {
    return await attempt(startMax);
  } catch (err) {
    const rejected = opts.maxTokens ? null : parseRejectedMaxTokens(toErrorMessage(err) || '');
    if (!rejected || rejected >= startMax) throw err;
    maxTokensCaps.set(cacheKey, rejected);
    return attempt(rejected);
  }
}

/**
 * 台词配音（TTS）：OpenAI 兼容 /audio/speech。
 * 返回音频二进制（mp3）；模型不支持时抛错，由调用方如实告知用户。
 */
export async function synthesizeSpeech(opts: {
  model: OfflineModel;
  text: string;
  voice?: string;
}): Promise<Uint8Array> {
  const base = getApiBase(opts.model);
  if (!base) throw new Error('模型缺少 API Base，无法合成配音');
  const res = await fetch(`${base}/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.model.api_key}` },
    body: JSON.stringify({
      model: opts.model.model_name,
      input: opts.text,
      voice: opts.voice || 'alloy',
      response_format: 'mp3',
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(extractErrorMessage(errText) || `TTS 请求失败 (${res.status})`);
  }
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * 流式文本对话（SSE）。
 * 桌面端走 Rust `ai_proxy_stream`（部分厂商网关不给浏览器跨域放行，WebView 直连会秒失败）；
 * 浏览器降级形态直连 fetch。逐块回调 onDelta / onReasoning，返回累计文本。
 */
export async function chatTextStream(opts: {
  model: OfflineModel;
  messages: Array<{ role: string; content: unknown }>;
  temperature?: number;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  /** 输出 token 上限；缺省 8192，厂商上限更低时自动降级重试 */
  maxTokens?: number;
}): Promise<ChatResult> {
  const { model } = opts;
  const base = getApiBase(model);
  const anthropic = model.api_protocol === 'anthropic';
  const url = anthropic ? `${base}/messages` : `${base}/chat/completions`;
  const headers: Record<string, string> = anthropic
    ? { 'Content-Type': 'application/json', 'x-api-key': model.api_key, 'anthropic-version': '2023-06-01' }
    : { 'Content-Type': 'application/json', Authorization: `Bearer ${model.api_key}` };
  const cacheKey = maxTokensCacheKey(model);
  const startMax = opts.maxTokens ?? maxTokensCaps.get(cacheKey) ?? DEFAULT_MAX_OUTPUT_TOKENS;

  let emittedAny = false;

  const run = async (maxTokens: number): Promise<ChatResult> => {
    let bodyStr: string;
    if (anthropic) {
      const { system, messages } = splitAnthropicMessages(opts.messages);
      bodyStr = JSON.stringify({
        model: model.model_name, max_tokens: maxTokens, ...(system ? { system } : {}),
        messages, temperature: opts.temperature ?? 0.7, stream: true,
      });
    } else {
      bodyStr = JSON.stringify({
        model: model.model_name,
        messages: opts.messages.map((m) => ({ role: m.role, content: toOpenAiContent(m.content) })),
        max_tokens: maxTokens,
        temperature: opts.temperature ?? 0.7,
        stream: true,
      });
    }

    let fullContent = '';
    let usage: ChatResult['usage'] = null;

    const handleEvent = (parsed: any) => {
      // 厂商在流内回传错误（HTTP 200 但事件带 error）须如实抛出，避免被当成"空回复"
      if (parsed?.error) {
        throw new Error(extractErrorMessage(parsed) || extractErrorMessage(JSON.stringify(parsed)) || 'AI 流式返回错误');
      }
      const delta = parsed?.choices?.[0]?.delta?.content
        || (parsed?.type === 'content_block_delta' && parsed?.delta?.type === 'text_delta' ? parsed.delta.text || '' : '');
      const reasoning = parsed?.choices?.[0]?.delta?.reasoning_content || '';
      if (delta) {
        emittedAny = true;
        fullContent += delta;
        opts.onDelta?.(delta);
      }
      if (reasoning) opts.onReasoning?.(reasoning);
      if (parsed?.type === 'message_start' && parsed?.message?.usage) {
        const inTok = Number(parsed.message.usage.input_tokens) || 0;
        usage = { input_tokens: inTok, output_tokens: 0, total_tokens: inTok };
      } else if (parsed?.type === 'message_delta' && parsed?.usage) {
        const outTok = Number(parsed.usage.output_tokens) || 0;
        const inTok = usage?.input_tokens || 0;
        usage = { input_tokens: inTok, output_tokens: outTok, total_tokens: inTok + outTok };
      } else if (parsed?.usage) usage = extractUsageFromData(parsed);
    };

    // SSE 事件以空行分隔，跨 chunk 截断时缓冲到下一次
    let buffer = '';
    const feed = (text: string) => {
      buffer += text;
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('data: ')) dataLine = line.slice(6);
        }
        if (dataLine && dataLine !== '[DONE]') {
          let parsed: any;
          try {
            parsed = JSON.parse(dataLine);
          } catch {
            // 忽略非 JSON 行
            boundary = buffer.indexOf('\n\n');
            continue;
          }
          handleEvent(parsed);
        }
        boundary = buffer.indexOf('\n\n');
      }
    };

    if (isTauri()) {
      const { invoke, Channel } = await import('@tauri-apps/api/core');
      type AiStreamEvent =
        | { type: 'chunk'; text?: string }
        | { type: 'error'; status?: number; body?: string }
        | { type: 'done' };
      let streamError: unknown = null;
      let resolveDone: () => void = () => {};
      const finished = new Promise<void>((resolve) => { resolveDone = resolve; });
      const channel = new Channel<AiStreamEvent>();
      channel.onmessage = (evt) => {
        if (evt?.type === 'chunk' && evt.text) {
          try {
            feed(evt.text);
          } catch (e) {
            streamError = streamError ?? e;
          }
        } else if (evt?.type === 'error') {
          let parsed: any = null;
          try { parsed = JSON.parse(evt.body || ''); } catch { /* 原始文本 */ }
          streamError = streamError ?? new Error(
            extractErrorMessage(parsed) || extractErrorMessage(evt.body)
            || (evt.status ? `API 请求失败 (${evt.status})` : 'AI 流式请求失败'),
          );
        } else if (evt?.type === 'done') {
          resolveDone();
        }
      };
      try {
        await invoke('ai_proxy_stream', {
          req: { url, method: 'POST', headers, body: bodyStr },
          onEvent: channel,
        });
      } catch (e) {
        streamError = streamError ?? e;
      }
      // Done 事件先于命令返回投递；若事件队列延迟，给一个短窗口再收尾
      await Promise.race([finished, new Promise((r) => setTimeout(r, 1000))]);
      if (streamError) throw streamError;
      return { content: fullContent, usage };
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      signal: opts.signal,
      body: bodyStr,
    });
    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      throw new Error(extractErrorMessage(errText) || `API 请求失败 (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      feed(decoder.decode(value, { stream: true }));
    }
    return { content: fullContent, usage };
  };

  try {
    return await run(startMax);
  } catch (err) {
    const rejected = opts.maxTokens || emittedAny ? null : parseRejectedMaxTokens(toErrorMessage(err) || '');
    if (!rejected || rejected >= startMax) throw err;
    maxTokensCaps.set(cacheKey, rejected);
    return run(rejected);
  }
}

// ==================== 文生图 / 图生图 ====================
export interface ImageResult {
  url: string | null;
  b64: string | null;
}

/** aspectRatio → 满足最低像素的 WxH（移植 seedream 逻辑，min 1024x1024 起） */
function sizeFromRatio(aspectRatio: string | undefined, minPixels: number): string | undefined {
  if (!aspectRatio) return undefined;
  const m = /^(\d+):(\d+)$/.exec(aspectRatio);
  if (!m) return undefined;
  const rw = parseInt(m[1]);
  const rh = parseInt(m[2]);
  const k = Math.ceil(Math.sqrt(minPixels / (rw * rh)));
  let w = Math.ceil((rw * k) / 8) * 8;
  let h = Math.ceil((rh * k) / 8) * 8;
  return `${w}x${h}`;
}

/** 工程设置图片分辨率 → 目标像素数；未设置/未知回退 1MP（跟随模型默认） */
const IMAGE_RESOLUTION_PIXELS: Record<string, number> = {
  '720p': 1280 * 720,
  '1080p': 1920 * 1080,
  '2k': 2560 * 1440,
  '4k': 3840 * 2160,
};
function imageMinPixels(resolution: string | undefined): number {
  return IMAGE_RESOLUTION_PIXELS[(resolution || '').trim().toLowerCase()] ?? 1024 * 1024;
}

// ==================== 千问 MaaS 媒体接口（DashScope 原生） ====================
// compatible-mode 只覆盖 OpenAI 文本协议；图片/视频走 DashScope 原生端点（/api/v1/...），
// 请求/响应结构与 OpenAI 不同，统一在这里转换，上层 generateImage/generateVideo 无感。

const MAAS_IMAGE_PATH = '/api/v1/services/aigc/multimodal-generation/generation';
const MAAS_VIDEO_SUBMIT_PATH = '/api/v1/services/aigc/video-generation/video-synthesis';
const MAAS_TASK_PATH = '/api/v1/tasks';

/** DashScope 图像尺寸：星号分隔（如 1664*928）；从 aspectRatio 换算 */
function maasImageSize(aspectRatio: string | undefined, minPixels: number): string {
  const wxh = sizeFromRatio(aspectRatio || '1:1', minPixels) || '1024x1024';
  return wxh.replace('x', '*');
}

/** DashScope 视频尺寸：按比例与分辨率档位映射（万相常用档位） */
function maasVideoSize(aspectRatio: string | undefined, resolution: string | undefined): string {
  const ratio = aspectRatio || '16:9';
  const tier = (resolution || '720p').toLowerCase();
  const table: Record<string, Record<string, string>> = {
    '16:9': { '480p': '832*480', '720p': '1280*720', '1080p': '1920*1080' },
    '9:16': { '480p': '480*832', '720p': '720*1280', '1080p': '1080*1920' },
    '1:1': { '480p': '832*832', '720p': '960*960', '1080p': '1280*1280' },
  };
  return table[ratio]?.[tier] || table['16:9']['720p'];
}

/** 千问 MaaS 图像请求体：文生图 + 参考图（多模态生成端点） */
async function buildMaasImageBody(model: OfflineModel, opts: {
  prompt: string; refImageUrls?: string[]; aspectRatio?: string; resolution?: string;
}): Promise<Record<string, unknown>> {
  const imgs = await resolveImageInputs(opts.refImageUrls, model.model_name);
  const content: Array<Record<string, unknown>> = [{ text: opts.prompt }];
  for (const img of imgs) content.push({ image: img });
  return {
    model: model.model_name,
    input: { messages: [{ role: 'user', content }] },
    parameters: { size: maasImageSize(opts.aspectRatio, imageMinPixels(opts.resolution)), n: 1 },
  };
}

/** 从 DashScope 多模态生成响应提取图片地址 */
function extractMaasImageUrl(data: any): string | null {
  const content = data?.output?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) {
    const hit = content.find((c: any) => c?.image);
    if (hit?.image) return String(hit.image);
  }
  return data?.output?.url || data?.output?.results?.[0]?.url || null;
}

/** 千问 MaaS 视频提交体（异步任务：文生视频 / 图生视频用 img_url） */
async function buildMaasVideoBody(model: OfflineModel, opts: {
  prompt: string; firstFrame?: string; duration?: number; aspectRatio?: string; resolution?: string;
}): Promise<Record<string, unknown>> {
  const input: Record<string, unknown> = { prompt: opts.prompt };
  if (opts.firstFrame) input.img_url = await toArkImageInput(opts.firstFrame);
  return {
    model: model.model_name,
    input,
    parameters: { size: maasVideoSize(opts.aspectRatio, opts.resolution), duration: opts.duration || 5 },
  };
}

export async function generateImage(opts: {
  model: OfflineModel;
  prompt: string;
  refImageUrls?: string[];
  aspectRatio?: string;
  resolution?: string;
}): Promise<ImageResult> {
  const base = getApiBase(opts.model);
  // ---- 千问 MaaS：DashScope 多模态生成（OpenAI 式 /images/generations 在该网关不可用） ----
  if (isQianwenMaas(opts.model)) {
    const data = await vendorFetch({
      url: `${dashscopeRoot(base)}${MAAS_IMAGE_PATH}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.model.api_key}` },
      body: await buildMaasImageBody(opts.model, opts),
    });
    return { url: extractMaasImageUrl(data), b64: null };
  }
  const body: Record<string, unknown> = {
    model: opts.model.model_name,
    prompt: opts.prompt,
    response_format: 'url',
    watermark: false,
  };
  const size = sizeFromRatio(opts.aspectRatio, imageMinPixels(opts.resolution));
  if (size) body.size = size;
  // 参考图必须转成厂商可读形态：工程资产图都是本地 asset/file 地址，方舟拉不到，原样提交等于没给参考图
  const imgs = await resolveImageInputs(opts.refImageUrls, opts.model.model_name);
  if (imgs.length) body.image = imgs;

  const data = await vendorFetch({
    url: `${base}/images/generations`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.model.api_key}` },
    body,
  });
  const item = data?.data?.[0];
  return { url: item?.url || null, b64: item?.b64_json || null };
}

// ==================== 图生视频（提交 + 轮询） ====================
export interface VideoResult {
  url: string;
  /** 实际使用的输出格式 */
  formatUsed?: string;
  /** 用户偏好格式不被模型支持，已自动降级 */
  formatDowngraded?: boolean;
}

function buildSeedanceContent(prompt: string, firstFrame?: string, lastFrame?: string) {
  const content: any[] = [];
  if (prompt) content.push({ type: 'text', text: prompt });
  if (firstFrame) content.push({ type: 'image_url', image_url: { url: firstFrame }, role: 'first_frame' });
  if (lastFrame) content.push({ type: 'image_url', image_url: { url: lastFrame }, role: 'last_frame' });
  return content;
}

/** 火山方舟图生视频仅接受公网 URL / Base64 / 资产 ID；工程内的本地帧需转成 data URL。 */
const ARK_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/** 把 asset/file 协议 URL 还原为绝对文件路径（Tauri convertFileSrc 的逆操作） */
function assetUrlToPath(src: string): string | null {
  let raw = '';
  if (/^https?:\/\/asset\.localhost\//i.test(src)) raw = src.replace(/^https?:\/\/asset\.localhost\//i, '');
  else if (/^asset:\/\/localhost\//i.test(src)) raw = src.replace(/^asset:\/\/localhost\//i, '');
  else if (/^file:\/\//i.test(src)) raw = src.replace(/^file:\/\//i, '');
  else return null;
  try {
    let path = decodeURIComponent(raw.split('?')[0].split('#')[0]);
    // Windows asset URL 可能带多余的前导斜杠，如 /C:/Users/...
    if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
    return path;
  } catch {
    return null;
  }
}

/** 本地图片转 data URL：Tauri 下直读文件（绕开 CSP/CORS），浏览器下回退 fetch */
async function localImageToDataUrl(src: string): Promise<string> {
  // 先解码再截断：对编码后的路径先 slice 可能把 %XX 切成半截，decodeURIComponent 会抛 URI malformed
  const rawLabel = src.split(/[?#]/)[0].split('/').pop() || src;
  let label = rawLabel;
  try { label = decodeURIComponent(rawLabel); } catch { /* 非法转义按原文展示，不阻断读图 */ }
  label = label.slice(0, 60);
  if (isTauri()) {
    const path = assetUrlToPath(src);
    if (path) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<string>('read_media_data_url', { path });
      } catch (err) {
        console.warn('[localAI] 本地帧直读失败，尝试通过 URL 读取:', err);
      }
    }
  }
  let res: Response;
  try {
    res = await fetch(src);
  } catch (err) {
    throw new Error(`参考图「${label}」读不出来：${(err as Error)?.message || err}`);
  }
  if (!res.ok) throw new Error(`参考图「${label}」读取失败（HTTP ${res.status}）`);
  const blob = await res.blob();
  if (!blob.size) throw new Error(`参考图「${label}」是个空文件，请重新生成该资产图片`);
  if (blob.size > ARK_IMAGE_MAX_BYTES) throw new Error(`参考图「${label}」超过 20MB，厂商无法接收`);

  const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/png';
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

async function toArkImageInput(src?: string): Promise<string | undefined> {
  if (!src) return undefined;
  if (/^data:/i.test(src)) return src;
  // 公网图片直接交给方舟拉取；本地 asset/blob（含 Windows asset.localhost）需内联
  const isLocal = /^(asset:|blob:|file:|https?:\/\/asset\.localhost)/i.test(src);
  if (!isLocal) return src;
  return localImageToDataUrl(src);
}

/** 依模型能力归一化视频参数：时长钳制、分辨率校验、2.5 首尾帧 ratio 仅支持 adaptive。 */
function normalizeVideoRequest(
  model: OfflineModel,
  opts: { duration?: number; aspectRatio?: string; resolution?: string },
  capability: VideoModelCapability,
) {
  const duration = typeof opts.duration === 'number' && opts.duration > 0
    ? Math.min(capability.maxDuration, Math.max(capability.minDuration, Math.round(opts.duration)))
    : undefined;
  const resolution = opts.resolution
    ? (capability.resolutions.includes(opts.resolution)
      ? opts.resolution
      : capability.resolutions.includes('720p') ? '720p' : capability.resolutions[0])
    : undefined;
  return { duration, resolution, isSeedance25: /seedance-2-5/i.test(model.model_name || '') };
}

/** 组装方舟视频生成请求体；首尾帧在提交前转为方舟可读取的格式。 */
async function buildArkVideoBody(
  model: OfflineModel,
  opts: { prompt: string; firstFrame?: string; lastFrame?: string; duration?: number; aspectRatio?: string; resolution?: string },
  capability: VideoModelCapability,
  effectiveFormat: string,
): Promise<Record<string, unknown>> {
  const { duration, resolution, isSeedance25 } = normalizeVideoRequest(model, opts, capability);
  const [firstFrame, lastFrame] = await Promise.all([
    toArkImageInput(opts.firstFrame),
    toArkImageInput(opts.lastFrame),
  ]);
  const submitBody: Record<string, unknown> = {
    model: model.model_name,
    content: buildSeedanceContent(opts.prompt, firstFrame, lastFrame),
  };
  if (duration) submitBody.duration = duration;
  // Seedance 2.5 首帧/首尾帧任务的 ratio 仅支持 adaptive，传入具体比例会被强校验拒绝
  if (isSeedance25 && (opts.firstFrame || opts.lastFrame)) submitBody.ratio = 'adaptive';
  else if (opts.aspectRatio) submitBody.ratio = opts.aspectRatio;
  if (resolution) submitBody.resolution = resolution;
  // output_format 为 Seedance 2.5 的新字段；2.0/1.0 无此参数，不能传旧的 format
  if (isSeedance25 && capability.formats.includes(effectiveFormat)) submitBody.output_format = effectiveFormat;
  return submitBody;
}

async function pollUntilDone(fetchStatus: () => Promise<{ status: string; url?: string; error?: string }>, timeoutMs = 9 * 60 * 1000): Promise<string> {
  const start = Date.now();
  // 自适应轮询：先 3s，逐步到 10s
  let delay = 3000;
  while (Date.now() - start < timeoutMs) {
    const s = await fetchStatus();
    if (s.status === 'succeeded' || s.status === 'completed' || s.status === 'done') {
      if (!s.url) throw new Error('视频生成完成但未返回地址');
      return s.url;
    }
    if (s.status === 'failed' || s.status === 'error' || s.status === 'expired' || s.status === 'cancelled') {
      throw new Error(s.error || (s.status === 'expired' ? '视频生成超时（服务端任务已过期）' : '视频生成失败'));
    }
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(10000, delay + 1000);
  }
  throw new Error('视频生成超时');
}

export async function generateVideo(opts: {
  model: OfflineModel;
  prompt: string;
  firstFrame?: string;
  lastFrame?: string;
  duration?: number;
  aspectRatio?: string;
  resolution?: string;
  format?: string;
  onProgress?: (p: number) => void;
}): Promise<VideoResult> {
  const { model } = opts;
  const base = getApiBase(model);

  // 输出格式：用户偏好（或显式传入）→ 按模型能力校验，不支持则降级 mp4
  const capability = model.videoCapability || getVideoModelCapabilities(model.model_name);
  const preferredFormat = opts.format || getPreferredVideoFormat();
  const formatDowngraded = !capability.formats.includes(preferredFormat);
  const effectiveFormat = formatDowngraded ? 'mp4' : preferredFormat;

  // ---- 千问 MaaS：DashScope 异步视频任务（提交 output.task_id → GET /api/v1/tasks/{id}） ----
  if (isQianwenMaas(model)) {
    const root = dashscopeRoot(base);
    const submit = await vendorFetch({
      url: `${root}${MAAS_VIDEO_SUBMIT_PATH}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.api_key}`, 'X-DashScope-Async': 'enable' },
      body: await buildMaasVideoBody(model, opts),
    });
    const taskId = submit?.output?.task_id;
    if (!taskId) throw new Error('千问 MaaS 视频任务提交失败：未返回 task_id');
    const url = await pollUntilDone(async () => {
      const q = await vendorFetch({
        url: `${root}${MAAS_TASK_PATH}/${taskId}`,
        method: 'GET',
        headers: { Authorization: `Bearer ${model.api_key}` },
      });
      const st = String(q?.output?.task_status || '').toUpperCase();
      opts.onProgress?.(st === 'RUNNING' ? 55 : st === 'SUCCEEDED' ? 100 : 25);
      return {
        status: st === 'SUCCEEDED' ? 'succeeded' : ['FAILED', 'CANCELED', 'CANCELLED', 'UNKNOWN'].includes(st) ? 'failed' : 'running',
        url: q?.output?.video_url,
        error: q?.output?.message || q?.message,
      };
    });
    return { url, formatUsed: effectiveFormat, formatDowngraded };
  }

  // ---- 可灵 ----
  if ((model.provider || '').toLowerCase().includes('kling')) {
    const token = await klingAuth(model.api_key);
    const mode = opts.firstFrame ? 'image2video' : 'text2video';
    const submitBody: Record<string, unknown> = {
      model_name: model.model_name || 'kling-v1',
      prompt: opts.prompt,
      duration: String(opts.duration || 5),
      aspect_ratio: opts.aspectRatio || '16:9',
    };
    if (opts.firstFrame) submitBody.image = opts.firstFrame;
    if (opts.lastFrame) submitBody.tail_image = opts.lastFrame;
    const submit = await vendorFetch({
      url: `${base}/v1/videos/${mode}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: submitBody,
    });
    const taskId = submit?.data?.task_id;
    if (!taskId) throw new Error('可灵任务提交失败：未返回 task_id');
    const url = await pollUntilDone(async () => {
      const q = await vendorFetch({
        url: `${base}/v1/videos/${mode}/${taskId}`,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      const st = q?.data?.task_status;
      const videoUrl = q?.data?.task_result?.videos?.[0]?.url;
      opts.onProgress?.(st === 'PROCESSING' ? 50 : 20);
      return {
        status: st === 'SUCCEED' ? 'succeeded' : st === 'FAILED' ? 'failed' : 'running',
        url: videoUrl,
        error: q?.message,
      };
    });
    return { url, formatUsed: effectiveFormat, formatDowngraded };
  }

  // ---- Ark / Seedance（含 doubao 视频）----
  const submitBody = await buildArkVideoBody(model, opts, capability, effectiveFormat);

  const submit = await vendorFetch({
    url: `${base}/contents/generations/tasks`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.api_key}` },
    body: submitBody,
  });
  const taskId = submit?.id;
  if (!taskId) throw new Error('视频任务提交失败：未返回任务 ID');
  const url = await pollUntilDone(async () => {
    const q = await vendorFetch({
      url: `${base}/contents/generations/tasks/${taskId}`,
      method: 'GET',
      headers: { Authorization: `Bearer ${model.api_key}` },
    });
    const st = (q?.status || '').toLowerCase();
    opts.onProgress?.(st === 'running' ? 55 : st === 'succeeded' ? 100 : 25);
    return { status: st, url: q?.content?.video_url || q?.video_url, error: q?.error?.message };
  });
  return { url, formatUsed: effectiveFormat, formatDowngraded };
}

// ==================== Rust 任务队列：声明式计划构造器 ====================
// 把上面 generateVideo/generateImage/chatText 的厂商请求逻辑，转成交给 Rust worker 执行的 TaskPlan。
// Rust 只做通用「提交 → 轮询 → 取值 → 成品落地」，厂商知识保留在此处。

const VIDEO_POLL_INTERVAL_MS = 5000;
const VIDEO_POLL_MAX_INTERVAL_MS = 15000;
const VIDEO_POLL_TIMEOUT_MS = 12 * 60 * 1000;

/** 视频成品 URL 在 result_data 中的字段别名（与旧 localWorkflow.runVideo 保持一致） */
const VIDEO_RESULT_ALIASES = ['video_url', 'videoUrl', 'url'];

/** 构造视频任务计划（Ark / 可灵）：提交 + 轮询 + 成品落地；含输出格式能力校验与降级 */
export async function buildVideoTaskPlan(
  model: OfflineModel,
  opts: {
    prompt: string;
    firstFrame?: string;
    lastFrame?: string;
    duration?: number;
    aspectRatio?: string;
    resolution?: string;
    format?: string;
  },
): Promise<TaskPlan> {
  const base = getApiBase(model);
  const capability = model.videoCapability || getVideoModelCapabilities(model.model_name);
  const preferredFormat = opts.format || getPreferredVideoFormat();
  const formatDowngraded = !capability.formats.includes(preferredFormat);
  const effectiveFormat = formatDowngraded ? 'mp4' : preferredFormat;
  const staticResult = { formatUsed: effectiveFormat, formatDowngraded };

  // ---- 千问 MaaS：DashScope 异步任务（X-DashScope-Async 提交，轮询 /api/v1/tasks） ----
  if (isQianwenMaas(model)) {
    const root = dashscopeRoot(base);
    const authHeader = `Bearer ${model.api_key}`;
    const submit: HttpStep = {
      url: `${root}${MAAS_VIDEO_SUBMIT_PATH}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authHeader, 'X-DashScope-Async': 'enable' },
      body: JSON.stringify(await buildMaasVideoBody(model, opts)),
    };
    const poll: PollSpec = {
      urlTemplate: `${root}${MAAS_TASK_PATH}/{task_id}`,
      method: 'GET',
      headers: { Authorization: authHeader },
      statusPaths: ['output.task_status'],
      successValues: ['succeeded'],
      failValues: ['failed', 'canceled', 'cancelled', 'unknown'],
      errorPaths: ['output.message', 'message'],
      progressMid: 55,
      intervalMs: VIDEO_POLL_INTERVAL_MS,
      maxIntervalMs: VIDEO_POLL_MAX_INTERVAL_MS,
      timeoutMs: VIDEO_POLL_TIMEOUT_MS,
    };
    return {
      kind: 'video',
      modelName: model.model_name,
      staticResult,
      steps: [{
        submit,
        extractTaskIdPaths: ['output.task_id'],
        poll,
        extract: { mode: 'media', urlPaths: ['output.video_url'], b64Paths: [], nameHint: 'video', aliases: VIDEO_RESULT_ALIASES },
      }],
    };
  }

  // ---- 可灵：Authorization 用 {{KLING_SIGN:<apiKey>}} 标记，由 Rust 注入 Bearer JWT ----
  if ((model.provider || '').toLowerCase().includes('kling')) {
    const mode = opts.firstFrame ? 'image2video' : 'text2video';
    const authHeader = `{{KLING_SIGN:${model.api_key}}}`;
    const submitBody: Record<string, unknown> = {
      model_name: model.model_name || 'kling-v1',
      prompt: opts.prompt,
      duration: String(opts.duration || 5),
      aspect_ratio: opts.aspectRatio || '16:9',
    };
    if (opts.firstFrame) submitBody.image = opts.firstFrame;
    if (opts.lastFrame) submitBody.tail_image = opts.lastFrame;
    const submit: HttpStep = {
      url: `${base}/v1/videos/${mode}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authHeader },
      body: JSON.stringify(submitBody),
    };
    const poll: PollSpec = {
      urlTemplate: `${base}/v1/videos/${mode}/{task_id}`,
      method: 'GET',
      headers: { Authorization: authHeader },
      statusPaths: ['data.task_status'],
      successValues: ['succeed'],
      failValues: ['failed'],
      errorPaths: ['message'],
      progressMid: 50,
      intervalMs: VIDEO_POLL_INTERVAL_MS,
      maxIntervalMs: VIDEO_POLL_MAX_INTERVAL_MS,
      timeoutMs: VIDEO_POLL_TIMEOUT_MS,
    };
    return {
      kind: 'video',
      modelName: model.model_name,
      staticResult,
      steps: [{
        submit,
        extractTaskIdPaths: ['data.task_id'],
        poll,
        extract: { mode: 'media', urlPaths: ['data.task_result.videos.0.url'], b64Paths: [], nameHint: 'video', aliases: VIDEO_RESULT_ALIASES },
      }],
    };
  }

  // ---- Ark / Seedance（含 doubao 视频）----
  const submitBody = await buildArkVideoBody(model, opts, capability, effectiveFormat);
  const authHeader = `Bearer ${model.api_key}`;
  const submit: HttpStep = {
    url: `${base}/contents/generations/tasks`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authHeader },
    body: JSON.stringify(submitBody),
  };
  const poll: PollSpec = {
    urlTemplate: `${base}/contents/generations/tasks/{task_id}`,
    method: 'GET',
    headers: { Authorization: authHeader },
    statusPaths: ['status'],
    successValues: ['succeeded', 'completed', 'done'],
    failValues: ['failed', 'error', 'expired', 'cancelled'],
    errorPaths: ['error.message'],
    progressMid: 55,
    intervalMs: VIDEO_POLL_INTERVAL_MS,
    maxIntervalMs: VIDEO_POLL_MAX_INTERVAL_MS,
    timeoutMs: VIDEO_POLL_TIMEOUT_MS,
  };
  return {
    kind: 'video',
    modelName: model.model_name,
    staticResult,
    steps: [{
      submit,
      extractTaskIdPaths: ['id'],
      poll,
      extract: { mode: 'media', urlPaths: ['content.video_url', 'video_url'], b64Paths: [], nameHint: 'video', aliases: VIDEO_RESULT_ALIASES },
    }],
  };
}

/**
 * 归一化出图参考图：过滤空值、把本地 asset/file/blob 地址转成 data URL。
 * 纯文生图（t2i）模型不吃参考图，此时明确告警，避免「以为带了参考图其实没带」。
 */
async function resolveImageInputs(refImageUrls: string[] | undefined, modelName: string): Promise<string[]> {
  const imgs = (refImageUrls || []).filter(Boolean);
  if (!imgs.length) return [];
  if (/t2i/i.test(modelName || '')) {
    console.warn(`[localAI] 模型 ${modelName} 仅支持文生图，${imgs.length} 张参考图被忽略，角色/场景一致性无法保证`);
    return [];
  }
  const resolved = await Promise.all(imgs.map((u) => toArkImageInput(u)));
  return resolved.filter((u): u is string => Boolean(u));
}

/** 构造图片任务步骤：seedream 系走 OpenAI 式 /images/generations；千问 MaaS 走 DashScope 多模态生成 */
export async function buildImageTaskStep(
  model: OfflineModel,
  opts: { prompt: string; refImageUrls?: string[]; aspectRatio?: string; resolution?: string; nameHint?: string; aliases?: string[] },
): Promise<TaskStep> {
  const base = getApiBase(model);
  if (isQianwenMaas(model)) {
    return {
      submit: {
        url: `${dashscopeRoot(base)}${MAAS_IMAGE_PATH}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.api_key}` },
        body: JSON.stringify(await buildMaasImageBody(model, opts)),
      },
      extract: {
        mode: 'media',
        urlPaths: ['output.choices.0.message.content.0.image', 'output.url'],
        b64Paths: [],
        nameHint: opts.nameHint || 'frame',
        aliases: opts.aliases || ['imageUrl', 'image_url', 'first_frame_url', 'firstFrameUrl', 'url'],
      },
    };
  }
  const body: Record<string, unknown> = {
    model: model.model_name,
    prompt: opts.prompt,
    response_format: 'url',
    watermark: false,
  };
  const size = sizeFromRatio(opts.aspectRatio, imageMinPixels(opts.resolution));
  if (size) body.size = size;
  const imgs = await resolveImageInputs(opts.refImageUrls, model.model_name);
  if (imgs.length) body.image = imgs;
  return {
    submit: {
      url: `${base}/images/generations`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.api_key}` },
      body: JSON.stringify(body),
    },
    extract: {
      mode: 'media',
      urlPaths: ['data.0.url'],
      b64Paths: ['data.0.b64_json'],
      nameHint: opts.nameHint || 'frame',
      aliases: opts.aliases || ['imageUrl', 'image_url', 'first_frame_url', 'firstFrameUrl', 'url'],
    },
  };
}

/** 构造文本对话的 HttpStep（供提示词优化等复用；messages 走 toOpenAiContent 归一） */
export function buildChatHttpStep(
  model: OfflineModel,
  messages: Array<{ role: string; content: unknown }>,
  temperature?: number,
): HttpStep {
  const base = getApiBase(model);
  return {
    url: `${base}/chat/completions`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.api_key}` },
    body: JSON.stringify({
      model: model.model_name,
      messages: messages.map((m) => ({ role: m.role, content: toOpenAiContent(m.content) })),
      temperature: temperature ?? 0.7,
      stream: false,
    }),
  };
}


