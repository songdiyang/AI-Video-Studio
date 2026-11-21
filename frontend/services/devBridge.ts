// 开发者 API 桥的前端响应器
//
// Rust dev_api 收到 HTTP 请求后发出 bridge:request 事件；这里调用与 fetch 拦截同一套
// 本地路由（routeToResponse）执行，并把结果通过 bridge_respond 回传给 HTTP 客户端。
// 注意：必须绕过 window.fetch，否则会再次进入拦截器造成回环。

import { isTauri } from './localApi';
import { routeToResponse } from './localApiRouter';

let installed = false;

export async function installDevBridge(): Promise<void> {
  if (installed || typeof window === 'undefined' || !isTauri()) return;
  installed = true;
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const { invoke } = await import('@tauri-apps/api/core');

    await listen<{ id: string; url: string; method: string; body?: unknown }>('bridge:request', (event) => {
      void (async () => {
        const { id, url, method, body } = event.payload || ({} as any);
        let status = 500;
        let text = JSON.stringify({ success: false, message: '开发者接口内部错误' });
        const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
        try {
          const res = await routeToResponse(String(url || '/'), String(method || 'GET').toUpperCase(), body ?? null);
          status = res.status;
          const ct = res.headers.get('content-type');
          if (ct) headers['Content-Type'] = ct;
          text = await res.text();
        } catch (err) {
          text = JSON.stringify({ success: false, message: String((err as Error)?.message || err) });
        }
        try {
          await invoke('bridge_respond', { id, status, body: text, headers });
        } catch (err) {
          console.warn('[devBridge] 回传失败（可能已超时）:', err);
        }
      })();
    });

    await invoke('bridge_ready');
    console.log('[devBridge] 开发者 API 已就绪');
  } catch (err) {
    console.warn('[devBridge] 初始化失败（不影响应用使用）:', err);
  }
}