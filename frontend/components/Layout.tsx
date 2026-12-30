import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Film, User, Settings, Moon, MoonStar, Sun, Contrast, PanelLeft, PanelRight, FolderOpen, Save, Loader2, Check, AlertCircle, Scissors } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useKeyboardShortcuts, ShortcutConfig, GLOBAL_SHORTCUTS_CONFIG } from '../hooks/useKeyboardShortcuts';
import KeyboardShortcutsHelp from './KeyboardShortcutsHelp';
import CommandPalette from './CommandPalette';
import { Command } from '../hooks/useCommandPalette';
import { useLanguage } from '../contexts/LanguageContext';
import { useTheme } from '../contexts/ThemeContext';
import { useWorkbench } from '../contexts/WorkbenchContext';
import { useAIAssistantUI } from '../contexts/AIAssistantContext';
import { useToast } from '../contexts/ToastContext';
import OnboardingOverlay from './Onboarding/OnboardingOverlay';
import { useOnboarding, OnboardingStep } from '../hooks/useOnboarding';
import NetworkStatusBar from './NetworkStatusBar';
import { WindowControls } from './TitleBar';
import ActivityBarSidebar from './ActivityBar/ActivityBarSidebar';
import AIAssistantSidePanel from './ActivityBar/AIAssistantSidePanel';
import AppMenuBar, { AppMenu } from './ActivityBar/AppMenuBar';
import InternalMailbox from './InternalMailbox';
import { isDesktop, matchesViewportQuery } from '../utils/runtimeMode';
import { listProjects, openProject, openProjectWindow, type ProjectMetadata, isTauri } from '../services/localApi';
import { flushBrowserPendingSync } from '../services/localStore';
import type { ProjectSaveReason } from '../services/projectSave';
import { mapLocalProject } from '../services/projects';
import { toErrorMessage } from '../utils/errorMessage';

interface LayoutProps {
  children: React.ReactNode;
}

// 响应式断点 Hook
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => matchesViewportQuery(query));
  
  useEffect(() => {
    if (typeof window === 'undefined') return;
    
    const mql = window.matchMedia(query);
    const handler = () => setMatches(matchesViewportQuery(query));
    
    mql.addEventListener('change', handler);
    window.addEventListener('resize', handler);
    return () => {
      mql.removeEventListener('change', handler);
      window.removeEventListener('resize', handler);
    };
  }, [query]);
  
  return matches;
}

