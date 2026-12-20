import React, { useState, useCallback, useEffect, memo } from 'react';
import { Card, CardBody, Tooltip } from '@heroui/react';
import { ImageIcon, Pencil } from 'lucide-react';
import { StoryboardScene } from '../useSceneManager';
import { TaskState } from '../../../hooks/useTaskRunner';
import VideoPreviewModal from './VideoPreviewModal';
import LazyImage from '../../../components/LazyImage';
import { useToast } from '../../../contexts/ToastContext';
import { useConfirm } from '../../../contexts/ConfirmContext';
import type { StoryboardValidationIssue } from '../utils/validateStoryboardContent';
import { getWorstSeverity } from '../utils/validateStoryboardContent';
import StoryboardLockButton from '../components/StoryboardLockButton';
import { ShotSizeBadge, ShotSizeSelector } from '../components/ShotSizeSelector';
import { FrameTypeSelector } from '../components/FrameTypeSelector';

export interface SceneCardProps {
  scene: StoryboardScene;
  index: number;
  isSelected: boolean;
  isFirst: boolean;
  isLast: boolean;
  projectId?: number | null;
  scriptId?: number | null;
  onSelect: (id: number) => void;
  onMoveUp: (id: number) => void;
  onMoveDown: (id: number) => void;
  onDelete: (id: number) => void;
  onUpdateDescription: (id: number, description: string) => Promise<boolean>;
  onGenerateImage: (id: number, prompt: string, regenerateTarget?: 'first' | 'last' | 'both', forceRegenerate?: boolean) => Promise<{ success: boolean; error?: string }>;
  onGenerateVideo: (id: number) => Promise<{ success: boolean; error?: string }>;
  onUpdateScene?: (id: number, updates: Partial<StoryboardScene>) => void;
  onOpenSketchEditor?: (id: number) => void;
  imageTask?: TaskState;
  videoTask?: TaskState;
  validationIssues?: StoryboardValidationIssue[];
  onContextMenu?: (e: React.MouseEvent) => void;
}

