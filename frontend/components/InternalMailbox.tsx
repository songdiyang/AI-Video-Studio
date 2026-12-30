import React, { useState, useEffect, useCallback, useRef } from 'react';
import ReactDOM from 'react-dom';
import { Mail, X, CheckCheck, Trash2, MessageSquare, Megaphone, Bell, ChevronLeft, ClipboardList, Clock, Flag, ExternalLink, CheckCircle, XCircle, AlertTriangle, MoveDiagonal2, FolderOpen, Play } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useLanguage } from '../contexts/LanguageContext';
import { activeLongTasksAll, LONG_TASKS_UPDATED_EVENT, LONG_TASK_STATUS_LABEL, type LongTaskRecord } from '../services/longTasks';
import type { MailCategory } from '../services/localMail';
import { useTaskQueue } from './TaskQueueBubble/useTaskQueue';
import { getViewportSize } from '../utils/runtimeMode';

interface TaskData {
  taskId: number;
  title: string;
  description: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  priorityLabel: string;
  deadline: string | null;
  teamId: number;
  teamName: string;
  projectId: number | null;
  projectName: string | null;
  storyboardId: number | null;
  storyboardInfo: { id: number; scene_number: number } | null;
}

interface InternalMail {
  id: number;
  sender_type: 'system' | 'admin' | 'friend';
  title: string;
  content: string;
  mail_type: 'reply' | 'announce' | 'system' | 'task' | 'points_change' | 'warning';
  related_feedback_id: number | null;
  related_task_id: number | null;
  is_read: number;
  created_at: string;
  project_id?: number | null;
  project_name?: string | null;
  media_url?: string | null;
  media_kind?: 'video' | 'image' | null;
}

const MAIL_TYPE_CONFIG: Record<string, { label: string; icon: React.ReactNode; color: string }> = {
  reply: { label: '反馈回复', icon: <MessageSquare className="w-3.5 h-3.5" />, color: 'var(--accent-primary)' },
  announce: { label: '系统公告', icon: <Megaphone className="w-3.5 h-3.5" />, color: '#f59e0b' },
  system: { label: '系统通知', icon: <Bell className="w-3.5 h-3.5" />, color: '#10b981' },
  warning: { label: '任务警告', icon: <AlertTriangle className="w-3.5 h-3.5" />, color: '#ef4444' },
  task: { label: '任务指派', icon: <ClipboardList className="w-3.5 h-3.5" />, color: '#8b5cf6' },
  points_change: { label: '积分变动', icon: <Bell className="w-3.5 h-3.5" />, color: '#f59e0b' },
};

const PRIORITY_CONFIG: Record<string, { label: string; color: string; bgColor: string }> = {
  low: { label: '低', color: '#10b981', bgColor: '#10b98118' },
  medium: { label: '中', color: '#3b82f6', bgColor: '#3b82f618' },
  high: { label: '高', color: '#f59e0b', bgColor: '#f59e0b18' },
  urgent: { label: '紧急', color: '#ef4444', bgColor: '#ef444418' },
};

/**
 * 轻量级 Markdown 渲染（支持积分变动的颜色高亮）
 * 处理: **bold**, *italic*, `code`, ---, | table |, <span style="color:...">, 换行
 */
