import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Camera, Users, UsersRound, Mountain, X, Play, Box, Settings, Puzzle, Sparkles } from 'lucide-react';
import { useLanguage } from '../../contexts/LanguageContext';

/** 右键菜单估算尺寸，用于贴近视口边缘时向内收敛 */
const MENU_W = 200;
const MENU_H = 104;

export interface TabItem {
  id: string;
  type: 'scene' | 'character' | 'location' | 'animatic' | 'asset' | 'settings' | 'extension' | 'extension-detail' | 'script-generate' | 'teams';
  title: string;
  sceneIndex?: number; // 分镜序号
  scriptId?: number;   // 所属集数ID（用于跨集标签页显示）
  assetType?: string; // 资产类型（用于 asset 标签页）
  extId?: number; // 扩展ID（用于 extension-detail 标签页）
}

interface TabBarProps {
  tabs: TabItem[];
  activeTabId: string | null;
  onTabClick: (tabId: string) => void;
  onTabClose: (tabId: string) => void;
  onCloseOthers: (tabId: string) => void;
  onCloseRight: (tabId: string) => void;
  onTabReorder?: (newTabs: TabItem[]) => void; // 拖拽排序回调
}

const TabBar: React.FC<TabBarProps> = ({
  tabs,
  activeTabId,
  onTabClick,
  onTabClose,
  onCloseOthers,
  onCloseRight,
  onTabReorder,
}) => {
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const { t } = useLanguage();
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // 鼠标滚轮横向滚动标签栏（React onWheel 方式，避免 ref 绑定时机问题）
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el) return;

    // 优先处理触控板横向滚动，否则处理滚轮纵向滚动
    const delta = e.deltaX !== 0 ? e.deltaX : e.deltaY;
    if (Math.abs(delta) < 1) return;

    // 检查内容是否溢出
    const isOverflow = el.scrollWidth > el.clientWidth;
    if (!isOverflow) return;

    e.preventDefault();
    el.scrollLeft += delta * 2;
  };

  // 点击其他地方关闭右键菜单
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const getTabIcon = (tab: TabItem) => {
    switch (tab.type) {
      case 'scene':
        return <Camera size={12} />;
      case 'character':
        return <Users size={12} />;
      case 'location':
        return <Mountain size={12} />;
      case 'animatic':
        return <Play size={12} />;
      case 'asset':
        return <Box size={12} />;
      case 'settings':
        return <Settings size={12} />;
      case 'teams':
        return <UsersRound size={12} />;
      case 'extension':
        return <Puzzle size={12} />;
      case 'extension-detail':
        return <Puzzle size={12} />;
      case 'script-generate':
        return <Sparkles size={12} />;
      default:
        return null;
    }
  };

  const getTabLabel = (tab: TabItem) => {
    switch (tab.type) {
      case 'scene':
        if (tab.scriptId !== undefined && tab.sceneIndex !== undefined) {
          return `${tab.scriptId}.${tab.sceneIndex}`;
        }
        return tab.sceneIndex !== undefined ? `#${tab.sceneIndex}` : tab.title;
      case 'character':
        return tab.title;
      case 'location':
        return tab.title;
      default:
        return tab.title;
    }
  };

  const handleContextMenu = (e: React.MouseEvent, tabId: string) => {
    e.preventDefault();
    // 贴近视口右/下边缘时向内收敛，避免菜单溢出不可见
    const x = Math.max(4, Math.min(e.clientX, window.innerWidth - MENU_W - 4));
    const y = Math.max(4, Math.min(e.clientY, window.innerHeight - MENU_H - 4));
    setContextMenu({ x, y, tabId });
  };

  const handleCloseOthers = () => {
    if (contextMenu) {
      onCloseOthers(contextMenu.tabId);
      setContextMenu(null);
    }
  };

  const handleCloseRight = () => {
    if (contextMenu) {
      onCloseRight(contextMenu.tabId);
      setContextMenu(null);
    }
  };

  const handleCloseTab = (tabId: string) => {
    onTabClose(tabId);
    setContextMenu(null);
  };

  // 拖拽排序处理
  const handleDragStart = (e: React.DragEvent, tabId: string) => {
    setDraggedTabId(tabId);
    e.dataTransfer.effectAllowed = 'move';
    // 设置拖拽时的透明图像
    const dragImage = document.createElement('div');
    dragImage.style.width = '100px';
    dragImage.style.height = '30px';
    dragImage.style.background = 'var(--bg-card)';
    dragImage.style.border = '1px solid var(--border-color)';
    dragImage.style.borderRadius = '4px';
    dragImage.style.position = 'absolute';
    dragImage.style.top = '-1000px';
    document.body.appendChild(dragImage);
    e.dataTransfer.setDragImage(dragImage, 50, 15);
    setTimeout(() => document.body.removeChild(dragImage), 0);
  };

  const handleDragOver = (e: React.DragEvent, tabId: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (tabId !== draggedTabId) {
      setDragOverTabId(tabId);
    }
  };

  const handleDragLeave = () => {
    setDragOverTabId(null);
  };

  const handleDrop = (e: React.DragEvent, targetTabId: string) => {
    e.preventDefault();
    setDragOverTabId(null);
    
    if (!draggedTabId || draggedTabId === targetTabId || !onTabReorder) {
      setDraggedTabId(null);
      return;
    }

    const draggedIndex = tabs.findIndex(t => t.id === draggedTabId);
    const targetIndex = tabs.findIndex(t => t.id === targetTabId);
    
    if (draggedIndex === -1 || targetIndex === -1) {
      setDraggedTabId(null);
      return;
    }

    // 重新排序
    const newTabs = [...tabs];
    const [removed] = newTabs.splice(draggedIndex, 1);
    newTabs.splice(targetIndex, 0, removed);
    
    onTabReorder(newTabs);
    setDraggedTabId(null);
  };

  const handleDragEnd = () => {
    setDraggedTabId(null);
    setDragOverTabId(null);
  };

  if (tabs.length === 0) return null;

  return (
    <>
      <div ref={scrollRef} onWheel={handleWheel} className="flex items-center h-9 bg-[var(--bg-nav)] border-b border-[var(--border-color)] overflow-x-auto scrollbar-hide tab-bar-scroll">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const isDragged = tab.id === draggedTabId;
          const isDragOver = tab.id === dragOverTabId;
          return (
            <div
              key={tab.id}
              draggable={!!onTabReorder}
              onDragStart={(e) => handleDragStart(e, tab.id)}
              onDragOver={(e) => handleDragOver(e, tab.id)}
              onDragLeave={handleDragLeave}
              onDrop={(e) => handleDrop(e, tab.id)}
              onDragEnd={handleDragEnd}
              className={`
                group flex items-center gap-1.5 px-3 h-full text-xs cursor-pointer border-r border-[var(--border-color)]
                transition-colors select-none rounded-t-md
                ${isActive
                  ? 'bg-[var(--bg-app)] text-[var(--text-primary)] border-b-2 border-b-[var(--accent)]'
                  : 'bg-[var(--bg-nav)] text-[var(--text-muted)] hover:bg-[var(--bg-card)] hover:text-[var(--text-secondary)]'
                }
                ${isDragged ? 'opacity-50' : ''}
                ${isDragOver ? 'border-l-2 border-l-[var(--accent)]' : ''}
              `}
              onClick={() => onTabClick(tab.id)}
              onContextMenu={(e) => handleContextMenu(e, tab.id)}
            >
              <span className="flex-shrink-0 opacity-60">
                {getTabIcon(tab)}
              </span>
              <span className="truncate max-w-[80px]">
                {getTabLabel(tab)}
              </span>
              <button
                className={`
                  flex-shrink-0 p-0.5 rounded hover:bg-[var(--bg-card-hover)] opacity-0 group-hover:opacity-100 transition-all tab-close-btn
                  ${isActive ? 'opacity-100' : ''}
                `}
                onClick={(e) => {
                  e.stopPropagation();
                  onTabClose(tab.id);
                }}
                title={t.frame.tabBar.closeTab}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>

      {/* 右键菜单：portal 到 body，避免被祖先 transform/filter 改变的包含块导致 fixed 定位错位 */}
      {contextMenu && createPortal(
        <div
          ref={contextMenuRef}
          className="fixed z-[100] bg-[var(--bg-nav)] border border-[var(--border-color)] rounded-lg shadow-lg py-1 min-w-[120px]"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <button
            className="w-full px-3 py-1.5 text-xs text-left text-[var(--text-secondary)] hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)] transition-colors"
            onClick={() => handleCloseTab(contextMenu.tabId)}
          >
            {t.frame.tabBar.close}
          </button>
          <button
            className="w-full px-3 py-1.5 text-xs text-left text-[var(--text-secondary)] hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)] transition-colors"
            onClick={handleCloseOthers}
          >
            {t.frame.tabBar.closeOthers}
          </button>
          <button
            className="w-full px-3 py-1.5 text-xs text-left text-[var(--text-secondary)] hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)] transition-colors"
            onClick={handleCloseRight}
          >
            {t.frame.tabBar.closeRight}
          </button>
        </div>,
        document.body,
      )}
    </>
  );
};

export default TabBar;
