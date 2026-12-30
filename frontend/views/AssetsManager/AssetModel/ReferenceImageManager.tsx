import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Button, Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, useDisclosure, Tooltip, Progress } from '@heroui/react';
import { Image as ImageIcon, Trash2, Eye, HelpCircle, Upload } from 'lucide-react';
import {
  AssetReferenceImage,
  AssetReferenceType,
  fetchReferenceImages,
  deleteReferenceImage,
  uploadFileToMinIO
} from '../../../services/assets';
import { useToast } from '../../../contexts/ToastContext';
import { toErrorMessage } from '../../../utils/errorMessage';

interface ReferenceImageManagerProps {
  assetType: AssetReferenceType;
  assetId: number;
  disabled?: boolean;
}

/**
 * 参考图管理组件（精简版）
 * - 道具：上传一张道具设定图
 * - 角色：上传一张角色设定图作为初始状态三视图生成参考
 * - 不再区分正/侧/背三视图，也不再提供其他参考图
 * - 已上传的参考图自动参与生成，删除后回退到提示词生成
 */
const ReferenceImageManager: React.FC<ReferenceImageManagerProps> = ({
  assetType,
  assetId,
  disabled = false
}) => {
  // 根据资产类型获取显示名称
  const getAssetLabel = () => {
    if (assetType === 'prop') return '道具设定图';
    if (assetType === 'character') return '角色设定图';
    if (assetType === 'character_state') return '初始状态变种设定图';
    return '设定图';
  };

  const assetLabel = getAssetLabel();
  const [images, setImages] = useState<AssetReferenceImage[]>([]);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [isHovering, setIsHovering] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { showToast } = useToast();
  const { isOpen: isPreviewOpen, onOpen: onPreviewOpen, onOpenChange: onPreviewOpenChange } = useDisclosure();

  const sheetImage = images[0];

  const loadImages = useCallback(async () => {
    if (!assetId) return;
    setLoading(true);
    try {
      const data = await fetchReferenceImages(assetType, assetId);
      setImages(data);
    } catch (error: any) {
      console.error('加载参考图失败:', error);
    } finally {
      setLoading(false);
    }
  }, [assetType, assetId]);

  useEffect(() => {
    loadImages();
  }, [loadImages]);

  // 上传本地文件（固定 view_type='front' 作为设定图）
  const handleFileUpload = async (file: File) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      showToast('只允许上传图片文件 (JPEG, PNG, GIF, WebP)', 'error');
      return;
    }
    const maxSize = 10 * 1024 * 1024;
    if (file.size > maxSize) {
      showToast('文件大小超过限制（最大 10MB）', 'error');
      return;
    }

    setUploading(true);
    setUploadProgress(0);
    try {
      await uploadFileToMinIO(
        file,
        assetType,
        assetId,
        'front',
        undefined,
        (progress) => setUploadProgress(progress)
      );
      await loadImages();
      showToast(`${assetLabel}上传成功`, 'success');
    } catch (error) {
      console.error('上传失败:', error);
      showToast(toErrorMessage(error) || '上传失败，请重试', 'error');
    } finally {
      setUploading(false);
      setUploadProgress(0);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      handleFileUpload(file);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleDelete = async () => {
    if (!sheetImage) return;
    try {
      await deleteReferenceImage(sheetImage.id);
      await loadImages();
      showToast(`${assetLabel}已删除`, 'success');
    } catch (error) {
      showToast(toErrorMessage(error) || '删除失败', 'error');
    }
  };

  if (!assetId) {
    return (
      <div className="text-center py-4 text-slate-500 text-sm">
        请先保存资产后再管理参考图
      </div>
    );
  }

  const cardStyle: React.CSSProperties = {
    background: 'var(--bg-card)',
    borderColor: 'var(--border-color)',
  };

  return (
    <div className="space-y-4">
      {/* 设定图区域 */}
      <div>
        <div className="flex items-center gap-1.5 mb-2 min-w-0">
          <h4 className="text-xs font-medium shrink-0" style={{ color: 'var(--text-secondary)' }}>{assetLabel}</h4>
          <Tooltip
            content={`上传后自动作为${assetType === 'prop' ? '道具' : assetType === 'character_state' ? '当前初始状态变种三视图' : '初始状态三视图'}生成参考；删除后按提示词生成。`}
            placement="right"
          >
            <HelpCircle className="w-3.5 h-3.5 shrink-0 cursor-help" style={{ color: 'var(--text-muted)' }} />
          </Tooltip>
        </div>

        <input
          type="file"
          ref={fileInputRef}
          onChange={handleFileSelect}
          accept="image/jpeg,image/png,image/gif,image/webp"
          className="hidden"
        />

        {loading ? (
          <div
            className="w-60 max-w-full aspect-[3/4] rounded-lg border flex items-center justify-center text-xs"
            style={{ ...cardStyle, color: 'var(--text-muted)' }}
          >
            加载中…
          </div>
        ) : (
          <div
            className="relative w-60 max-w-full aspect-[3/4] rounded-lg overflow-hidden"
            style={sheetImage ? { border: '1px solid var(--border-color)' } : undefined}
            onMouseEnter={() => setIsHovering(true)}
            onMouseLeave={() => setIsHovering(false)}
          >
            {sheetImage ? (
              <>
                <img
                  src={sheetImage.image_url}
                  alt={assetLabel}
                  className="w-full h-full object-cover object-top cursor-pointer"
                  onClick={onPreviewOpen}
                />
                {!disabled && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDelete();
                    }}
                    className="absolute top-2 right-2 z-10 p-2 bg-red-500/80 rounded-lg hover:bg-red-500 transition-colors shadow-lg"
                    title="删除"
                    aria-label="删除设定图"
                  >
                    <Trash2 className="w-4 h-4 text-white" />
                  </button>
                )}
                {!disabled && isHovering && (
                  <div className="absolute inset-0 bg-black/50 flex items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={onPreviewOpen}
                      className="p-2 bg-slate-700 rounded-lg hover:bg-slate-600 transition-colors"
                      title="预览"
                      aria-label="预览设定图"
                    >
                      <Eye className="w-4 h-4 text-white" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        fileInputRef.current?.click();
                      }}
                      className="p-2 bg-slate-700 rounded-lg hover:bg-slate-600 transition-colors"
                      title="更换"
                      aria-label="更换设定图"
                    >
                      <Upload className="w-4 h-4 text-white" />
                    </button>
                  </div>
                )}
              </>
            ) : uploading ? (
              <div
                className="w-full h-full flex flex-col items-center justify-center px-5 rounded-lg border border-dashed"
                style={cardStyle}
              >
                <Upload className="w-6 h-6 mb-2 text-blue-400 animate-pulse" />
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  上传中… {uploadProgress}%
                </p>
                <Progress
                  value={uploadProgress}
                  size="sm"
                  color="primary"
                  className="w-full mt-2"
                />
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsDragOver(false);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragOver(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) void handleFileUpload(file);
                }}
                disabled={disabled}
                aria-label={`上传${assetLabel}`}
                className={`group w-full h-full flex flex-col items-center justify-center px-4 rounded-lg border border-dashed transition-colors bg-[var(--bg-card)] ${
                  disabled ? 'cursor-default' : 'hover:bg-[var(--bg-card-hover)]'
                }`}
                style={{
                  borderColor: isDragOver ? 'var(--accent)' : 'var(--border-color)',
                  background: isDragOver ? 'var(--bg-card-hover)' : undefined,
                }}
              >
                <Upload
                  className={`w-6 h-6 mb-2 transition-colors text-[var(--text-muted)] ${
                    disabled ? '' : 'group-hover:text-[var(--accent)]'
                  }`}
                  style={isDragOver ? { color: 'var(--accent)' } : undefined}
                />
                <span className={`text-xs font-medium ${disabled ? 'text-[var(--text-muted)]' : 'text-[var(--text-primary)]'}`}>
                  {disabled ? `暂无${assetLabel}` : `上传${assetLabel}`}
                </span>
                {!disabled && (
                  <span className="mt-1 text-[11px] text-center text-[var(--text-secondary)]">
                    点击选择或拖拽图片到此处
                  </span>
                )}
                <span className="mt-2 text-[11px] text-center leading-relaxed text-[var(--text-muted)]">
                  JPEG / PNG / GIF / WebP
                  <br />
                  大小不超过 10MB
                </span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* 预览弹窗 */}
      <Modal
        isOpen={isPreviewOpen}
        onOpenChange={onPreviewOpenChange}
        size="3xl"
        classNames={{
          base: "bg-slate-900/95 backdrop-blur-xl border border-slate-700/50",
          header: "border-b border-slate-700/50",
          body: "p-0"
        }}
      >
        <ModalContent>
          {(onClose) => (
            <>
              <ModalHeader className="text-slate-100 flex items-center gap-2">
                <ImageIcon className="w-5 h-5" />
                <span>{assetLabel}</span>
              </ModalHeader>
              <ModalBody>
                {sheetImage && (
                  <div className="relative">
                    <img
                      src={sheetImage.image_url}
                      alt={assetLabel}
                      className="w-full max-h-[70vh] object-contain"
                    />
                  </div>
                )}
              </ModalBody>
              <ModalFooter>
                <Button variant="light" onPress={onClose} className="text-slate-400">
                  关闭
                </Button>
              </ModalFooter>
            </>
          )}
        </ModalContent>
      </Modal>
    </div>
  );
};

export default ReferenceImageManager;