const SceneCard: React.FC<SceneCardProps> = ({
  scene,
  index,
  isSelected,
  onSelect,
  onUpdateDescription,
  onGenerateVideo,
  onUpdateScene,
  imageTask,
  videoTask,
  validationIssues,
  onContextMenu
}) => {
  // baseDescription 为可选字段，编辑态统一按空字符串归一化，避免 undefined 参与保存与比较
  const originalDescription = scene.baseDescription ?? '';

  const [isEditingDescription, setIsEditingDescription] = useState(false);
  const [editedDescription, setEditedDescription] = useState(originalDescription);
  const [isSavingDescription, setIsSavingDescription] = useState(false);
  const [showVideoPreview, setShowVideoPreview] = useState(false);
  const { showToast } = useToast();
  const { confirm } = useConfirm();

  useEffect(() => {
    if (!isEditingDescription) {
      setEditedDescription(originalDescription);
    }
  }, [originalDescription, isEditingDescription]);

  const isGeneratingImage = imageTask?.status === 'pending' || imageTask?.status === 'running';
  const isGeneratingVideo = videoTask?.status === 'pending' || videoTask?.status === 'running';

  // 删除视频（数据库 + MinIO 存储桶）
  const handleDeleteVideo = useCallback(async () => {
    try {
      await fetch(`/api/storyboards/${scene.id}/media`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ videoUrl: null })
      });
      if (onUpdateScene) {
        onUpdateScene(scene.id, { videoUrl: undefined });
      }
      console.log('[SceneCard] 已删除视频, sceneId:', scene.id);
    } catch (err) {
      console.error('[SceneCard] 删除视频失败:', err);
    }
  }, [scene.id, onUpdateScene]);

  const handleSaveDescription = async () => {
    if (isSavingDescription) {
      return;
    }

    setIsSavingDescription(true);
    const success = await onUpdateDescription(scene.id, editedDescription);
    setIsSavingDescription(false);

    if (success) {
      setIsEditingDescription(false);
    }
  };

  // 右键菜单处理
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (onContextMenu) {
      onContextMenu(e);
    }
  };

  // 预检：生成视频前校验首尾帧+提示词完整性
  const validateForVideo = async (): Promise<{ ready: boolean; message?: string }> => {
    try {
      const res = await fetch(`/api/storyboards/${scene.id}/validate?type=video`);
      if (!res.ok) return { ready: true };
      const data = await res.json();
      if (!data.ready) {
        const msg = data.issues.map((i: any) => i.message).join('\n');
        return { ready: false, message: msg };
      }
      return { ready: true };
    } catch {
      return { ready: true };
    }
  };

  // 带预检的视频生成
  const handleGenerateVideo = async () => {
    const check = await validateForVideo();
    if (!check.ready) {
      showToast(`无法生成视频：${check.message}`, 'error');
      return;
    }
    const result = await onGenerateVideo(scene.id);
    if (!result.success) {
      showToast('视频生成失败，请稍后重试', 'error');
    }
  };

    // 计算检验标记的严重程度
    const validationSeverity = validationIssues && validationIssues.length > 0
      ? getWorstSeverity(validationIssues)
      : null;
  
  return (
    <>
      <Card
        className={`transition-all cursor-pointer rounded-lg group/scene ${
          isSelected
            ? 'border-l-2 border-l-[var(--accent)] border-y border-r border-[var(--border-color)] bg-[var(--bg-card-hover)]'
            : `border border-(--border-color) hover:border-(--accent)/30 bg-[var(--bg-card)]${scene.isLocked ? ' opacity-75' : ''}`
        }`}
        isPressable={false}
        onPress={() => onSelect(scene.id)}
        onContextMenu={handleContextMenu}
        onDoubleClick={() => {
          window.dispatchEvent(new CustomEvent('openSceneTab', {
            detail: { sceneId: scene.id }
          }));
        }}
      >
        <CardBody className="p-1.5 relative">
          {/* 操作按钮 - 悬浮显示在右上角 */}
          <div className="absolute top-1 right-1 z-10 flex items-center gap-0.5 opacity-0 group-hover/scene:opacity-100 transition-opacity">
            {/* 锁定按钮 */}
            <div onClick={(e) => e.stopPropagation()}>
              <StoryboardLockButton
                storyboardId={scene.id}
                isLocked={scene.isLocked || false}
                size="sm"
                onLockChange={(locked) => {
                  if (onUpdateScene) {
                    onUpdateScene(scene.id, { isLocked: locked });
                  }
                }}
              />
            </div>
          </div>

          <div 
            className="flex gap-1.5 min-w-0"
            onClick={() => onSelect(scene.id)}
            onContextMenu={handleContextMenu}
          >
            {/* 紧凑的序号 */}
            <div className="flex flex-col items-center justify-center w-5 flex-shrink-0 relative">
              <span className={`text-[11px] font-bold ${
                isSelected ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'
              }`}>
                {index + 1}
              </span>
              {/* 检验标记 */}
              {validationSeverity && (
                <span
                  className={`absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full ${
                    validationSeverity === 'error' ? 'bg-rose-500' :
                    validationSeverity === 'warning' ? 'bg-amber-500' : 'bg-sky-500'
                  }`}
                  title={validationIssues!.map(i => i.message).join('\n')}
                />
              )}
            </div>

            {/* 缩略图 - 支持拖拽到积木编辑器 */}
            {(scene.startFrame || scene.videoUrl) ? (
              <div 
                className="relative w-14 h-9 shrink-0 rounded overflow-hidden bg-(--bg-app) cursor-grab active:cursor-grabbing hover:ring-2 hover:ring-[var(--accent)]/50 transition-all"
                draggable={!!scene.startFrame}
                onDragStart={(e) => {
                  if (scene.startFrame) {
                    e.dataTransfer.setData('application/json', JSON.stringify({
                      type: 'reference-image',
                      imageUrl: scene.startFrame,
                      source: 'scene',
                      sceneId: scene.id,
                      sceneIndex: index
                    }));
                    e.dataTransfer.effectAllowed = 'copy';
                  }
                }}
                onClick={(e) => e.stopPropagation()}
                onContextMenu={handleContextMenu}
              >
                {scene.videoUrl ? (
                  <div 
                    className="w-full h-full flex items-center justify-center cursor-pointer bg-gradient-to-br from-rose-500/20 to-purple-500/20"
                    onClick={(e) => { e.stopPropagation(); setShowVideoPreview(true); }}
                  >
                    <div className="w-4 h-4 rounded-full bg-white/90 flex items-center justify-center">
                      <div className="w-0 h-0 border-t-[3px] border-t-transparent border-l-[5px] border-l-[var(--bg-app)] border-b-[3px] border-b-transparent ml-0.5" />
                    </div>
                  </div>
                ) : (
                  <LazyImage
                    src={scene.startFrame!}
                    alt={`分镜 ${index + 1} 缩略图`}
                    className="w-full h-full pointer-events-none"
                  />
                )}
                {/* 生成状态指示 */}
                {isGeneratingImage && (
                  <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
                    <div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  </div>
                )}
                {/* 草图指示图标 */}
                {scene.sketchUrl && (
                  <Tooltip content="已有草图">
                    <div className="absolute top-0.5 right-0.5 w-3.5 h-3.5 rounded-full bg-purple-500/80 flex items-center justify-center">
                      <Pencil className="w-2 h-2 text-white" />
                    </div>
                  </Tooltip>
                )}
              </div>
            ) : (
              <div className="relative w-14 h-9 flex-shrink-0 rounded border border-dashed border-[var(--border-color)] flex items-center justify-center bg-[var(--bg-app)]">
                {isGeneratingImage ? (
                  <div className="w-3 h-3 border-2 border-[var(--text-muted)] border-t-transparent rounded-full animate-spin" />
                ) : (
                  <ImageIcon className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                )}
                {/* 无图时的草图指示 */}
                {scene.sketchUrl && (
                  <Tooltip content="已有草图">
                    <div className="absolute top-0.5 right-0.5 w-3.5 h-3.5 rounded-full bg-purple-500/80 flex items-center justify-center">
                      <Pencil className="w-2 h-2 text-white" />
                    </div>
                  </Tooltip>
                )}
              </div>
            )}

            {/* 内容 */}
            <div className="flex-1 min-w-0 overflow-hidden pr-6">
              {/* 描述文字 - 可点击编辑 */}
              {isEditingDescription ? (
                <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="text"
                    value={editedDescription}
                    onChange={(e) => setEditedDescription(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        handleSaveDescription();
                      } else if (e.key === 'Escape') {
                        setIsEditingDescription(false);
                        setEditedDescription(originalDescription);
                      }
                    }}
                    onBlur={() => {
                      if (editedDescription !== originalDescription) {
                        handleSaveDescription();
                      } else {
                        setIsEditingDescription(false);
                      }
                    }}
                    autoFocus
                    className="flex-1 text-[11px] bg-[var(--bg-input)] border border-[var(--accent)]/50 rounded px-1.5 py-0.5 text-[var(--text-primary)] outline-none min-w-0"
                  />
                  {isSavingDescription && (
                    <div className="w-3 h-3 border-2 border-[var(--accent)] border-t-transparent rounded-full animate-spin flex-shrink-0" />
                  )}
                </div>
              ) : (
                <p
                  className="text-[11px] text-[var(--text-secondary)] leading-snug overflow-hidden text-ellipsis cursor-text hover:text-[var(--text-primary)] hover:bg-[var(--bg-input)] rounded px-0.5 -mx-0.5 transition-colors"
                  style={{
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical'
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsEditingDescription(true);
                  }}
                  title="点击编辑分镜描述"
                >
                  {scene.baseDescription || '暂无描述'}
                </p>
              )}
              {/* 元数据工具栏 - 紧凑单行 */}
              <div className="flex items-center gap-1 mt-0.5">
                {/* 景别 */}
                {onUpdateScene && (
                  <div onClick={(e) => e.stopPropagation()} className="flex-shrink-0">
                    <ShotSizeSelector
                      value={scene.shotType}
                      onChange={async (newValue) => {
                        onUpdateScene(scene.id, { shotType: newValue });
                      }}
                      compact={true}
                    />
                  </div>
                )}
                {!onUpdateScene && scene.shotType && (
                  <ShotSizeBadge value={scene.shotType} />
                )}
                {/* 画面类型 */}
                {onUpdateScene && (
                  <div onClick={(e) => e.stopPropagation()} className="flex-shrink-0">
                    <FrameTypeSelector
                      hasAction={scene.hasAction}
                      onChange={async (newHasAction) => {
                        // 如果画面类型没有变化，不做任何操作
                        if (newHasAction === scene.hasAction) return;

                        // 如果当前已有帧图片或视频，询问用户是否切换并重新生成
                        const hasFrames = !!(scene.startFrame || scene.endFrame || scene.imageUrl);
                        const hasVideo = !!scene.videoUrl;

                        if (hasFrames || hasVideo) {
                          const fromMode = scene.hasAction ? '运动（双图）' : '静止（单帧）';
                          const toMode = newHasAction ? '运动（双图）' : '静止（单帧）';
                          const confirmed = await confirm({
                            title: '切换画面类型',
                            message: `确定要从「${fromMode}」切换到「${toMode}」吗？\n\n切换后，现有的分镜图片将被视为其他历史阶段的产物，需要重新生成新的分镜图片。`,
                            type: 'warning',
                            confirmText: '切换并重新生成',
                            cancelText: '取消'
                          });
                          if (!confirmed) return;

                          // 先更新 hasAction 状态
                          onUpdateScene(scene.id, { hasAction: newHasAction });

                          // 清除现有帧和视频，表示这是其他历史阶段
                          try {
                            await fetch(`/api/storyboards/${scene.id}/media`, {
                              method: 'PATCH',
                              headers: {
                                'Content-Type': 'application/json',
                              },
                              body: JSON.stringify({
                                startFrame: null,
                                endFrame: null,
                                imageUrl: null,
                                videoUrl: null
                              })
                            });
                            // 更新本地状态清除帧和视频
                            onUpdateScene(scene.id, {
                              startFrame: undefined,
                              endFrame: undefined,
                              imageUrl: undefined,
                              videoUrl: undefined
                            });
                            showToast('画面类型已切换，请重新生成分镜图片', 'info');
                          } catch (err) {
                            console.error('[SceneCard] 清除历史帧失败:', err);
                            showToast('切换成功，但清除历史帧失败，请手动删除', 'warning');
                          }
                        } else {
                          // 没有帧和视频，直接切换
                          onUpdateScene(scene.id, { hasAction: newHasAction });
                        }
                      }}
                      compact={true}
                    />
                  </div>
                )}
                {!onUpdateScene && scene.hasAction && (
                  <span className="text-[10px] px-1 py-0.5 rounded bg-slate-500/15 text-slate-400 whitespace-nowrap">
                    运动
                  </span>
                )}
                {/* 状态标签 */}
                {scene.videoUrl && (
                  <span className="text-[10px] px-1 py-0.5 rounded bg-emerald-500/15 text-emerald-400 whitespace-nowrap">
                    视频
                  </span>
                )}
                {isGeneratingVideo && !scene.videoUrl && (
                  <span className="text-[10px] px-1 py-0.5 rounded bg-emerald-500/15 text-emerald-400 flex items-center gap-0.5 whitespace-nowrap">
                    <div className="w-1.5 h-1.5 border border-emerald-400 border-t-transparent rounded-full animate-spin" />
                    生成中
                  </span>
                )}
                {scene.isLocked && (
                  <span className="text-[10px] px-1 py-0.5 rounded bg-amber-500/15 text-amber-400 whitespace-nowrap">
                    已锁定
                  </span>
                )}
              </div>
            </div>
          </div>
        </CardBody>
      </Card>

      <VideoPreviewModal
        scene={scene}
        index={index}
        isGeneratingVideo={isGeneratingVideo}
        onGenerateVideo={handleGenerateVideo}
        onDeleteVideo={handleDeleteVideo}
        showVideoPreview={showVideoPreview}
        setShowVideoPreview={setShowVideoPreview}
        isModal
      />
    </>
  );
};

// 使用 React.memo 优化渲染性能，避免父组件更新时不必要的重渲染
export default memo(SceneCard);