function renderLightMarkdown(text: string): React.ReactNode[] {
  const lines = text.split('\n');
  const result: React.ReactNode[] = [];
  let inTable = false;
  let tableRows: string[][] = [];
  let tableKey = 0;

  const flushTable = () => {
    if (tableRows.length === 0) return;
    const header = tableRows[0];
    const body = tableRows.slice(1);
    result.push(
      <table key={`table-${tableKey++}`} className="w-full text-sm border-collapse my-2" style={{ fontSize: '12px' }}>
        <thead>
          <tr>{header.map((cell, i) => (
            <th key={i} className="border-b py-1 px-2 text-left font-semibold" style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}>
              {renderInlineMarkdown(cell)}
            </th>
          ))}</tr>
        </thead>
        <tbody>
          {body.map((row, ri) => (
            <tr key={ri}>{row.map((cell, ci) => (
              <td key={ci} className="py-1 px-2" style={{ borderBottom: '1px solid var(--border-color)', color: 'var(--text-primary)' }}>
                {renderInlineMarkdown(cell)}
              </td>
            ))}</tr>
          ))}
        </tbody>
      </table>
    );
    tableRows = [];
    inTable = false;
  };

  const renderInlineMarkdown = (s: string): React.ReactNode => {
    // 处理 <span style="color:...">...</span>
    const parts: React.ReactNode[] = [];
    const spanRegex = /<span\s+style="color:(.*?)">(.*?)<\/span>/g;
    let lastIndex = 0;
    let match;
    let partKey = 0;
    while ((match = spanRegex.exec(s)) !== null) {
      if (match.index > lastIndex) {
        parts.push(...renderBasicInline(s.slice(lastIndex, match.index), partKey));
      }
      const color = match[1];
      const content = match[2];
      parts.push(<span key={`span-${partKey++}`} style={{ color, fontWeight: 'bold' }}>{content}</span>);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < s.length) {
      parts.push(...renderBasicInline(s.slice(lastIndex), partKey));
    }
    return parts.length === 1 ? parts[0] : <>{parts}</>;
  };

  const renderBasicInline = (s: string, keyOffset: number): React.ReactNode[] => {
    const result: React.ReactNode[] = [];
    // **bold**
    const boldRegex = /\*\*(.*?)\*\*/g;
    let lastIdx = 0;
    let m;
    while ((m = boldRegex.exec(s)) !== null) {
      if (m.index > lastIdx) result.push(s.slice(lastIdx, m.index));
      result.push(<strong key={`b-${keyOffset}-${m.index}`}>{m[1]}</strong>);
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < s.length) result.push(s.slice(lastIdx));
    return result.length > 0 ? result : [s];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 表格行
    if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
      // 分隔行跳过
      if (line.match(/^\|[\s\-:|]+\|$/)) continue;
      const cells = line.split('|').filter(c => c.trim() !== '').map(c => c.trim());
      tableRows.push(cells);
      inTable = true;
      continue;
    } else if (inTable) {
      flushTable();
    }

    // 水平线
    if (line.trim() === '---') {
      result.push(<hr key={`hr-${i}`} className="my-2" style={{ borderColor: 'var(--border-color)' }} />);
      continue;
    }

    // 空行
    if (line.trim() === '') {
      result.push(<div key={`br-${i}`} className="h-2" />);
      continue;
    }

    // 普通行
    result.push(<div key={`line-${i}`} className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
      {renderInlineMarkdown(line)}
    </div>);
  }

  if (inTable) flushTable();

  return result;
}

