/** 千问 MaaS（qianwenai）接入回归：node --test services/localAI.qianwenai.test.mjs
 * 转译真实 localAI.ts，stub localApi 的配置读取，验证：
 * - 模型名 → 类别推断（image/video/text 分流，happywan 不打眼的名字）；
 * - 图片/视频走 DashScope 原生端点（请求体、任务提取、轮询路径）；
 * - Anthropic messages 协议（x-api-key、system 顶层、content block 解析）；
 * - 原有 Ark 视频计划不受影响。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

let source = readFileSync(fileURLToPath(new URL('./localAI.ts', import.meta.url)), 'utf8');
source = source.replace(
  /import\s*\{\s*toErrorMessage\s*\}\s*from\s*'\.\.\/utils\/errorMessage';/,
  `function toErrorMessage(err) { return String((err && err.message) || err); }`,
);
const localApiStub = `
const isTauri = () => false;
const DEFAULT_BASES = { qianwenai: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1' };
const getApiBase = (c) => (c.api_base || DEFAULT_BASES[c.provider] || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\\/$/, '');
const dashscopeRoot = (base) => { const hit = /^(.*?)\\/compatible-mode\\/v1\\/?$/.exec(base || ''); return hit ? hit[1] : (base || '').replace(/\\/$/, ''); };
const isQianwenMaas = (c) => String(c.provider || '').toLowerCase() === 'qianwenai';
const listAIModelConfigs = async () => globalThis.__configs || [];
`;
const importRe = /import\s*\{[^}]*\}\s*from\s*'\.\/localApi';/g;
let first = true;
source = source.replace(importRe, () => { if (first) { first = false; return localApiStub; } return ''; });
assert.equal(source.includes("'./localApi'"), false, '未能替换 localAI.ts 的 localApi 依赖');

const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));

const maasModel = (name, extra = {}) => ({
  provider: 'qianwenai',
  model_name: name,
  api_key: 'sk-test',
  api_base: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
  ...extra,
});

test('类别推断：图像分析能力按实测结果分流（视觉模型为 MULTIMODAL）', () => {
  // 实测支持图像理解的模型
  assert.equal(mod.inferCategory('auto', 'qianwenai'), 'MULTIMODAL');
  assert.equal(mod.inferCategory('qwen4-max', 'qianwenai'), 'MULTIMODAL');
  assert.equal(mod.inferCategory('qwen3.8-max', 'qianwenai'), 'MULTIMODAL');
  assert.equal(mod.inferCategory('qwen3.8-flash', 'qianwenai'), 'MULTIMODAL');
  assert.equal(mod.inferCategory('qwen3.7-plus', 'qianwenai'), 'MULTIMODAL');
  assert.equal(mod.inferCategory('qwen3.6-flash', 'qianwenai'), 'MULTIMODAL');
  assert.equal(mod.inferCategory('qwen4-35b-a3b', 'qianwenai'), 'MULTIMODAL');
  assert.equal(mod.inferCategory('deepseek-v4.1-flash', 'qianwenai'), 'MULTIMODAL');
  assert.equal(mod.inferCategory('glm-5.4', 'qianwenai'), 'MULTIMODAL');
  // 实测不收图的模型仍归纯文本
  assert.equal(mod.inferCategory('qwen3.7-max', 'qianwenai'), 'TEXT');
  assert.equal(mod.inferCategory('deepseek-v4-pro', 'qianwenai'), 'TEXT');
  // 图片/视频模型
  assert.equal(mod.inferCategory('qwen-image-3.0-pro', 'qianwenai'), 'IMAGE');
  assert.equal(mod.inferCategory('wan2.7-image', 'qianwenai'), 'IMAGE');
  assert.equal(mod.inferCategory('happywan', 'qianwenai'), 'IMAGE');
  assert.equal(mod.inferCategory('wan3.0-video', 'qianwenai'), 'VIDEO');
  assert.equal(mod.inferCategory('happyhorse-1.1-t2v', 'qianwenai'), 'VIDEO');
  assert.equal(mod.inferCategory('happyhorse-1.1-i2v', 'qianwenai'), 'VIDEO');
  assert.equal(mod.inferCategory('happyhorse-1.1-r2v', 'qianwenai'), 'VIDEO');
});

test('图片：千问 MaaS 走 DashScope 多模态生成端点与响应提取路径', async () => {
  const step = await mod.buildImageTaskStep(maasModel('qwen-image-3.0-pro'), {
    prompt: '雪地里的木屋', aspectRatio: '16:9', resolution: '720p',
  });
  assert.equal(step.submit.url, 'https://token-plan.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation');
  assert.equal(step.submit.headers.Authorization, 'Bearer sk-test');
  const body = JSON.parse(step.submit.body);
  assert.equal(body.model, 'qwen-image-3.0-pro');
  assert.equal(body.input.messages[0].content[0].text, '雪地里的木屋');
  assert.match(body.parameters.size, /^\d+\*\d+$/, 'DashScope 尺寸用星号分隔');
  assert.deepEqual(step.extract.urlPaths, ['output.choices.0.message.content.0.image', 'output.url']);
});

test('视频：千问 MaaS 走 DashScope 异步任务（提交头 + task_id 提取 + 轮询路径）', async () => {
  const plan = await mod.buildVideoTaskPlan(maasModel('wan3.0-video'), {
    prompt: '镜头推进', duration: 5, aspectRatio: '16:9', resolution: '720p',
  });
  const step = plan.steps[0];
  assert.equal(step.submit.url, 'https://token-plan.maas.qianwenaiapi.com/api/v1/services/aigc/video-generation/video-synthesis');
  assert.equal(step.submit.headers['X-DashScope-Async'], 'enable');
  const body = JSON.parse(step.submit.body);
  assert.equal(body.input.prompt, '镜头推进');
  assert.equal(body.parameters.size, '1280*720');
  assert.equal(body.parameters.duration, 5);
  assert.deepEqual(step.extractTaskIdPaths, ['output.task_id']);
  assert.equal(step.poll.urlTemplate, 'https://token-plan.maas.qianwenaiapi.com/api/v1/tasks/{task_id}');
  assert.deepEqual(step.poll.statusPaths, ['output.task_status']);
  assert.deepEqual(step.poll.successValues, ['succeeded']);
  assert.deepEqual(step.extract.urlPaths, ['output.video_url']);
});

test('视频：非千问厂商仍走方舟 Ark 任务端点（回归）', async () => {
  const plan = await mod.buildVideoTaskPlan({
    provider: 'doubao', model_name: 'doubao-seedance-2-0-260128', api_key: 'k',
    api_base: 'https://ark.cn-beijing.volces.com/api/v3',
  }, { prompt: '测试', duration: 4, resolution: '480p' });
  assert.match(plan.steps[0].submit.url, /\/contents\/generations\/tasks$/);
  assert.deepEqual(plan.steps[0].extractTaskIdPaths, ['id']);
});

test('文本：anthropic 协议走 /messages（x-api-key + system 顶层 + content block 解析）', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      content: [{ type: 'text', text: '好的，收到。' }],
      usage: { input_tokens: 12, output_tokens: 5 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const res = await mod.chatText({
      model: maasModel('qwen3.8-flash', { api_protocol: 'anthropic' }),
      messages: [
        { role: 'system', content: '你是编剧助手' },
        { role: 'user', content: '写一句开场白' },
      ],
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/messages');
    assert.equal(calls[0].init.headers['x-api-key'], 'sk-test');
    assert.equal(calls[0].init.headers['anthropic-version'], '2023-06-01');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.system, '你是编剧助手', 'system 必须提升为顶层字段');
    assert.deepEqual(body.messages, [{ role: 'user', content: '写一句开场白' }]);
    assert.equal(body.max_tokens, 8192);
    assert.equal(res.content, '好的，收到。');
    assert.deepEqual(res.usage, { input_tokens: 12, output_tokens: 5, total_tokens: 17 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('文本：默认 openai 协议仍走 chat/completions（回归）', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }), { status: 200 });
  };
  try {
    const res = await mod.chatText({ model: maasModel('qwen3.8-flash'), messages: [{ role: 'user', content: 'hi' }] });
    assert.match(calls[0].url, /\/chat\/completions$/);
    assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.max_tokens, 8192, 'openai 兼容通道也要显式给输出上限，避免被厂商默认值截断');
    assert.equal(res.content, 'OK');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('文本流式（openai 协议）：请求体带 max_tokens 并正确解码 SSE', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  const frames = [
    'data: {"choices":[{"delta":{"content":"第一场"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"\\n老李：来了。"}}]}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const bytes = new TextEncoder().encode(frames);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes); controller.close(); },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    let streamed = '';
    const res = await mod.chatTextStream({
      model: maasModel('qwen3.7-plus'),
      messages: [{ role: 'user', content: '写剧本' }],
      onDelta: (delta) => { streamed += delta; },
    });
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.max_tokens, 8192);
    assert.equal(body.stream, true);
    assert.equal(streamed, '第一场\n老李：来了。');
    assert.equal(res.content, '第一场\n老李：来了。');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('文本：厂商拒绝 max_tokens 超上限时自动解析上限并降级重试，结果不落空', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const body = JSON.parse(init.body);
    if (body.max_tokens > 4096) {
      return new Response(JSON.stringify({
        message: 'The parameter `max_tokens` specified in the request are not valid: integer above maximum value, expected a value <= 4096, but got 8192 instead.',
      }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '降级后成功' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }), { status: 200 });
  };
  try {
    const res = await mod.chatText({
      model: maasModel('qwen3.8-flash'),
      messages: [{ role: 'user', content: '写剧本' }],
    });
    assert.equal(calls.length, 2, '首次 8192 被拒后应自动重试一次');
    assert.equal(JSON.parse(calls[0].init.body).max_tokens, 8192);
    assert.equal(JSON.parse(calls[1].init.body).max_tokens, 4096);
    assert.equal(res.content, '降级后成功');
  } finally {
    globalThis.fetch = originalFetch;
  }
});