const Layout: React.FC<LayoutProps> = ({ children }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const { t, setLanguage } = useLanguage();
  const { theme, setTheme } = useTheme();
  const {
    currentProject,
    switchProject,
    leftSidebarTab,
    setLeftSidebarTab,
    hasUnsavedChanges,
    saveProject,
    projectSaveStatus,
    lastSavedAt,
    saveError,
  } = useWorkbench();
  const { isOpen: isAIAssistantOpen, toggle: toggleAIAssistant } = useAIAssistantUI();
  const { showToast } = useToast();
  // 桌面端本地优先：不依赖后端，跳过健康检测（网络仅反映联网状态）
  const offlineMode = isDesktop();

  // ===== 工程保存（顶部保存按钮 / 文件菜单 / Ctrl+S / 关闭窗口自动保存共用） =====
  const handleSaveProject = useCallback(async (options: { silent?: boolean; reason?: ProjectSaveReason } = {}): Promise<boolean> => {
    if (!currentProject) {
      if (!options.silent) showToast('请先打开工程', 'info');
      return false;
    }
    const result = await saveProject({ reason: options.reason || 'manual' });
    if (result.ok) {
      if (!options.silent) showToast('工程已保存', 'success');
    } else if (!options.silent) {
      showToast(`保存失败：${result.errors[0] || '请重试'}`, 'error');
    }
    return result.ok;
  }, [currentProject, saveProject, showToast]);
  const saveProjectRef = useRef(saveProject);
  saveProjectRef.current = saveProject;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const handleSaveProjectRef = useRef(handleSaveProject);
  handleSaveProjectRef.current = handleSaveProject;

  // 离开工作台去工程列表前先自动保存当前工程，避免未落盘草稿随编辑器卸载丢失
  const leaveToProjects = useCallback(async () => {
    if (currentProject) {
      const ok = await handleSaveProject({ silent: true, reason: 'switch' });
      if (!ok) {
        showToast('自动保存当前工程失败，已取消离开，请重试保存', 'error');
        return;
      }
    }
    navigate('/welcome');
  }, [currentProject, handleSaveProject, navigate, showToast]);

  // 关闭窗口按钮 / 文件菜单「关闭窗口」：先保存再关闭
  const handleCloseWindow = useCallback(async () => {
    if (currentProject) {
      const ok = await handleSaveProject({ silent: true, reason: 'close' });
      if (!ok) {
        showToast('自动保存失败，已取消关闭，请重试保存', 'error');
        return;
      }
    }
    if (isTauri()) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().close();
        return;
      } catch (err) {
        console.warn('[Layout] Tauri 关闭窗口失败，回退 window.close:', err);
      }
    }
    window.close();
  }, [currentProject, handleSaveProject, showToast]);

  // 全局 Ctrl/Cmd+S：即使在输入框/提示词编辑区内也优先保存工程
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        void handleSaveProjectRef.current({ reason: 'shortcut' });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // 桌面端：拦截系统关闭（标题栏 X / Alt+F4），等待自动保存完成后再真正关闭
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let closing = false;
    void (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const off = await win.onCloseRequested(async (event) => {
          event.preventDefault();
          if (closing) return;
          closing = true;
          try {
            const result = await saveProjectRef.current({ reason: 'close', silent: true });
            if (!result.ok) {
              showToastRef.current(`自动保存失败，已取消关闭：${result.errors[0] || '请重试'}`, 'error');
              return;
            }
            off();
            unlisten = null;
            await win.close();
          } catch (err) {
            showToastRef.current(`关闭前自动保存失败：${toErrorMessage(err) || '请重试'}`, 'error');
          } finally {
            closing = false;
          }
        });
        unlisten = off;
        if (disposed) {
          off();
          unlisten = null;
        }
      } catch (err) {
        console.warn('[Layout] 注册窗口关闭自动保存失败:', err);
      }
    })();
    return () => {
      disposed = true;
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
    };
  }, []);

  // 浏览器形态：页面隐藏/卸载前同步落盘 localStorage 队列，并尽力排空当前草稿
  useEffect(() => {
    if (isTauri()) return;
    const flushOnHide = () => {
      flushBrowserPendingSync();
      void saveProjectRef.current({ reason: 'unload', silent: true });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushBrowserPendingSync();
        void saveProjectRef.current({ reason: 'visibility', silent: true });
      }
    };
    window.addEventListener('pagehide', flushOnHide);
    window.addEventListener('beforeunload', flushOnHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flushOnHide);
      window.removeEventListener('beforeunload', flushOnHide);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // 活动栏点击：切换左侧栏活动（再次点击同一活动则收起）
  const switchWorkbenchLeftTab = useCallback((tabId: string) => {
    setLeftSidebarTab(leftSidebarTab === tabId ? null : tabId);
  }, [leftSidebarTab, setLeftSidebarTab]);

  // 菜单「打开最近的工程」：按需刷新注册表中的本地工程
  const loadRecentProjects = useCallback(async () => {
    setRecentLoading(true);
    try {
      setRecentProjects(await listProjects());
    } catch (err) {
      console.warn('[Layout] 加载最近工程失败:', err);
    } finally {
      setRecentLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRecentProjects();
  }, [loadRecentProjects]);

  const handleOpenRecent = useCallback(async (meta: ProjectMetadata) => {
    if (!meta.path) {
      showToast(t.welcome.openFailed, 'error');
      return;
    }
    try {
      const opened = await openProject(meta.path);
      const project = mapLocalProject(opened);
      if (!(await switchProject(project))) return;
      localStorage.setItem('nanostory_last_project_id', String(project.id));
      navigate('/');
    } catch (err) {
      showToast(toErrorMessage(err) || t.welcome.openFailed, 'error');
    }
  }, [navigate, switchProject, showToast, t]);

  /** 设置：有工程时打开工作台设置标签；无工程时进入应用级标签容器 */
  const openSettings = useCallback(() => {
    if (currentProject) {
      // 双保险：PreviewEditor 已挂载时事件立即生效；尚未水合完成时（如刚建完工程
      // 就点设置）靠一次性标记在水合后消费，避免 100ms 定时器赶不上挂载而丢事件。
      localStorage.setItem('pending_open_settings', '1');
      navigate('/');
      window.dispatchEvent(new CustomEvent('openSettingsTab'));
    } else {
      navigate('/app-tabs');
    }
  }, [currentProject, navigate]);

  // 纯网络连通性指示（在线/无网），不再把“离线模式/本地模式”当作功能概念展示
  const [showShortcutsHelp, setShowShortcutsHelp] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [recentProjects, setRecentProjects] = useState<ProjectMetadata[]>([]);
  const [recentLoading, setRecentLoading] = useState(false);

  // 响应式断点
  const isMobile = useMediaQuery('(max-width: 767px)');

  // 导航项配置（移动端底部导航）
  const navItems = useMemo(() => ([{ path: '/', icon: Film, label: t.nav.workspace }]), [t]);


  // 监听全屏状态变化
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    setIsFullscreen(!!document.fullscreenElement);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  // 切换全屏
  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch (err) {
      console.error('Fullscreen error:', err);
    }
  };



  // 命令面板命令列表
  const commands: Command[] = useMemo(() => [
    // 导航类
    { id: 'nav-workspace', title: t.nav.workspace, category: 'navigation', icon: <Film className="w-4 h-4" />, shortcut: 'Ctrl+1', action: () => navigate('/'), keywords: ['studio', '工作台', '创作'] },
    // 资产管理已集成到工作台标签页，不再作为独立入口
    // { id: 'nav-assets', title: t.nav.assets, category: 'navigation', icon: <Package className="w-4 h-4" />, shortcut: 'Ctrl+2', action: () => navigate('/assets'), keywords: ['asset', '素材', '角色'] },
    { id: 'nav-projects', title: t.nav.projects, category: 'navigation', icon: <FolderOpen className="w-4 h-4" />, shortcut: 'Ctrl+2', action: () => { void leaveToProjects(); }, keywords: ['project', '工程'] },
    // { id: 'nav-sketch', title: t.nav.sketch, category: 'navigation', icon: <Pencil className="w-4 h-4" />, shortcut: 'Ctrl+4', action: () => navigate('/sketch'), keywords: ['draw', '绘制', '草图'] },
    { id: 'nav-settings', title: t.nav.settings, category: 'navigation', icon: <Settings className="w-4 h-4" />, shortcut: 'Ctrl+5', action: openSettings, keywords: ['setting', '设置', '偏好'] },
    // 操作类
    { id: 'action-shortcuts', title: t.commandPalette.commands.showShortcuts, category: 'action', action: () => setShowShortcutsHelp(true), keywords: ['keyboard', '快捷键', 'shortcut'] },
    // 设置类
    { id: 'settings-dark', title: t.commandPalette.commands.themeDark, category: 'settings', icon: <Moon className="w-4 h-4" />, action: () => setTheme('dark'), keywords: ['theme', '主题', '深色', 'dark'] },
    { id: 'settings-light', title: t.commandPalette.commands.themeLight, category: 'settings', icon: <Sun className="w-4 h-4" />, action: () => setTheme('light'), keywords: ['theme', '主题', '浅色', 'light'] },
    { id: 'settings-high-contrast', title: t.commandPalette.commands.themeHighContrast, category: 'settings', icon: <Contrast className="w-4 h-4" />, action: () => setTheme('high-contrast'), keywords: ['theme', '主题', '高对比度', 'contrast'] },
    { id: 'settings-night-light', title: t.commandPalette.commands.themeSystem, category: 'settings', icon: <MoonStar className="w-4 h-4" />, action: () => setTheme('night-light'), keywords: ['theme', '主题', '夜间', 'night light', 'nightlight'] },
    { id: 'settings-lang-zh', title: t.commandPalette.commands.langZh, category: 'settings', action: () => setLanguage('zh-CN'), keywords: ['language', '语言', '中文'] },
    { id: 'settings-lang-en', title: t.commandPalette.commands.langEn, category: 'settings', action: () => setLanguage('en-US'), keywords: ['language', '语言', 'english'] },
  ], [t, navigate, setTheme, setLanguage, switchWorkbenchLeftTab, openSettings, leaveToProjects]);

  // 全局快捷键
  const globalShortcuts = useMemo<ShortcutConfig[]>(() => [
    {
      ...GLOBAL_SHORTCUTS_CONFIG.NAVIGATE_WORKSPACE,
      action: () => navigate('/'),
    },
    // 资产管理已集成到工作台标签页，快捷键已移除
    // {
    //   ...GLOBAL_SHORTCUTS_CONFIG.NAVIGATE_ASSETS,
    //   action: () => navigate('/assets'),
    // },
    {
      ...GLOBAL_SHORTCUTS_CONFIG.NAVIGATE_PROJECTS,
      action: () => { void leaveToProjects(); },
    },
    // {
    //   ...GLOBAL_SHORTCUTS_CONFIG.NAVIGATE_SKETCH,
    //   action: () => navigate('/sketch'),
    // },
    {
      ...GLOBAL_SHORTCUTS_CONFIG.NAVIGATE_SETTINGS,
      action: openSettings,
    },
    {
      ...GLOBAL_SHORTCUTS_CONFIG.SHOW_HELP,
      action: () => setShowShortcutsHelp(true),
    },
    {
      ...GLOBAL_SHORTCUTS_CONFIG.COMMAND_PALETTE,
      action: () => setIsCommandPaletteOpen(true),
    },
  ], [navigate, switchWorkbenchLeftTab, openSettings, leaveToProjects]);

  // 注册全局快捷键
  useKeyboardShortcuts(globalShortcuts);

  // 引导系统步骤配置（首尾为居中步骤，无 target）
  const onboardingSteps: OnboardingStep[] = useMemo(() => [
    { title: t.onboarding?.steps?.welcome?.title || '欢迎使用 AI 视频编辑器', description: t.onboarding?.steps?.welcome?.description || '跟随几步引导，快速了解界面布局与核心功能。随时可按右上角跳过。' },
    { title: t.onboarding?.steps?.finish?.title || '准备就绪', description: t.onboarding?.steps?.finish?.description || '现在可以从工作台创建您的第一个项目，开启 AI 视频创作之旅。' },
  ], [t]);

  // 引导系统（移动端禁用）
  const onboarding = useOnboarding(onboardingSteps, isMobile);

  // 监听重置引导事件
  useEffect(() => {
    const handler = () => onboarding.resetOnboarding();
    window.addEventListener('reset-onboarding', handler);
    return () => window.removeEventListener('reset-onboarding', handler);
  }, [onboarding.resetOnboarding]);

  // ===== VSCode 式应用菜单（文件/编辑/查看/转到/帮助） =====
  const handleNewWindow = useCallback(async () => {
    try {
      await openProjectWindow();
    } catch (err) {
      showToast(toErrorMessage(err) || '新建窗口失败', 'error');
    }
  }, [showToast]);

  const appMenus = useMemo<AppMenu[]>(() => {
    const execCmd = (cmd: string) => {
      try { (document as any).execCommand?.(cmd); } catch { /* 忽略 */ }
    };
    return [
      {
        id: 'file',
        label: t.menu.file,
        items: [
          { label: t.menu.newWindow, action: () => { void handleNewWindow(); } },
          { label: t.menu.newProject, shortcut: 'Ctrl+N', action: () => { void leaveToProjects(); } },
          { label: t.menu.openProject, shortcut: 'Ctrl+O', action: () => { void leaveToProjects(); } },
          { label: t.menu.openRecent, action: () => { void leaveToProjects(); }, submenu: recentLoading
            ? [{ label: t.menu.recentLoading, disabled: true }]
            : recentProjects.length
              ? recentProjects.map((p) => ({
                  label: p.name || '未命名',
                  action: () => { void handleOpenRecent(p); },
                }))
              : [{ label: t.menu.recentNone, disabled: true }] },
          { label: t.menu.recentManage, action: () => { void leaveToProjects(); } },
          { label: '-' },
          { label: t.menu.save, shortcut: 'Ctrl+S', action: () => { void handleSaveProject(); } },
          { label: t.menu.saveAll, shortcut: 'Ctrl+K S', disabled: true },
          { label: '-' },
          { label: t.menu.closeWindow, shortcut: 'Alt+F4', action: () => { void handleCloseWindow(); } },
        ],
      },
      {
        id: 'edit',
        label: t.menu.edit,
        items: [
          { label: t.menu.undo, shortcut: 'Ctrl+Z', action: () => execCmd('undo') },
          { label: t.menu.redo, shortcut: 'Ctrl+Y', action: () => execCmd('redo') },
          { label: '-' },
          { label: t.menu.cut, shortcut: 'Ctrl+X', action: () => execCmd('cut') },
          { label: t.menu.copy, shortcut: 'Ctrl+C', action: () => execCmd('copy') },
          { label: t.menu.paste, shortcut: 'Ctrl+V', action: () => execCmd('paste') },
          { label: '-' },
          { label: t.menu.selectAll, shortcut: 'Ctrl+A', action: () => execCmd('selectAll') },
        ],
      },
      {
        id: 'view',
        label: t.menu.view,
        items: [
          { label: t.menu.leftSidebar, shortcut: 'Ctrl+B', checked: !!leftSidebarTab, action: () => setLeftSidebarTab(leftSidebarTab ? null : 'workspace') },
          { label: t.menu.aiAssistant, checked: isAIAssistantOpen, action: toggleAIAssistant },
          { label: '-' },
          { label: t.menu.fullscreen, shortcut: 'F11', checked: isFullscreen, action: toggleFullscreen },
          { label: '-' },
          { label: t.menu.themeDark, checked: theme === 'dark', action: () => setTheme('dark') },
          { label: t.menu.themeLight, checked: theme === 'light', action: () => setTheme('light') },
          { label: t.menu.themeHighContrast, checked: theme === 'high-contrast', action: () => setTheme('high-contrast') },
          { label: t.menu.themeSystem, checked: theme === 'night-light', action: () => setTheme('night-light') },
        ],
      },
      {
        id: 'go',
        label: t.menu.go,
        items: [
          { label: t.menu.workspace, shortcut: 'Ctrl+1', action: () => navigate('/') },
          { label: t.menu.projects, shortcut: 'Ctrl+2', action: () => { void leaveToProjects(); } },
          { label: '-' },
          { label: t.menu.settings, shortcut: 'Ctrl+,', action: openSettings },
          { label: t.menu.commandPalette, shortcut: 'Ctrl+K', action: () => setIsCommandPaletteOpen(true) },
        ],
      },
      {
        id: 'help',
        label: t.menu.help,
        items: [
          { label: t.menu.keyboardShortcuts, shortcut: '?', action: () => setShowShortcutsHelp(true) },
          { label: t.menu.commandPalette, shortcut: 'Ctrl+K', action: () => setIsCommandPaletteOpen(true) },
          { label: '-' },
          { label: t.menu.about, action: () => showToast('AI视频编辑器 v1.0.0', 'info') },
        ],
      },
    ];
  }, [
    leftSidebarTab, setLeftSidebarTab, isAIAssistantOpen, toggleAIAssistant,
    isFullscreen, toggleFullscreen,
    theme, setTheme, navigate, switchWorkbenchLeftTab,
    setIsCommandPaletteOpen, setShowShortcutsHelp, showToast, t,
    recentProjects, recentLoading, handleOpenRecent, openSettings, handleNewWindow,
    handleSaveProject, handleCloseWindow, leaveToProjects,
  ]);

  return (
    <div className={`flex flex-col overflow-hidden ${isDesktop() ? 'h-screen w-screen' : 'h-full w-full'}`}>
      {/* 顶部菜单栏 - 通栏（VSCode 式，横跨活动栏与主区域） */}
      <header data-tauri-drag-region className="pro-toolbar relative z-50 h-11 items-center justify-between pl-3 pr-2 bg-(--bg-nav) border-b border-(--border-color) hide-on-mobile flex select-none shrink-0 w-full">
        {/* 左侧：VSCode 式应用菜单（原 logo 位置） */}
        <div data-tauri-drag-region className="flex items-center gap-1 min-w-0 flex-1">
          <AppMenuBar menus={appMenus} onMenuOpen={(id) => { if (id === 'file') void loadRecentProjects(); }} />
          {/* 当前打开的工程文件 */}
          {currentProject && (
            <div data-tauri-drag-region className="flex items-center gap-1.5 ml-3 min-w-0">
              <FolderOpen className="w-3 h-3 text-blue-500 shrink-0" />
              <span className="text-xs font-medium text-(--text-primary) truncate">
                {currentProject.name}
              </span>
              {hasUnsavedChanges && (
                <span className="text-orange-500 text-xs shrink-0" title="有未保存的更改">●</span>
              )}
            </div>
          )}
          {currentProject && (
            <div className="flex items-center gap-1.5 ml-2 shrink-0">
              <button
                type="button"
                onClick={() => { void handleSaveProject(); }}
                disabled={projectSaveStatus === 'saving'}
                title={saveError ? `上次保存失败：${saveError}（Ctrl+S 重试）` : '保存工程 (Ctrl+S)'}
                aria-label="保存工程"
                className={`inline-flex items-center gap-1 h-6 px-2 rounded border text-[11px] font-medium transition-colors disabled:opacity-60 ${
                  projectSaveStatus === 'error'
                    ? 'border-red-500/40 text-red-400 hover:bg-red-500/10'
                    : 'border-(--border-color) text-(--text-secondary) hover:text-(--text-primary) hover:bg-white/5'
                }`}
              >
                {projectSaveStatus === 'saving'
                  ? <Loader2 className="w-3 h-3 animate-spin" />
                  : projectSaveStatus === 'error'
                    ? <AlertCircle className="w-3 h-3" />
                    : projectSaveStatus === 'saved' && !hasUnsavedChanges
                      ? <Check className="w-3 h-3 text-emerald-400" />
                      : <Save className="w-3 h-3" />}
                <span>
                  {projectSaveStatus === 'saving'
                    ? '保存中…'
                    : projectSaveStatus === 'error'
                      ? '重试保存'
                      : '保存工程'}
                </span>
              </button>
              {lastSavedAt > 0 && projectSaveStatus !== 'saving' && !hasUnsavedChanges && !saveError && (
                <span className="text-[10px] text-(--text-muted) tabular-nums hidden md:inline" title="最近保存时间">
                  已保存 {new Date(lastSavedAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}
                </span>
              )}
            </div>
          )}
        </div>

        {/* 中间：可拖拽空白区（当左侧内容过多时收缩） */}
        <div data-tauri-drag-region className="shrink h-full min-w-25" />

        {/* 右侧：辅助控件 */}
        <div data-tauri-drag-region className="flex items-center gap-3">
          {/* 布局切换按钮组（VSCode 式），按方位排序：左侧栏 / 底部面板 / 右侧栏 */}
          <div className="flex items-center gap-0.5 bg-white/5 rounded-lg p-0.5">
            <button
              onClick={() => setLeftSidebarTab(leftSidebarTab ? null : 'workspace')}
              className={`p-1 rounded transition-colors ${
                leftSidebarTab
                  ? 'bg-(--accent)/15 text-(--accent)'
                  : 'text-(--text-muted) hover:text-(--text-primary) hover:bg-white/5'
              }`}
              aria-label="左侧栏"
              title="左侧栏"
            >
              <PanelLeft className="w-4 h-4" />
            </button>
            <button
              onClick={toggleAIAssistant}
              className={`p-1 rounded transition-colors ${
                isAIAssistantOpen
                  ? 'bg-(--accent)/15 text-(--accent)'
                  : 'text-(--text-muted) hover:text-(--text-primary) hover:bg-white/5'
              }`}
              aria-label="右侧栏"
              title="右侧栏（AI 助手）"
            >
              <PanelRight className="w-4 h-4" />
            </button>
          </div>
          {/* 剪辑拼接预览入口：查看/播放智能体拼好的时间线并导出成片 */}
          {currentProject && (
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('aivs:preview-edit', {
                detail: { projectId: currentProject.id, autoplay: false },
              }))}
              className="p-1 rounded transition-colors text-(--text-muted) hover:text-(--text-primary) hover:bg-white/5"
              aria-label="剪辑拼接预览"
              title="剪辑拼接预览"
            >
              <Scissors className="w-4 h-4" />
            </button>
          )}
          {/* 设置入口：在分镜工作台内以标签页打开，与菜单入口保持一致 */}
          <button
            onClick={openSettings}
            className="p-1 rounded transition-colors text-(--text-muted) hover:text-(--text-primary) hover:bg-white/5"
            aria-label="设置"
            title="设置"
          >
            <Settings className="w-4 h-4" />
          </button>
          {/* 积分余额入口已移除（商业化功能下线） */}
          <InternalMailbox />

          {isDesktop() && <WindowControls />}
        </div>
      </header>

      <div className="flex-1 min-h-0 flex bg-(--bg-app)">

      {/* VSCode 式左侧栏（内容面板，常驻可折叠可拖宽） */}
      <ActivityBarSidebar />

      {/* 右侧主区域 */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* 网络状态提示条 */}
        <NetworkStatusBar />

        {/* 小屏简化工具栏 */}
        {isMobile && (
          <header className="pro-toolbar h-12 flex items-center justify-center px-4 bg-(--bg-nav) border-b border-(--border-color)">
            <Link to="/" className="flex items-center gap-2">
              <div className="w-7 h-7 flex items-center justify-center bg-linear-to-br from-blue-500 to-blue-600 rounded-lg text-white text-sm font-bold tracking-tight">
                N
              </div>
              <span className="text-sm font-semibold text-(--text-primary)">
                {t.nav.studioName}
              </span>
            </Link>
          </header>
        )}

        {/* 主内容区：编辑区 + 右侧 AI 面板（同行） */}
        <div className="flex-1 flex min-w-0 min-h-0">
          <main className={`flex-1 overflow-hidden min-w-0 min-h-0 bg-(--bg-app) ${isMobile ? 'main-content-mobile' : ''}`}>
            {children}
          </main>
          {/* VSCode 式右侧 AI 助手面板 */}
          <AIAssistantSidePanel />
        </div>
      </div>

      {/* 小屏底部导航栏 */}
      {isMobile && (
        <nav className="mobile-bottom-nav show-on-mobile" role="navigation" aria-label={t.nav.bottomNav}>
          <div className="h-full flex items-center">
            {navItems.map((item) => {
              const isActive = location.pathname === item.path;
              const Icon = item.icon;
              
              return (
                <Link
                  key={item.path}
                  to={item.path}
                  className={`mobile-nav-item ${isActive ? 'active' : ''}`}
                  aria-label={item.label}
                  aria-current={isActive ? 'page' : undefined}
                >
                  <Icon className="w-5 h-5" />
                  <span className="mobile-nav-label">{item.label}</span>
                </Link>
              );
            })}
            {/* 本地用户中心入口 */}
            <button
              onClick={() => navigate('/user-center')}
              className="mobile-nav-item"
              aria-label={t.nav.userCenter}
            >
              <User className="w-5 h-5" />
              <span className="mobile-nav-label">{t.nav.my}</span>
            </button>
          </div>
        </nav>
      )}

      {/* 快捷键帮助面板 */}
      <KeyboardShortcutsHelp
        isOpen={showShortcutsHelp}
        onClose={() => setShowShortcutsHelp(false)}
      />

      {/* 命令面板 */}
      <CommandPalette
        isOpen={isCommandPaletteOpen}
        onClose={() => setIsCommandPaletteOpen(false)}
        commands={commands}
      />

      {/* 新手引导系统 */}
      <OnboardingOverlay
        isActive={onboarding.isActive}
        currentStep={onboarding.currentStep}
        currentStepIndex={onboarding.currentStepIndex}
        totalSteps={onboarding.totalSteps}
        onNext={onboarding.nextStep}
        onPrev={onboarding.prevStep}
        onSkip={onboarding.skip}
      />

      </div>

    </div>
  );
};

export default Layout;