const InternalMailbox: React.FC = () => {
  // 站内信是常驻宿主：任务轮询在此启动，不再依赖已移除的悬浮任务球。
  useTaskQueue();
  const [isOpen, setIsOpen] = useState(false);
  const [category, setCategory] = useState<MailCategory>('system');
  const [activeTasks, setActiveTasks] = useState<LongTaskRecord[]>([]);
  const [mails, setMails] = useState<InternalMail[]>([]);
  const [total, setTotal] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [selectedMail, setSelectedMail] = useState<InternalMail | null>(null);
  const [taskStatus, setTaskStatus] = useState<Record<number, string>>({});
  const [taskLoading, setTaskLoading] = useState<number | null>(null);
  const [panelPosition, setPanelPosition] = useState<{ x: number; y: number }>({ x: 200, y: 60 });
  const [panelSize, setPanelSize] = useState({ width: 380, height: 520 });
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dragState = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const limit = 20;
  const refreshActiveTasks = useCallback(() => {
    setActiveTasks(activeLongTasksAll());
  }, []);

  useEffect(() => {
    refreshActiveTasks();
    window.addEventListener(LONG_TASKS_UPDATED_EVENT, refreshActiveTasks);
    return () => window.removeEventListener(LONG_TASKS_UPDATED_EVENT, refreshActiveTasks);
  }, [refreshActiveTasks]);

  useEffect(() => {
    setPage(1);
    setSelectedMail(null);
  }, [category]);

  // 打开前将面板定位到站内信按钮下方（钳制在视口内）
  const locatePanelNearTrigger = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    setPanelPosition({
      x: Math.max(8, Math.min(rect.left - 150, getViewportSize().width - panelSize.width - 8)),
      y: Math.max(8, Math.min(rect.bottom + 8, getViewportSize().height - panelSize.height - 8)),
    });
  }, [panelSize.width, panelSize.height]);

  // 支持外部事件打开（菜单栏/状态栏「任务」入口）
  useEffect(() => {
    const handleOpenRequest = () => {
      locatePanelNearTrigger();
      setIsOpen(true);
      setSelectedMail(null);
    };
    window.addEventListener('internal-mailbox:open', handleOpenRequest);
    return () => window.removeEventListener('internal-mailbox:open', handleOpenRequest);
  }, [locatePanelNearTrigger]);

  const fetchUnreadCount = useCallback(async () => {
    try {
      const res = await fetch('/api/mail/unread-count');
      if (res.ok) {
        const data = await res.json();
        setUnreadCount(data.count || 0);
      }
    } catch { /* ignore */ }
  }, []);

  const fetchMails = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/mail?page=${page}&limit=${limit}&category=${category}`);
      if (res.ok) {
        const data = await res.json();
        setMails(data.mails || []);
        setTotal(data.total || 0);
      }
    } catch (err) {
      console.error('获取站内信失败:', err);
    } finally {
      setLoading(false);
    }
  }, [page, category]);

  // Poll unread count every 30s
  useEffect(() => {
    fetchUnreadCount();
    const interval = setInterval(fetchUnreadCount, 30000);
    return () => clearInterval(interval);
  }, [fetchUnreadCount]);

  // Fetch mails when panel opens
  useEffect(() => {
    if (isOpen) {
      fetchMails();
    }
  }, [isOpen, fetchMails]);

  // 长任务完成等本地推送：立即刷新未读徽标与列表
  useEffect(() => {
    const onUpdated = () => {
      void fetchUnreadCount();
      if (isOpen) void fetchMails();
    };
    window.addEventListener('internal-mailbox:updated', onUpdated);
    return () => window.removeEventListener('internal-mailbox:updated', onUpdated);
  }, [fetchUnreadCount, fetchMails, isOpen]);

  // Click outside to close
  useEffect(() => {
    if (!isOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        setSelectedMail(null);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [isOpen]);

  const markAsRead = async (mailId: number) => {
    try {
      await fetch(`/api/mail/${mailId}/read`, { method: 'PATCH' });
      setMails(prev => prev.map(m => m.id === mailId ? { ...m, is_read: 1 } : m));
      setUnreadCount(prev => Math.max(0, prev - 1));
    } catch { /* ignore */ }
  };

  const markAllRead = async () => {
    try {
      await fetch('/api/mail/read-all', { method: 'PATCH' });
      setMails(prev => prev.map(m => ({ ...m, is_read: 1 })));
      setUnreadCount(0);
    } catch { /* ignore */ }
  };

  const deleteMail = async (mailId: number) => {
    try {
      await fetch(`/api/mail/${mailId}`, { method: 'DELETE' });
      const wasUnread = mails.find(m => m.id === mailId)?.is_read === 0;
      setMails(prev => prev.filter(m => m.id !== mailId));
      setTotal(prev => prev - 1);
      if (wasUnread) setUnreadCount(prev => Math.max(0, prev - 1));
      if (selectedMail?.id === mailId) setSelectedMail(null);
    } catch { /* ignore */ }
  };

  const openMail = (mail: InternalMail) => {
    setSelectedMail(mail);
    if (!mail.is_read) markAsRead(mail.id);
  };

  // 解析任务数据
  const parseTaskData = (content: string): TaskData | null => {
    try {
      return JSON.parse(content);
    } catch {
      return null;
    }
  };

  // 接受任务
  const acceptTask = async (taskId: number) => {
    setTaskLoading(taskId);
    try {
      const res = await fetch(`/api/tasks/${taskId}/accept`, {
        method: 'PATCH'
      });
      if (res.ok) {
        setTaskStatus(prev => ({ ...prev, [taskId]: 'accepted' }));
      } else {
        const data = await res.json();
        alert(data.error || '接受任务失败');
      }
    } catch (err) {
      console.error('接受任务失败:', err);
      alert('接受任务失败');
    } finally {
      setTaskLoading(null);
    }
  };

  // 拒绝任务
  const rejectTask = async (taskId: number) => {
    const reason = prompt('请输入拒绝原因（可选）：');
    if (reason === null) return; // 用户取消

    setTaskLoading(taskId);
    try {
      const res = await fetch(`/api/tasks/${taskId}/reject`, { 
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason })
      });
      if (res.ok) {
        setTaskStatus(prev => ({ ...prev, [taskId]: 'rejected' }));
      } else {
        const data = await res.json();
        alert(data.error || '拒绝任务失败');
      }
    } catch (err) {
      console.error('拒绝任务失败:', err);
      alert('拒绝任务失败');
    } finally {
      setTaskLoading(null);
    }
  };

  // 格式化截止时间
  const formatDeadline = (deadline: string | null) => {
    if (!deadline) return null;
    const d = new Date(deadline);
    const now = new Date();
    const diff = d.getTime() - now.getTime();
    const isOverdue = diff < 0;
    const days = Math.abs(Math.floor(diff / 86400000));
    
    return {
      text: d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      isOverdue,
      urgency: isOverdue ? '已逾期' : days === 0 ? '今天截止' : days <= 3 ? `${days}天后` : null
    };
  };

  const totalPages = Math.max(1, Math.ceil(total / limit));

  const formatTime = (dateStr: string) => {
    const d = new Date(dateStr);
    const now = new Date();
    const diff = now.getTime() - d.getTime();
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
    if (diff < 604800000) return `${Math.floor(diff / 86400000)} 天前`;
    return d.toLocaleDateString('zh-CN');
  };

  // Drag handlers
  const onDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const panel = panelRef.current;
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    dragState.current = { startX: e.clientX, startY: e.clientY, origX: rect.left, origY: rect.top };

    const onMove = (ev: MouseEvent) => {
      if (!dragState.current) return;
      const dx = ev.clientX - dragState.current.startX;
      const dy = ev.clientY - dragState.current.startY;
      setPanelPosition({
        x: Math.max(0, Math.min(getViewportSize().width - 380, dragState.current.origX + dx)),
        y: Math.max(0, Math.min(getViewportSize().height - 100, dragState.current.origY + dy)),
      });
    };
    const onUp = () => {
      dragState.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  const onResizeStart = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    const panel = panelRef.current;
    if (!panel) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget;
    const rect = panel.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = rect.width;
    const startHeight = rect.height;
    let frame: number | null = null;
    let pending = { width: startWidth, height: startHeight };
    target.setPointerCapture(event.pointerId);

    const commit = () => {
      frame = null;
      setPanelSize(pending);
    };
    const onMove = (moveEvent: PointerEvent) => {
      const maxWidth = Math.max(320, getViewportSize().width - rect.left - 8);
      const maxHeight = Math.max(300, getViewportSize().height - rect.top - 8);
      pending = {
        width: Math.max(320, Math.min(maxWidth, startWidth + moveEvent.clientX - startX)),
        height: Math.max(300, Math.min(maxHeight, startHeight + moveEvent.clientY - startY)),
      };
      if (frame === null) frame = requestAnimationFrame(commit);
    };
    const onStop = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onStop);
      target.removeEventListener('pointercancel', onStop);
      if (frame !== null) cancelAnimationFrame(frame);
      if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
      setPanelSize(pending);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onStop);
    target.addEventListener('pointercancel', onStop);
  }, []);

  const onResizeKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>) => {
    const dx = event.key === 'ArrowRight' ? 16 : event.key === 'ArrowLeft' ? -16 : 0;
    const dy = event.key === 'ArrowDown' ? 16 : event.key === 'ArrowUp' ? -16 : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPanelSize(prev => ({
      width: Math.max(320, Math.min(getViewportSize().width - rect.left - 8, prev.width + dx)),
      height: Math.max(300, Math.min(getViewportSize().height - rect.top - 8, prev.height + dy)),
    }));
  }, []);

  const panelContent = (
    <AnimatePresence>
      {isOpen && (
        <>
          {/* Overlay to capture clicks outside */}
          <div
            className="fixed inset-0 z-9998"
            onClick={() => { setIsOpen(false); setSelectedMail(null); }}
          />
          <motion.div
            ref={panelRef}
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96 }}
            transition={{ duration: 0.2 }}
            className="fixed rounded-2xl overflow-hidden shadow-2xl z-9999 flex flex-col"
            style={{
              top: panelPosition.y,
              left: panelPosition.x,
              width: panelSize.width,
              height: panelSize.height,
              backgroundColor: 'var(--bg-card)',
              border: '1px solid var(--border-color)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div
              className="flex items-center justify-between px-4 py-3 select-none cursor-move"
              style={{ borderBottom: '1px solid var(--border-color)' }}
              onMouseDown={onDragStart}
            >
              {selectedMail ? (
                <button onClick={() => setSelectedMail(null)} className="flex items-center gap-2 text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                  <ChevronLeft className="w-4 h-4" /> 返回列表
                </button>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>站内信</span>
                  {unreadCount > 0 && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full font-medium" style={{ backgroundColor: 'var(--accent-primary)', color: 'white' }}>
                      {unreadCount} 未读
                    </span>
                  )}
                </div>
              )}
              <div className="flex items-center gap-1">
                {!selectedMail && unreadCount > 0 && (
                  <button onClick={markAllRead} className="p-1.5 rounded-lg hover:bg-(--bg-input) transition-colors" title="全部已读">
                    <CheckCheck className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
                  </button>
                )}
                {!selectedMail && (
                  <div role="tablist" aria-label="站内信分类" className="ml-1 flex items-center gap-0.5 border-l border-(--border-color) pl-1">
                    {([
                      ['system', '系统信息', Bell],
                      ['official', '官方信息', Megaphone],
                      ['friend', '好友信息', MessageSquare],
                    ] as const).map(([id, label, Icon]) => (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-label={label}
                        aria-selected={category === id}
                        title={label}
                        onClick={() => setCategory(id)}
                        className={`rounded-md p-1.5 transition-colors ${category === id ? 'bg-(--accent-primary)/12 text-(--accent-primary)' : 'text-(--text-muted) hover:bg-(--bg-input) hover:text-(--text-primary)'}`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                      </button>
                    ))}
                  </div>
                )}
                <button onClick={() => { setIsOpen(false); setSelectedMail(null); }} className="p-1.5 rounded-lg hover:bg-(--bg-input) transition-colors" aria-label="关闭站内信">
                  <X className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
                </button>
              </div>
            </div>

            {/* Content */}
            <div className="flex-1 min-h-0 overflow-y-auto">
              <AnimatePresence mode="wait">
                {selectedMail ? (
                  /* Detail View */
                  <motion.div
                    key="detail"
                    initial={{ opacity: 0, x: 20 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: -20 }}
                    className="p-4"
                  >
                    <div className="flex items-center flex-wrap gap-2 mb-3">
                      {(() => {
                        const cfg = MAIL_TYPE_CONFIG[selectedMail.mail_type] || MAIL_TYPE_CONFIG.system;
                        return (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium" style={{ color: cfg.color, backgroundColor: `${cfg.color}18` }}>
                            {cfg.icon}{cfg.label}
                          </span>
                        );
                      })()}
                      {selectedMail.project_name && (
                        <span
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium max-w-[200px]"
                          title={`工程：${selectedMail.project_name}`}
                          style={{ color: 'var(--text-secondary)', backgroundColor: 'var(--bg-input)' }}
                        >
                          <FolderOpen className="w-3 h-3 shrink-0" />
                          <span className="truncate">{selectedMail.project_name}</span>
                        </span>
                      )}
                      <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        {formatTime(selectedMail.created_at)}
                      </span>
                    </div>
                    <h3 className="text-base font-semibold mb-3" style={{ color: 'var(--text-primary)' }}>
                      {selectedMail.title}
                    </h3>
                    
                    {/* 任务类型特殊展示 */}
                    {selectedMail.mail_type === 'task' ? (
                      (() => {
                        const taskData = parseTaskData(selectedMail.content);
                        if (!taskData) {
                          return <div className="text-sm" style={{ color: 'var(--text-secondary)' }}>无法解析任务数据</div>;
                        }
                        const deadline = formatDeadline(taskData.deadline);
                        const priorityCfg = PRIORITY_CONFIG[taskData.priority] || PRIORITY_CONFIG.medium;
                        const currentStatus = taskStatus[taskData.taskId];
                        
                        return (
                          <div className="space-y-4">
                            {/* 任务信息卡片 */}
                            <div className="p-3 rounded-lg" style={{ backgroundColor: 'var(--bg-input)' }}>
                              {/* 优先级和截止时间 */}
                              <div className="flex items-center gap-3 mb-3">
                                <span 
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium"
                                  style={{ color: priorityCfg.color, backgroundColor: priorityCfg.bgColor }}
                                >
                                  <Flag className="w-3 h-3" />
                                  {priorityCfg.label}优先级
                                </span>
                                {deadline && (
                                  <span 
                                    className="inline-flex items-center gap-1 text-[10px]"
                                    style={{ color: deadline.isOverdue ? '#ef4444' : 'var(--text-muted)' }}
                                  >
                                    <Clock className="w-3 h-3" />
                                    {deadline.text}
                                    {deadline.urgency && (
                                      <span className="font-medium" style={{ color: deadline.isOverdue ? '#ef4444' : '#f59e0b' }}>
                                        ({deadline.urgency})
                                      </span>
                                    )}
                                  </span>
                                )}
                              </div>
                              
                              {/* 任务描述 */}
                              {taskData.description && (
                                <div className="text-sm leading-relaxed mb-3" style={{ color: 'var(--text-secondary)' }}>
                                  {taskData.description}
                                </div>
                              )}
                              
                              {/* 关联信息 */}
                              <div className="flex flex-wrap gap-2 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                                <span>团队: {taskData.teamName}</span>
                                {taskData.projectName && (
                                  <span className="inline-flex items-center gap-0.5">
                                    项目: 
                                    <a 
                                      href={`/#/projects/${taskData.projectId}`} 
                                      className="hover:underline"
                                      style={{ color: 'var(--accent-primary)' }}
                                      onClick={(e) => e.stopPropagation()}
                                    >
                                      {taskData.projectName}
                                      <ExternalLink className="w-2.5 h-2.5 inline ml-0.5" />
                                    </a>
                                  </span>
                                )}
                                {taskData.storyboardInfo && (
                                  <span className="inline-flex items-center gap-0.5">
                                    分镜: 
                                    <a 
                                      href={`/#/projects/${taskData.projectId}/storyboard/${taskData.storyboardId}`}
                                      className="hover:underline"
                                      style={{ color: 'var(--accent-primary)' }}
                                      onClick={(e) => e.stopPropagation()}
                                    >
                                      第{taskData.storyboardInfo.scene_number}场
                                      <ExternalLink className="w-2.5 h-2.5 inline ml-0.5" />
                                    </a>
                                  </span>
                                )}
                              </div>
                            </div>
                            
                            {/* 任务状态和操作按钮 */}
                            <div className="flex items-center justify-between pt-3" style={{ borderTop: '1px solid var(--border-color)' }}>
                              {currentStatus === 'accepted' ? (
                                <span className="inline-flex items-center gap-1 text-xs font-medium" style={{ color: '#10b981' }}>
                                  <CheckCircle className="w-4 h-4" /> 已接受任务
                                </span>
                              ) : currentStatus === 'rejected' ? (
                                <span className="inline-flex items-center gap-1 text-xs font-medium" style={{ color: '#ef4444' }}>
                                  <XCircle className="w-4 h-4" /> 已拒绝任务
                                </span>
                              ) : (
                                <div className="flex gap-2">
                                  <button
                                    onClick={() => acceptTask(taskData.taskId)}
                                    disabled={taskLoading === taskData.taskId}
                                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-white transition-colors disabled:opacity-50"
                                    style={{ backgroundColor: '#10b981' }}
                                  >
                                    <CheckCircle className="w-3.5 h-3.5" />
                                    {taskLoading === taskData.taskId ? '处理中...' : '接受任务'}
                                  </button>
                                  <button
                                    onClick={() => rejectTask(taskData.taskId)}
                                    disabled={taskLoading === taskData.taskId}
                                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors hover:bg-red-500/10 disabled:opacity-50"
                                    style={{ color: '#ef4444' }}
                                  >
                                    <XCircle className="w-3.5 h-3.5" /> 拒绝
                                  </button>
                                </div>
                              )}
                              <button
                                onClick={() => deleteMail(selectedMail.id)}
                                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-red-400 hover:bg-red-500/10 transition-colors"
                              >
                                <Trash2 className="w-3.5 h-3.5" /> 删除
                              </button>
                            </div>
                          </div>
                        );
                      })()
                    ) : (
                      /* 普通消息展示（points_change 使用 Markdown 渲染） */
                      <>
                        {selectedMail.mail_type === 'points_change' ? (
                          <div className="text-sm leading-relaxed">
                            {renderLightMarkdown(selectedMail.content)}
                          </div>
                        ) : (
                          <div className="text-sm leading-relaxed whitespace-pre-wrap" style={{ color: 'var(--text-secondary)' }}>
                            {selectedMail.content}
                          </div>
                        )}
                        {selectedMail.media_url && selectedMail.media_kind && (
                          <div className="mt-3">
                            {selectedMail.media_kind === 'video' ? (
                              <video
                                key={selectedMail.media_url}
                                src={selectedMail.media_url}
                                className="w-full max-h-72 rounded-lg bg-black"
                                style={{ border: '1px solid var(--border-color)' }}
                                controls
                                playsInline
                              />
                            ) : (
                              <img
                                src={selectedMail.media_url}
                                alt={selectedMail.title}
                                className="w-full max-h-72 rounded-lg object-contain"
                                style={{ border: '1px solid var(--border-color)' }}
                                loading="lazy"
                              />
                            )}
                          </div>
                        )}
                        <div className="mt-4 pt-3 flex justify-end" style={{ borderTop: '1px solid var(--border-color)' }}>
                          <button
                            onClick={() => deleteMail(selectedMail.id)}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-red-400 hover:bg-red-500/10 transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" /> 删除
                          </button>
                        </div>
                      </>
                    )}
                  </motion.div>
                ) : (
                  /* List View */
                  <motion.div
                    key="list"
                    initial={{ opacity: 0, x: -20 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: 20 }}
                  >
                    {activeTasks.length > 0 && (
                      <section className="mx-3 mb-2 rounded-lg border border-(--accent-primary)/20 bg-(--accent-primary)/5 p-2.5" aria-label="进行中的后台任务">
                        <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-(--accent-primary)">
                          <ClipboardList className="h-3.5 w-3.5" />
                          <span>后台任务进行中</span>
                          <span className="ml-auto text-[10px] opacity-75">{activeTasks.length}</span>
                        </div>
                        <div className="space-y-2">
                          {activeTasks.slice(0, 3).map(task => (
                            <div key={task.jobId}>
                              <div className="flex items-center gap-2 text-[11px]">
                                <span className="min-w-0 flex-1 truncate text-(--text-primary)">{task.title}</span>
                                {task.projectName && (
                                  <span className="shrink-0 max-w-24 truncate text-[10px] text-(--text-secondary)" title={`工程：${task.projectName}`}>
                                    {task.projectName}
                                  </span>
                                )}
                                <span className="shrink-0 text-[10px] text-(--text-muted)">{LONG_TASK_STATUS_LABEL[task.status]} {task.progress}%</span>
                              </div>
                              <div className="mt-1 h-1 overflow-hidden rounded-full bg-(--bg-input)">
                                <div className="h-full rounded-full bg-(--accent-primary) transition-[width] duration-300" style={{ width: `${Math.max(0, Math.min(100, task.progress))}%` }} />
                              </div>
                            </div>
                          ))}
                          {activeTasks.length > 3 && <p className="text-[10px] text-(--text-muted)">另有 {activeTasks.length - 3} 个任务进行中</p>}
                        </div>
                      </section>
                    )}
                    {loading ? (
                      <div className="py-12 text-center text-sm" style={{ color: 'var(--text-muted)' }}>加载中...</div>
                    ) : mails.length === 0 ? (
                      <div className="py-12 text-center">
                        <Mail className="w-10 h-10 mx-auto mb-3" style={{ color: 'var(--text-muted)', opacity: 0.3 }} />
                        <p className="text-sm" style={{ color: 'var(--text-muted)' }}>暂无{category === 'system' ? '系统' : category === 'official' ? '官方' : '好友'}信息</p>
                      </div>
                    ) : (
                      <>
                        {mails.map(mail => {
                          const cfg = MAIL_TYPE_CONFIG[mail.mail_type] || MAIL_TYPE_CONFIG.system;
                          return (
                            <div
                              key={mail.id}
                              onClick={() => openMail(mail)}
                              className="w-full text-left px-4 py-3 transition-colors hover:bg-(--bg-input) flex gap-3 items-start cursor-pointer"
                              style={{ borderBottom: '1px solid var(--border-color)', opacity: mail.is_read ? 0.7 : 1 }}
                            >
                              {/* Unread dot */}
                              <div className="mt-1.5 shrink-0">
                                {!mail.is_read ? (
                                  <span className="block w-2 h-2 rounded-full bg-(--accent-primary)" />
                                ) : (
                                  <span className="block w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--border-color)' }} />
                                )}
                              </div>
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2 mb-1">
                                  <span className="inline-flex items-center gap-0.5 text-[10px] font-medium" style={{ color: cfg.color }}>
                                    {cfg.icon}
                                  </span>
                                  <span className={`text-sm truncate ${!mail.is_read ? 'font-semibold' : 'font-normal'}`} style={{ color: 'var(--text-primary)' }}>
                                    {mail.title}
                                  </span>
                                </div>
                                <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                                  {mail.content}
                                </p>
                                {mail.media_url && mail.media_kind && (
                                  <div
                                    className="mt-1.5 relative w-24 h-14 rounded-md overflow-hidden"
                                    style={{ border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-input)' }}
                                  >
                                    {mail.media_kind === 'video' ? (
                                      <>
                                        <video
                                          src={`${mail.media_url}#t=0.1`}
                                          className="w-full h-full object-cover"
                                          muted
                                          playsInline
                                          preload="metadata"
                                        />
                                        <span className="absolute inset-0 flex items-center justify-center bg-black/25 pointer-events-none">
                                          <Play className="w-4 h-4 text-white fill-white" />
                                        </span>
                                      </>
                                    ) : (
                                      <img
                                        src={mail.media_url}
                                        alt={mail.title}
                                        className="w-full h-full object-cover"
                                        loading="lazy"
                                      />
                                    )}
                                  </div>
                                )}
                                <div className="flex items-center flex-wrap gap-2 mt-1 min-w-0">
                                  {mail.project_name && (
                                    <span
                                      className="inline-flex items-center gap-1 text-[10px] min-w-0 max-w-full"
                                      title={`工程：${mail.project_name}`}
                                      style={{ color: 'var(--text-secondary)' }}
                                    >
                                      <FolderOpen className="w-3 h-3 shrink-0" />
                                      <span className="truncate">{mail.project_name}</span>
                                    </span>
                                  )}
                                  <span className="text-[10px] shrink-0" style={{ color: 'var(--text-muted)' }}>
                                    {formatTime(mail.created_at)}
                                  </span>
                                </div>
                              </div>
                              <button
                                onClick={e => { e.stopPropagation(); deleteMail(mail.id); }}
                                className="p-1 rounded hover:bg-red-500/10 transition-colors shrink-0 mt-1"
                                title="删除"
                              >
                                <Trash2 className="w-3.5 h-3.5 text-red-400/60 hover:text-red-400" />
                              </button>
                            </div>
                          );
                        })}
                        {/* Pagination */}
                        {totalPages > 1 && (
                          <div className="flex items-center justify-center gap-3 py-3">
                            <button
                              onClick={() => setPage(p => Math.max(1, p - 1))}
                              disabled={page <= 1}
                              className="text-xs px-2 py-1 rounded disabled:opacity-30"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              上一页
                            </button>
                            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{page}/{totalPages}</span>
                            <button
                              onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                              disabled={page >= totalPages}
                              className="text-xs px-2 py-1 rounded disabled:opacity-30"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              下一页
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
            <button
              type="button"
              aria-label="调整站内信窗口大小"
              title="拖拽调整大小；方向键可微调"
              onPointerDown={onResizeStart}
              onKeyDown={onResizeKeyDown}
              className="absolute bottom-1 right-1 z-10 rounded p-1 text-(--text-muted) hover:text-(--text-primary) hover:bg-white/5 cursor-nwse-resize touch-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-(--accent-primary)"
            >
              <MoveDiagonal2 className="h-3.5 w-3.5" />
            </button>
          </motion.div>
          </>
        )}
      </AnimatePresence>
  );

  return (
    <>
      {/* Trigger Button */}
      <button
        ref={triggerRef}
        onClick={() => {
          if (!isOpen) {
            locatePanelNearTrigger();
          }
          setIsOpen(!isOpen);
          setSelectedMail(null);
        }}
        className="relative p-1.5 rounded-lg text-(--text-muted) hover:text-(--text-primary) hover:bg-white/5 transition-colors"
        aria-label="站内信"
        title="站内信"
      >
        <Mail className="w-4 h-4" />
        {unreadCount > 0 ? (
          <span className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 bg-red-500 text-white text-[10px] font-bold rounded-full flex items-center justify-center leading-none">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        ) : activeTasks.length > 0 ? (
          <span className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 bg-blue-500 text-white text-[10px] font-bold rounded-full flex items-center justify-center leading-none" title={`${activeTasks.length} 个后台任务进行中`}>
            {activeTasks.length > 99 ? '99+' : activeTasks.length}
          </span>
        ) : null}
      </button>

      {/* Portal: render panel at document.body to avoid stacking context issues */}
      {ReactDOM.createPortal(panelContent, document.body)}
    </>
  );
};

export default InternalMailbox;
