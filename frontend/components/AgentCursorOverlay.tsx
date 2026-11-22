// 代理光标覆盖层：智能体操作鼠标时，在落点绘制可视化光标与点击涟漪。
// 事件来源：Rust dev_api 的 ui_agent_* 命令（内置智能体）与 /__aivs__/ui/*（外部智能体）。
// 仅做展示：pointer-events:none，不拦截任何真实点击。
import React, { useEffect, useRef, useState } from 'react';

interface AgentMousePayload {
  kind: 'move' | 'click';
  x: number;
  y: number;
  button?: string;
  source?: string;
}

interface CursorState {
  x: number;
  y: number;
  clicking: boolean;
  clickKey: number;
  source: string;
}

const SOURCE_LABEL: Record<string, string> = {
  'dev-api': '外部智能体',
  agent: 'AI 智能体',
};

const HIDE_AFTER_MS = 2500;

const AgentCursorOverlay: React.FC = () => {
  const [cursor, setCursor] = useState<CursorState | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    (async () => {
      if (typeof window === 'undefined' || !(window as any).__TAURI__) return;
      try {
        const { listen } = await import('@tauri-apps/api/event');
        unlisten = await listen<AgentMousePayload>('agent-mouse:action', (event) => {
          const payload = event.payload;
          if (!payload) return;
          setCursor((prev) => ({
            x: payload.x,
            y: payload.y,
            clicking: payload.kind === 'click',
            clickKey: (prev?.clickKey || 0) + 1,
            source: payload.source || 'agent',
          }));
          if (hideTimer.current) clearTimeout(hideTimer.current);
          hideTimer.current = setTimeout(() => {
            if (!disposed) setCursor(null);
          }, HIDE_AFTER_MS);
        });
        if (disposed) unlisten?.();
      } catch (err) {
        console.warn('[AgentCursor] 事件监听失败:', err);
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
      if (hideTimer.current) clearTimeout(hideTimer.current);
    };
  }, []);

  if (!cursor) return null;

  return (
    <div className="pointer-events-none fixed inset-0" style={{ zIndex: 2147483647 }} aria-hidden="true">
      <div
        className="absolute"
        style={{
          left: cursor.x,
          top: cursor.y,
          transform: 'translate(-2px, -2px)',
          transition: 'left 180ms ease-out, top 180ms ease-out',
        }}
      >
        {cursor.clicking && <span key={cursor.clickKey} className="agent-cursor-ripple" />}
        <svg width="22" height="26" viewBox="0 0 22 26" className="drop-shadow-[0_1px_2px_rgba(0,0,0,0.65)]">
          <path
            d="M2 1.5 L2 20.5 L7.6 15.4 L11.1 23.4 L14.6 21.8 L11.1 13.9 L18.4 13.4 Z"
            fill="#4f8cff"
            stroke="#ffffff"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </svg>
        <span className="absolute left-[15px] top-[17px] whitespace-nowrap rounded-full bg-[#4f8cff] px-1.5 py-0.5 text-[9px] font-medium leading-none text-white shadow">
          {SOURCE_LABEL[cursor.source] || '智能体'}
        </span>
      </div>
    </div>
  );
};

export default AgentCursorOverlay;