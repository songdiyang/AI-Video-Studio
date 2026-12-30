import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Input, Textarea, Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, Select, SelectItem, Chip, Tooltip } from '@heroui/react';
import { Plus, Edit2, Trash2, Star, Copy, RefreshCw, Shirt, Image as ImageIcon, Wand2 } from 'lucide-react';
import DropdownSelect from '../../../components/ui/DropdownSelect';
import { type Character, type CharacterState, type StateCategory, type TagGroup, STATE_CATEGORIES, AGE_STAGES,
  isStaleGeneratingState, fetchCharacter, fetchCharacterStates, createCharacterState, updateCharacterState, deleteCharacterState,
  deleteCharacterStateBaseModelImage, activateCharacterState, duplicateCharacterState, generateCharacterStateViews } from '../../../services/assets';
import { useToast } from '../../../contexts/ToastContext';
import { usePreview } from '../../../components/PreviewProvider';
import { useConfirm } from '../../../contexts/ConfirmContext';
import { useAIModels } from '../../../hooks/useAIModels';
import { getActiveWorkflows } from '../../../hooks/useWorkflow';
import { type EmbeddedEditorProps, type EditorSaveStatus } from '../../../components/ContentEditorPanel';
import '../../../components/ContentEditorPanel/styles.css';
import { ResourceDraft, STATE_FIELDS, normalizeState, statePayload, pickResourceFields, normalizeAttributes, type ResourceData } from '../../../components/AssetEditor/resourceDraft';
import { ASSET_FIELD_CLASS_NAMES, ASSET_SELECT_CLASS_NAMES } from '../../../components/AssetEditor/fieldStyles';
import { useResourceDraft } from '../../../components/AssetEditor/useResourceDraft';
import { generateCostumeViews, fetchCharacterCostumes, type Costume } from '../../../services/costumes';
import { BASE_STATE_NAME, ensureBaseModelState } from '../../../services/characterBaseModel';
import ReferenceImageManager from './ReferenceImageManager';
import { toErrorMessage } from '../../../utils/errorMessage';

export interface CharacterStateEditorProps extends EmbeddedEditorProps {
  characterId: number | null;
  disabled?: boolean;
  onStateActivated?: (state: CharacterState) => void;
  projectId?: number | null;
  tagGroups?: TagGroup[];
  onTagGroupsChange?: () => void;
  formData?: any;
  setFormData?: (data: any) => void;
  /** 资源编辑器的固定 actions 槽；undefined 时保留独立操作栏。 */
  actionsPortalTarget?: HTMLElement | null;
  /** 角色本体字段（描述/标签）由宿主注入，作为「角色」分段与初始状态变种同屏编辑。 */
  characterMeta?: React.ReactNode;
  beforeGenerate?: () => Promise<boolean>;
  onEditorStatusChange?: (status: EditorSaveStatus, title: string) => void;
}
function categories(value: unknown): string[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') { try { const data = JSON.parse(value); if (Array.isArray(data)) return data; } catch { /* 兼容旧单值 */ } return [value]; }
  return ['daily'];
}
function tags(value: unknown): string[] {
  if (Array.isArray(value)) return value;
  try { const data = JSON.parse(String(value || '[]')); return Array.isArray(data) ? data : []; } catch { return []; }
}
const STATUS_TEXT: Record<string, string> = { idle: '就绪', dirty: '未保存', saving: '保存中', saved: '已保存', error: '保存失败',
  pending: '待生成', generating: '生成中', completed: '已生成', failed: '生成失败' };
/** 图片生成状态独立命名：idle 表示尚未生成，而非“就绪”。 */
const GENERATION_STATUS_TEXT: Record<string, string> = { idle: '未生成', pending: '待生成', generating: '生成中', completed: '已生成', failed: '生成失败' };
/** 三视图键名与中文名：失败重试要能按视图补齐，而不是只能整套重做。 */
const VIEW_KEYS = [['front', '正面'], ['side', '侧面'], ['back', '背面']] as const;
type ViewKey = typeof VIEW_KEYS[number][0];
/** 初始状态变种快捷参数：一键写入提示词组合，仍可自由补充 */
const QUICK_PARAMS: Array<{ key: 'expression' | 'pose' | 'lighting' | 'time_of_day' | 'weather'; label: string; options: string[] }> = [
  { key: 'expression', label: '表情', options: ['平静', '微笑', '大笑', '愤怒', '悲伤', '惊讶', '冷漠', '恐惧', '坚定'] },
  { key: 'pose', label: '姿态', options: ['站立', '坐姿', '行走', '奔跑', '战斗', '回眸', '侧身', '俯身'] },
  { key: 'lighting', label: '光线', options: ['顺光', '侧光', '逆光', '霓虹', '月光', '烛光', '柔光'] },
  { key: 'time_of_day', label: '时间', options: ['清晨', '白天', '黄昏', '夜晚', '深夜'] },
  { key: 'weather', label: '天气', options: ['晴', '阴', '雨', '雪', '雾'] },
];
const missingViews = (state: CharacterState): ViewKey[] => VIEW_KEYS.filter(([key]) => !String(state[`${key}_view_url`] || '').trim()).map(([key]) => key as ViewKey);
/** 项目/角色身份固定，所有异步加载与生成只回写自己的会话。 */
const CharacterStateEditor: React.FC<CharacterStateEditorProps> = props => <CharacterStateSession key={`${props.projectId ?? ''}:${props.characterId ?? ''}`} {...props} />;
const CharacterStateSession: React.FC<CharacterStateEditorProps> = ({ characterId, disabled = false, projectId = null,
  onStateActivated, editorPortalTarget, actionsPortalTarget, characterMeta, onRegisterEditor, beforeGenerate, onEditorStatusChange }) => {
  const embedded = editorPortalTarget !== undefined;
  const { showToast } = useToast();
  const { confirm } = useConfirm();
  const { openPreview } = usePreview();
  const [states, setStates] = useState<CharacterState[]>([]);
  const statesRef = useRef(states); statesRef.current = states;
  const savedVersion = useRef(0);
  const savedStates = useRef(new Map<number, { version: number; data: CharacterState }>());
  const [character, setCharacter] = useState<Character | null>(null);
  // 资源标签可能只带角色快照、没有 project_id；角色详情里的归属更可靠。
  // 缺了它，新建/保存/出图都会退回“当前活动工程”，切换工程后就会写错文档。
  const resolvedProjectId = projectId || character?.project_id || null;
  // 生成模型统一在「工程设置 → 生成模型」调整，这里只读取当前工程的已选模型
  const { selected } = useAIModels(resolvedProjectId);
  const [costumes, setCostumes] = useState<Costume[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [activeCategory, setActiveCategory] = useState<StateCategory | 'all'>('all');
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [modalOpen, setModalOpen] = useState(false);
  const [isNew, setIsNew] = useState(false);
  const newRef = useRef(false);
  const alive = useRef(true);
  const loadSequence = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const generationLocks = useRef(new Set<string>());
  const [generationBusy, setGenerationBusy] = useState(false);
  const [operationBusy, setOperationBusy] = useState(false);
  const operationLock = useRef(false);
  const [generationErrors, setGenerationErrors] = useState<Record<number, string>>({});
  const callbacks = useRef({ beforeGenerate, onStateActivated, onEditorStatusChange });
  callbacks.current = { beforeGenerate, onStateActivated, onEditorStatusChange };
  const [equipOpen, setEquipOpen] = useState(false);
  const [equipStateId, setEquipStateId] = useState<number | null>(null);
  const [projectProps, setProjectProps] = useState<Array<{ id: number; name: string; image_url?: string }>>([]);
  const [selectedPropId, setSelectedPropId] = useState('');
  const [handPosition, setHandPosition] = useState('right');
  const [usageMode, setUsageMode] = useState('hold');
  const [analyzingVoice, setAnalyzingVoice] = useState(false);
  const voiceLock = useRef(false);
  const [batchSelected, setBatchSelected] = useState<Set<number>>(new Set());
  const [batchNotice, setBatchNotice] = useState('');
  const [batchOpen, setBatchOpen] = useState(false);
  const [segment, setSegment] = useState<'body' | 'look' | 'act' | 'refs' | 'voice' | 'role'>('body');
  const [attributeInput, setAttributeInput] = useState('');

  const makeDraft = (initial: ResourceData, creating = false) => {
    const session = new ResourceDraft(creating ? {} : normalizeState(initial), STATE_FIELDS, async (_patch, snapshot) => {
      if (!characterId) throw new Error('请先保存角色');
      // 初始状态变种与角色本体分别保存，媒体和 equipped_props 等关联数据不进入此白名单。
      const payload = { ...statePayload(snapshot), ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
        // 初始状态草稿首次落库必须带基础层标记，否则会被保存成普通初始状态变种。
        ...(!snapshot.id && snapshot.is_base_model ? { is_base_model: true } : {}) } as ResourceData;
      const saved = snapshot.id ? await updateCharacterState(characterId, snapshot.id, payload)
        : await createCharacterState(characterId, payload);
      // 旧接口可能忽略 costume_id，不能把未落库的选择回灌成 null 并误报成功。
      // 创建已成功时先保留 ID，重试只更新该初始状态变种，避免重复创建。
      if (!snapshot.id && saved.id) session.data = { ...session.data, id: saved.id };
      if ((saved.costume_id || null) !== (payload.costume_id || null)) {
        throw new Error('服务端未保存服装关联；请选择原服装（新初始状态变种可清除选择并使用自定义描述）后重试');
      }
      return normalizeState(saved);
    });
    if (creating) session.data = normalizeState(initial);
    return session;
  };
  const [draft, setDraft] = useState(() => makeDraft({}));
  const draftRef = useRef(draft); draftRef.current = draft;
  const data = useResourceDraft(draft, saved => {
    if (!alive.current) return;
    const value = { ...saved, character_id: characterId } as CharacterState;
    savedStates.current.set(value.id, { version: ++savedVersion.current, data: value });
    const next = statesRef.current.some(state => state.id === value.id)
      ? statesRef.current.map(state => state.id === value.id ? { ...state, ...value } : state) : [...statesRef.current, value];
    statesRef.current = next; setStates(next);
    if (value.id) { newRef.current = false; setIsNew(false); }
  });
  const flush = useCallback(() => draftRef.current.flush(), []);
  useEffect(() => { onRegisterEditor?.({ flush }); return () => onRegisterEditor?.(null); }, [onRegisterEditor, flush]);
  useEffect(() => { callbacks.current.onEditorStatusChange?.(draft.status, data.name || (isNew ? '新建初始状态变种' : '初始状态变种')); }, [draft.status, data.name, isNew]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; timers.current.forEach(clearTimeout); timers.current.clear(); };
  }, []);

  // 轮询/刷新晚于保存返回时，列表也必须保留已保存的字段，否则再选回来仍会丢稿。
  const acceptRows = (rows: CharacterState[], checkpoint: number) => {
    const next = rows.map(row => {
      const saved = savedStates.current.get(row.id);
      return saved && saved.version > checkpoint ? { ...row, ...pickResourceFields(saved.data, STATE_FIELDS) } as CharacterState : row;
    });
    savedStates.current.forEach(saved => {
      if (saved.version > checkpoint && !next.some(row => row.id === saved.data.id)) next.push(saved.data);
    });
    statesRef.current = next; setStates(next);
    return next;
  };
  const loadStates = useCallback(async () => {
    if (!characterId) return;
    const sequence = ++loadSequence.current;
    const target = draftRef.current;
    const checkpoint = target.revision;
    const savedCheckpoint = savedVersion.current;
    setLoading(true);
    try {
      const workflowsRequest = resolvedProjectId ? getActiveWorkflows(resolvedProjectId) : Promise.resolve({ jobs: [] });
      const [characterResult, statesResult, wardrobeResult, workflowsResult] = await Promise.allSettled([
        fetchCharacter(characterId), fetchCharacterStates(characterId), fetchCharacterCostumes(characterId), workflowsRequest,
      ]);
      if (!alive.current || sequence !== loadSequence.current) return;
      if (statesResult.status === 'rejected') throw statesResult.reason;
      const activeStateIds = new Set<number>();
      if (workflowsResult.status === 'fulfilled') {
        for (const job of workflowsResult.value.jobs) {
          if (job.status !== 'pending' && job.status !== 'running') continue;
          let params = job.input_params || {};
          if (typeof params === 'string') { try { params = JSON.parse(params); } catch { params = {}; } }
          const stateId = Number(params.stateId);
          if (Number.isFinite(stateId) && stateId > 0) activeStateIds.add(stateId);
        }
      }
      const reconciled = statesResult.value.map(state => {
        // 无活跃任务或超过 10 分钟未更新都视为失效；但三图可能已落盘，只是完成状态未回写。
        if (state.generation_status !== 'generating' || !(
          isStaleGeneratingState(state)
          || (resolvedProjectId && workflowsResult.status === 'fulfilled' && !activeStateIds.has(state.id))
        )) return state;
        return missingViews(state).length === 0
          ? { ...state, generation_status: 'completed' as const, generation_error: null }
          : { ...state, generation_status: 'failed' as const };
      });
      const rows = acceptRows(reconciled, savedCheckpoint);
      if (characterResult.status === 'fulfilled') setCharacter(characterResult.value);
      else console.warn('[CharacterState] 角色信息加载失败，保留初始状态变种列表可用:', characterResult.reason);
      if (wardrobeResult.status === 'fulfilled') setCostumes(wardrobeResult.value.costumes || []);
      else {
        // 服装是编辑时的可选关联数据，不应拖垮整个初始状态变种工作区。
        setCostumes([]);
        console.warn('[CharacterState] 服装加载失败，已按无关联服装降级:', wardrobeResult.reason);
      }
      setLoadError('');
      if (!draftRef.current.data.id && !newRef.current) {
        const first = rows.find(state => state.is_base_model) || rows[0];
        if (first) { const next = makeDraft(first); draftRef.current = next; setDraft(next); }
        else {
          // 尚无任何状态记录：先把初始状态设定直接呈现出来，可查看可修改，首次保存/生成时落库为基础层。
          const char = characterResult.status === 'fulfilled' ? characterResult.value : null;
          const next = makeDraft({
            name: BASE_STATE_NAME, is_base_model: true,
            description: char?.base_appearance || char?.appearance || char?.description || '',
            appearance: char?.base_appearance || char?.appearance || '',
            personality: char?.personality || '', outfit: char?.outfit_appearance || '',
            image_url: char?.image_url || '',
            front_view_url: char?.front_view_url || '', side_view_url: char?.side_view_url || '', back_view_url: char?.back_view_url || '',
            state_category: ['daily'], tags: '[]',
          }, true);
          newRef.current = true; setIsNew(true); draftRef.current = next; setDraft(next);
        }
      } else if (target === draftRef.current) {
        const current = rows.find(state => state.id === target.data.id);
        if (current) target.receive(normalizeState(current), checkpoint);
      }
    } catch (error) { if (alive.current && sequence === loadSequence.current) setLoadError(toErrorMessage(error) || '加载初始状态变种失败'); }
    finally { if (alive.current && sequence === loadSequence.current) setLoading(false); }
  }, [characterId, resolvedProjectId]);
  useEffect(() => { void loadStates(); }, [loadStates]);
  const base = states.find(state => state.is_base_model);
  // 初始状态三视图齐全才算基础层就绪：设定图/单张初始状态图只能作为参考，不能直接创建初始状态变种。
  const baseReady = !!(base?.front_view_url && base?.side_view_url && base?.back_view_url);
  // 资源侧卡片优先展示角色设定图（characters.image_url）；状态页只认初始状态变种媒体，
  // 因此在尚未建立初始状态时需要一个“角色设定图”回退展示，避免两边视觉不一致。
  const characterImage = character?.image_url || character?.base_model_image_url || character?.concept_image_url || '';

  // 内部选初始状态变种、关闭弹窗、复制/激活前都等待同一个 flush；失败不切走。
  const selectState = async (state: CharacterState, open = false) => {
    if (!(await flush()) || !alive.current) return;
    if (draftRef.current.data.id !== state.id) {
      const next = makeDraft(statesRef.current.find(item => item.id === state.id) || state);
      draftRef.current = next; setDraft(next);
    }
    newRef.current = false; setIsNew(false);
    setAttributeInput('');
    if (open && !embedded) setModalOpen(true);
  };
  const createFromBase = async () => {
    if (disabled || !baseReady || !(await flush()) || !alive.current) return;
    const latestBase = statesRef.current.find(state => state.is_base_model);
    // 新初始状态变种直接继承初始状态体貌与表演基准；名称先给默认值，避免自动保存/生成被“名称不能为空”卡住。
    const next = makeDraft({ character_id: characterId, project_id: resolvedProjectId, name: '新初始状态变种', description: '',
      appearance: latestBase?.appearance || character?.base_appearance || character?.appearance || '', outfit: latestBase?.outfit || '', age_stage: latestBase?.age_stage || '',
      personality: latestBase?.personality || character?.personality || '',
      hairstyle: latestBase?.hairstyle || '', accessories: latestBase?.accessories || '', held_props: '', body_elements: latestBase?.body_elements || '',
      state_category: ['daily'], tags: '[]', costume_id: null, voice_config: null, custom_attributes: [] }, true);
    newRef.current = true; setIsNew(true); draftRef.current = next; setDraft(next);
    setAttributeInput('');
    if (!embedded) setModalOpen(true);
  };
  const closeEditor = async () => { if (await flush() && alive.current) setModalOpen(false); };

  /**
   * 初始状态生产流程：角色设定图只是参考，初始状态三视图（日常服饰形象）才是基础层。
   * 没有初始状态时先创建初始状态并立即启动三视图生成；
   * 不把设定图直接当作初始状态，也不在初始状态三视图完成前开放初始状态变种的编辑。
   */
  const generateBaseThreeViews = async () => {
    if (disabled || !characterId || operationBusy || generationBusy) return;
    if (!selected.image) { showToast('请先在工程设置中选择图像生成模型', 'warning'); return; }
    await runOperation(async () => {
      let baseState = statesRef.current.find(state => state.is_base_model);
      if (!baseState) {
        // runOperation 已先行 flush 当前草稿；走到这里说明草稿不是初始状态（防御兜底）。
        const { state: created } = await ensureBaseModelState(characterId!, { projectId: resolvedProjectId, character, states: statesRef.current });
        baseState = created;
        statesRef.current = [...statesRef.current.filter(item => item.id !== created.id), created];
        setStates(statesRef.current);
        const next = makeDraft(created);
        draftRef.current = next; setDraft(next);
        newRef.current = false; setIsNew(false);
      }
      await generateViews(baseState.id!);
    });
  };
  const runOperation = async (operation: () => Promise<void>) => {
    if (operationLock.current || disabled) return;
    operationLock.current = true; setOperationBusy(true);
    try { if (!(await flush()) || !alive.current) return; await operation(); }
    catch (error) { if (alive.current) showToast(toErrorMessage(error) || '操作失败', 'error'); }
    finally { operationLock.current = false; if (alive.current) setOperationBusy(false); }
  };
  const activate = (state: CharacterState) => runOperation(async () => {
    if (state.is_active) return;
    const updated = await activateCharacterState(characterId!, state.id, resolvedProjectId);
    if (!alive.current) return;
    callbacks.current.onStateActivated?.(updated); await loadStates();
    showToast(`已切换到「${updated.name}」`, 'success');
  });
  const duplicate = (state: CharacterState) => runOperation(async () => { await duplicateCharacterState(characterId!, state.id, undefined, resolvedProjectId); await loadStates(); });
  const removeState = (state: CharacterState) => runOperation(async () => {
    if (state.is_base_model) throw new Error('初始状态不可删除');
    if (!(await confirm({ title: '删除初始状态变种', message: `确定删除「${state.name}」及其参考图？`, type: 'danger', confirmText: '删除' })) || !alive.current) return;
    await deleteCharacterState(characterId!, state.id, resolvedProjectId);
    if (!alive.current) return;
    savedStates.current.delete(state.id);
    if (draftRef.current.data.id === state.id) { const next = makeDraft({}); draftRef.current = next; setDraft(next); }
    await loadStates();
  });
  const deleteViews = (state: CharacterState) => runOperation(async () => {
    if (state.generation_status === 'generating') return;
    if (state.is_base_model) await deleteCharacterStateBaseModelImage(characterId!, state.id, resolvedProjectId);
    else await updateCharacterState(characterId!, state.id, { front_view_url: '', side_view_url: '', back_view_url: '', image_url: '', generation_status: 'idle' });
    if (!alive.current) return;
    // 删除图片是独立、明确的媒体操作，不属于表单保存。
    if (draftRef.current.data.id === state.id) draftRef.current.media({ image_url: '', front_view_url: '', side_view_url: '', back_view_url: '', generation_status: 'idle' });
    await loadStates();
  });
  const finishGeneration = (key: string) => {
    generationLocks.current.delete(key);
    if (alive.current) setGenerationBusy(generationLocks.current.size > 0);
  };
  const schedule = (fn: () => void, delay: number) => {
    const timer = setTimeout(() => { timers.current.delete(timer); if (alive.current) fn(); }, delay);
    timers.current.add(timer);
  };
  const pollGeneration = async (stateId: number, key: string, attempt = 0) => {
    if (!alive.current) return;
    const savedCheckpoint = savedVersion.current;
    try {
      const fetched = await fetchCharacterStates(characterId!);
      if (!alive.current) return;
      const rows = acceptRows(fetched, savedCheckpoint);
      const state = rows.find(item => item.id === stateId);
      if (state) {
        statesRef.current = statesRef.current.map(item => item.id === stateId ? { ...item, ...state } : item);
        setStates(statesRef.current);
      }
      if (state && draftRef.current.data.id === stateId) draftRef.current.media(state);
      if (state?.generation_status === 'completed') { finishGeneration(key); showToast('初始状态变种图片生成完成', 'success'); return; }
      // 失败原因由服务层回写在记录上，直接转述它，不再笼统报“生成失败请重试”。
      if (state?.generation_status === 'failed') throw new Error(state.generation_error || '初始状态变种图片生成失败，可点击重新生成');
      if (attempt >= 60) {
        const error: any = new Error('初始状态变种图生成超时，请刷新确认结果后再重试');
        error.code = 'GENERATION_TIMEOUT';
        throw error;
      }
      schedule(() => { void pollGeneration(stateId, key, attempt + 1); }, 5000);
    } catch (error: any) {
      if (alive.current) {
        const message = error?.message || '初始状态变种图片生成失败，请重试';
        setGenerationErrors(prev => ({ ...prev, [stateId]: message }));
        if (error?.code === 'GENERATION_TIMEOUT') {
          const next = statesRef.current.map(item => item.id === stateId ? { ...item, generation_status: 'failed' as const } : item);
          statesRef.current = next; setStates(next);
          if (draftRef.current.data.id === stateId) draftRef.current.media({ generation_status: 'failed' });
          showToast(message, 'error');
        }
      }
      finishGeneration(key);
    }
  };
  const generateViews = async (stateId: number, view?: 'front' | 'side' | 'back') => {
    const key = `state:${stateId}`;
    if (disabled || generationLocks.current.has(key)) return;
    generationLocks.current.add(key); setGenerationBusy(true);
    let started = false;
    try {
      // 先存角色本体，再排空当前初始状态变种；不能把父级复合 flush 传进来形成递归。
      if (callbacks.current.beforeGenerate && !(await callbacks.current.beforeGenerate())) return;
      if (!(await flush()) || !alive.current) return;
      if (!selected.image) throw new Error('请先在工程设置中选择图像生成模型');
      const state = draftRef.current.data.id === stateId ? draftRef.current.data : statesRef.current.find(item => item.id === stateId);
      if (!state) throw new Error('请先保存初始状态变种');
      // 生成中且任务未失效才挡住；失效的“生成中”必须允许重新生成，否则点不动。
      if (state.generation_status === 'generating' && !isStaleGeneratingState(state as CharacterState)) return;
      if (!state.is_base_model && !baseReady) throw new Error('请先生成初始状态三视图，再生成初始状态变种图');
      // 保留原有服装/道具就绪校验，由现有生成接口返回 COSTUME_NOT_READY / PROPS_NOT_READY。
      setGenerationErrors(prev => ({ ...prev, [stateId]: '' }));
      // 单视图重做交给服务层按视图补做，其余视图保留已生成的好图。
      await generateCharacterStateViews(characterId!, stateId, { ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
        imageModel: selected.image, textModel: selected.text || undefined,
        regenerateOnly: view ? [view] : undefined });
      started = true;
      if (!alive.current) return;
      setStates(prev => prev.map(item => item.id === stateId ? { ...item, generation_status: 'generating' } : item));
      if (draftRef.current.data.id === stateId) draftRef.current.media({ generation_status: 'generating' });
      showToast(state.is_base_model ? '初始状态设定图生成任务已启动' : '三视图生成任务已启动', 'success');
      void pollGeneration(stateId, key);
    } catch (error: any) {
      if (alive.current) {
        setGenerationErrors(prev => ({ ...prev, [stateId]: error.message || '生成失败，请重试' }));
        showToast(error.message || '生成失败', ['COSTUME_NOT_READY', 'PROPS_NOT_READY'].includes(error.code) ? 'warning' : 'error');
      }
    } finally { if (!started) finishGeneration(key); }
  };
  /** 批量出图：初始状态与生成中的初始状态变种不参与；按顺序逐个启动，避免一次打满并发 */
  const canBatchState = (state: CharacterState) => !!state.id && !state.is_base_model
    && state.generation_status !== 'generating' && !generationLocks.current.has(`state:${state.id}`);
  const toggleBatch = (stateId: number) => setBatchSelected(prev => {
    const next = new Set(prev);
    if (next.has(stateId)) next.delete(stateId); else next.add(stateId);
    return next;
  });
  const selectPendingBatch = () => {
    const next = new Set<number>();
    for (const state of statesRef.current) {
      if (!canBatchState(state)) continue;
      const complete = !!(state.front_view_url && state.side_view_url && state.back_view_url);
      if (!complete || state.generation_status === 'failed') next.add(state.id!);
    }
    setBatchSelected(next);
  };
  const generateBatch = async () => runOperation(async () => {
    if (!selected.image) throw new Error('请先在工程设置中选择图像生成模型');
    if (!baseReady) throw new Error('请先生成初始状态三视图，再批量生成初始状态变种图');
    const ids = [...batchSelected].filter(stateId => {
      const state = statesRef.current.find(item => item.id === stateId);
      return state ? canBatchState(state) : false;
    });
    if (!ids.length) throw new Error('没有可生成的初始状态变种（初始状态与生成中的初始状态变种不参与批量）');
    for (let index = 0; index < ids.length; index += 1) {
      setBatchNotice(`启动中 ${index + 1}/${ids.length}`);
      await generateViews(ids[index]);
    }
    setBatchNotice('');
    setBatchSelected(new Set());
    showToast(`已启动 ${ids.length} 个初始状态变种的三视图生成，进度见各卡片`, 'success');
  });
  const generateCostume = async (costumeId: number) => {
    const key = `costume:${costumeId}`;
    if (generationLocks.current.has(key) || disabled) return;
    generationLocks.current.add(key); setGenerationBusy(true);
    try {
      if (callbacks.current.beforeGenerate && !(await callbacks.current.beforeGenerate())) return;
      if (!(await flush()) || !alive.current) return;
      if (!selected.image) throw new Error('请先在工程设置中选择图像生成模型');
      await generateCostumeViews(costumeId, { imageModel: selected.image, textModel: selected.text || undefined });
      if (!alive.current) return;
      setCostumes(prev => prev.map(item => item.id === costumeId ? { ...item, generation_status: 'generating' } : item));
      showToast('关联服装设定图生成已启动', 'success');
      await loadStates();
    } catch (error) { if (alive.current) showToast(toErrorMessage(error) || '服装生成失败', 'error'); }
    finally { finishGeneration(key); }
  };
  const openEquip = (state: CharacterState) => runOperation(async () => {
    const targetProject = resolvedProjectId;
    if (!targetProject) throw new Error('角色未绑定项目，无法加载道具');
    const response = await fetch(`/api/props/project/${targetProject}`);
    if (!response.ok) throw new Error('加载项目道具失败');
    const result = await response.json();
    if (!alive.current) return;
    const used = new Set(state.equipped_props?.map(item => item.prop_id) || []);
    setProjectProps((result.props || []).filter((item: any) => !used.has(item.id)));
    setEquipStateId(state.id); setSelectedPropId(''); setHandPosition('right'); setUsageMode('hold'); setEquipOpen(true);
  });
  const equipProp = () => runOperation(async () => {
    if (!equipStateId || !selectedPropId) return;
    const response = await fetch(`/api/characters/${characterId}/states/${equipStateId}/props`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ propId: Number(selectedPropId), handPosition, usageMode }),
    });
    if (!response.ok) { const result = await response.json(); throw new Error(result.message || '叠加道具失败'); }
    if (alive.current) setEquipOpen(false);
    await loadStates();
  });
  const unequipProp = (stateId: number, propId: number) => runOperation(async () => {
    const response = await fetch(`/api/characters/${characterId}/states/${stateId}/props/${propId}`, { method: 'DELETE'});
    if (!response.ok) { const result = await response.json(); throw new Error(result.message || '解绑道具失败'); }
    await loadStates();
  });
  const analyzeVoice = async () => {
    if (voiceLock.current || disabled) return;
    voiceLock.current = true; setAnalyzingVoice(true);
    const target = draftRef.current;
    try {
      if (callbacks.current.beforeGenerate && !(await callbacks.current.beforeGenerate())) return;
      if (!(await target.flush()) || !alive.current) return;
      if (!selected.text || !character) throw new Error('请先在工程设置中选择文本模型并加载角色');
      const revision = target.revision;
      const response = await fetch(`/api/characters/${characterId}/states/analyze`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'voice', description: target.data.description || '', characterName: character.name,
          characterAppearance: target.data.appearance || character.appearance || '', textModel: selected.text }),
      });
      if (!response.ok) throw new Error('音色分析失败');
      const result = await response.json();
      if (!alive.current || target !== draftRef.current || revision !== target.revision) return;
      const voice = result.tags || result.voice || result;
      if (!voice || typeof voice !== 'object') throw new Error('音色数据格式异常');
      target.edit({ voice_config: { ...(typeof target.data.voice_config === 'object' ? target.data.voice_config : {}),
        voice_description: voice.voice_description || '', gender: voice.gender || 'neutral',
        age_group: voice.age_group || 'young', language: voice.language || 'zh-CN', emotion: voice.emotion || 'neutral',
        style: voice.style || 'gentle', speed: typeof voice.speed === 'number' ? voice.speed : 1,
        pitch: typeof voice.pitch === 'number' ? voice.pitch : 0, volume: typeof voice.volume === 'number' ? voice.volume : 1,
        dialect: voice.dialect || '', seedance_prompt: voice.seedance_prompt || '' } });
    } catch (error) { if (alive.current) showToast(toErrorMessage(error) || '音色分析失败', 'error'); }
    finally { voiceLock.current = false; if (alive.current) setAnalyzingVoice(false); }
  };

  const current = (data.id ? { ...states.find(item => item.id === data.id), ...data } : data) as CharacterState;
  const currentCostume = costumes.find(item => item.id === data.costume_id);
  const selectedGenerating = current.generation_status === 'generating' || generationLocks.current.has(`state:${current.id}`);
  // 属性变量：一行输入「名称=内容」即可添加，回车/加号确认；同名属性直接覆盖，避免重复堆叠。
  const attributes = normalizeAttributes(data.custom_attributes);
  const addAttribute = () => {
    const text = attributeInput.trim();
    if (!text) return;
    const matched = text.match(/^([^=:：]+)[=:：](.*)$/s);
    const key = (matched ? matched[1] : text).trim();
    if (!key) return;
    const value = matched ? matched[2].trim() : '';
    const next = [...attributes];
    const index = next.findIndex(item => item.key === key);
    if (index >= 0) next[index] = { key, value }; else next.push({ key, value });
    draft.edit({ custom_attributes: next });
    setAttributeInput('');
  };
  const removeAttribute = (index: number) => draft.edit({ custom_attributes: attributes.filter((_, i) => i !== index) });
  const editField = (key: string, label: string, multiline = false, full = true) => <div key={key} className={multiline && full ? 'content-editor-field content-editor-full-width' : 'content-editor-field'}>
    {multiline ? <Textarea size="sm" variant="flat" labelPlacement="outside" classNames={ASSET_FIELD_CLASS_NAMES} label={label} value={data[key] || ''} onValueChange={value => draft.edit({ [key]: value })} minRows={2} isDisabled={disabled} />
      : <Input size="sm" variant="flat" labelPlacement="outside" classNames={ASSET_FIELD_CLASS_NAMES} label={label} value={data[key] || ''} onValueChange={value => draft.edit({ [key]: value })} isDisabled={disabled || (key === 'name' && current.is_base_model)} />}
  </div>;
  const voice = data.voice_config && typeof data.voice_config === 'object' ? data.voice_config : {};
  const editVoice = (key: string, value: unknown) => draft.edit({ voice_config: { ...(draft.data.voice_config || {}), [key]: value } });
  const voiceSelect = (key: string, label: string, options: [string, string][]) => <Select key={key} size="sm" variant="flat" labelPlacement="outside" classNames={ASSET_SELECT_CLASS_NAMES} label={label} selectedKeys={voice[key] ? [voice[key]] : []} isDisabled={disabled}
    onSelectionChange={keys => { const value = Array.from(keys)[0]; if (value != null) editVoice(key, value); }}>
    {options.map(([value, text]) => <SelectItem key={value} textValue={text}>{text}</SelectItem>)}</Select>;
  const sectionLabel = (text: string) => <div className="content-editor-full-width pt-1 text-[10px] font-medium tracking-wider text-(--text-muted)">{text}</div>;
  const tagsField = <Input size="sm" variant="flat" labelPlacement="outside" classNames={ASSET_FIELD_CLASS_NAMES} label="初始状态变种标签（逗号分隔）" value={tags(data.tags).join(',')} isDisabled={disabled} onValueChange={value => draft.edit({ tags: JSON.stringify(value.split(/[,，]/)) })} />;
  const bodyFields = <>
    {editField('description', '初始状态变种描述', true)}
    {editField('appearance', current.is_base_model ? '初始状态形象（含日常服饰）' : '初始状态变种外貌（基于初始状态调整）', true, false)}
    {editField('personality', current.is_base_model ? '基础性格（供初始状态变种继承）' : '初始状态变种性格 / 表演方向', true, false)}
    {editField('body_elements', current.is_base_model ? '身体元素（纹身、疤痕等）' : '效果 / 附加描述', true)}
    {tagsField}
  </>;
  const lookFields = !current.is_base_model ? <>
    <div className="content-editor-full-width space-y-1.5">
      <div className="flex gap-1.5 overflow-x-auto">{costumes.map(costume => <button type="button" key={costume.id} disabled={disabled}
        className={`shrink-0 w-20 rounded-md p-1 border ${data.costume_id === costume.id ? 'border-(--accent)' : 'border-transparent bg-(--bg-input)'}`}
        onClick={() => draft.edit({ costume_id: costume.id, outfit: costume.outfit_prompt || costume.name })}>
        {costume.image_url ? <img src={costume.image_url} alt={costume.name} className="w-full h-14 object-contain" /> : <Shirt size={24} />}
        <span className="text-xs">{costume.name}</span></button>)}</div>
      {data.costume_id ? <div className="flex items-center gap-2"><span className="text-xs">已选：{currentCostume?.name || data.outfit} · {STATUS_TEXT[currentCostume?.generation_status || 'pending']}</span>
        <Button size="sm" variant="light" isDisabled={disabled} onPress={() => draft.edit({ costume_id: null, outfit: '' })}>清除服装</Button>
        {currentCostume && !['completed', 'generating'].includes(currentCostume.generation_status || '') && <Button size="sm" variant="flat" isDisabled={!selected.image || generationBusy} onPress={() => { void generateCostume(currentCostume.id); }}>生成服装设定图</Button>}</div> : editField('outfit', '自定义服装描述')}
      {!costumes.length && <p className="text-xs text-(--text-muted)">暂无关联服装，可填写自定义描述。</p>}
    </div>
    <Select size="sm" variant="flat" labelPlacement="outside" classNames={ASSET_SELECT_CLASS_NAMES} label="年龄阶段" selectedKeys={data.age_stage ? [data.age_stage] : []} isDisabled={disabled} onSelectionChange={keys => draft.edit({ age_stage: Array.from(keys)[0] || '' })}>
      {AGE_STAGES.map(age => <SelectItem key={age} textValue={age}>{age}</SelectItem>)}</Select>
    {editField('hairstyle', '发型')}{editField('accessories', '配饰')}{editField('held_props', '手持道具描述')}
    <div className="content-editor-full-width flex flex-wrap items-center gap-1.5">
      {current.equipped_props?.map(prop => <Chip key={prop.prop_id} size="sm" onClose={disabled ? undefined : () => { void unequipProp(current.id, prop.prop_id); }}
        onClick={() => { if (prop.image_url) openPreview([{ src: prop.image_url, alt: prop.name }], 0); }}>{prop.name}</Chip>)}
      <Button size="sm" variant="flat" isDisabled={disabled || !current.id || operationBusy} startContent={<Plus size={12} />} onPress={() => { void openEquip(current); }}>叠加道具</Button>
    </div>
  </> : null;
  const actFields = !current.is_base_model ? <div className="content-editor-full-width space-y-1.5">
    {QUICK_PARAMS.map(group => (
      <div key={group.key} className="flex flex-wrap items-center gap-1.5">
        <span className="w-8 shrink-0 text-[11px] text-(--text-muted)">{group.label}</span>
        {group.options.map(option => {
          const active = String(data[group.key] || '') === option;
          return (
            <button
              key={option}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => draft.edit({ [group.key]: active ? '' : option })}
              className={`rounded-full px-2 py-0.5 text-[11px] transition-colors ${
                active
                  ? 'bg-(--accent)/15 text-(--accent)'
                  : 'bg-(--bg-input) text-(--text-secondary) hover:bg-(--bg-card-hover)'
              } ${disabled ? 'opacity-50' : ''}`}
            >
              {option}
            </button>
          );
        })}
      </div>
    ))}
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="w-8 shrink-0 text-[11px] text-(--text-muted)">属性</span>
      {attributes.map((attribute, index) => (
        <Chip key={`${attribute.key}:${index}`} size="sm" variant="flat" className="text-[11px]"
          onClose={disabled ? undefined : () => removeAttribute(index)}>
          {attribute.value ? `${attribute.key}：${attribute.value}` : attribute.key}
        </Chip>
      ))}
      <span className="inline-flex items-center gap-1 rounded-full bg-(--bg-input) py-0.5 pl-2 pr-1">
        <input
          value={attributeInput}
          onChange={event => setAttributeInput(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addAttribute(); } }}
          disabled={disabled}
          aria-label="添加属性变量"
          placeholder={attributes.length ? '继续添加' : '如 情绪=紧张'}
          className="w-32 bg-transparent text-[11px] text-(--text-primary) outline-none placeholder:text-(--text-muted)"
        />
        <button type="button" aria-label="确认添加属性" disabled={disabled || !attributeInput.trim()}
          onClick={addAttribute}
          className="rounded-full p-0.5 text-(--text-muted) transition-colors hover:text-(--accent) disabled:opacity-40">
          <Plus size={11} />
        </button>
      </span>
    </div>
    <Textarea
      size="sm"
      variant="flat"
      labelPlacement="outside"
      classNames={ASSET_FIELD_CLASS_NAMES}
      label="自定义补充（提示词）"
      minRows={2}
      isDisabled={disabled}
      placeholder="例如：右肩披着破旧斗篷，手持油灯，眼神警惕"
      value={data.prompt_extra || ''}
      onValueChange={value => draft.edit({ prompt_extra: value })}
    />
  </div> : null;
  const refsFields = <div className="content-editor-full-width">
    {current.id ? <ReferenceImageManager
      assetType={current.is_base_model ? 'character' : 'character_state'}
      assetId={current.is_base_model ? characterId! : current.id}
      disabled={disabled}
    /> : <p className="text-xs text-(--text-muted)">初始状态变种保存后可上传参考图。</p>}
  </div>;
  const voiceGrid = <>
    <Input size="sm" labelPlacement="outside" classNames={ASSET_FIELD_CLASS_NAMES} label="音色描述" value={voice.voice_description || ''} onValueChange={value => editVoice('voice_description', value)} isDisabled={disabled} />
    {voiceSelect('gender', '性别', [['male', '男性'], ['female', '女性'], ['neutral', '中性']])}
    {voiceSelect('age_group', '年龄段', [['child', '儿童'], ['teen', '少年'], ['young', '青年'], ['middle', '中年'], ['elder', '老年']])}
    <Input size="sm" labelPlacement="outside" classNames={ASSET_FIELD_CLASS_NAMES} label="语言" value={voice.language || ''} onValueChange={value => editVoice('language', value)} isDisabled={disabled} />
    {voiceSelect('emotion', '情感基调', [['neutral', '平静'], ['cheerful', '欢快'], ['sad', '悲伤'], ['angry', '愤怒'], ['excited', '兴奋'], ['calm', '沉稳'], ['shy', '害羞'], ['brave', '勇敢']])}
    {voiceSelect('style', '声音风格', [['gentle', '温柔'], ['lively', '活泼'], ['serious', '严肃'], ['playful', '俏皮'], ['elegant', '优雅'], ['rough', '粗犷'], ['soft', '柔和']])}
    {([{ key: 'speed', label: '语速', min: 0.5, max: 2, step: 0.1 }, { key: 'pitch', label: '音高', min: -10, max: 10, step: 1 }, { key: 'volume', label: '音量', min: 0.5, max: 2, step: 0.1 }]).map(item =>
      <Input key={item.key} size="sm" labelPlacement="outside" classNames={ASSET_FIELD_CLASS_NAMES} label={item.label} type="number" min={item.min} max={item.max} step={item.step} isDisabled={disabled} value={String(voice[item.key] ?? (item.key === 'pitch' ? 0 : 1))}
        onValueChange={value => { const number = Number(value); if (Number.isFinite(number)) editVoice(item.key, Math.max(item.min, Math.min(item.max, number))); }} />)}
    <Input size="sm" labelPlacement="outside" classNames={ASSET_FIELD_CLASS_NAMES} label="Seedance 英文音色提示词" value={voice.seedance_prompt || ''} onValueChange={value => editVoice('seedance_prompt', value)} isDisabled={disabled} />
    <div className="content-editor-full-width"><Button size="sm" variant="flat" isDisabled={!selected.text || analyzingVoice || (!data.id && !isNew)} startContent={<Wand2 size={13} />} onPress={() => { void analyzeVoice(); }}>AI分析音色</Button></div>
  </>;
  const emptyState = <div className="flex min-h-60 flex-col items-center justify-center gap-2 px-4 py-6 text-center">
    <h5 className="text-sm font-medium">{baseReady ? '选择一个初始状态变种' : base?.generation_status === 'failed' ? '初始状态三视图生成失败' : '先生成初始状态三视图'}</h5>
    <p className="max-w-md text-xs leading-relaxed text-(--text-muted)">
      {baseReady
        ? '从左侧选择一个初始状态变种进行编辑，或基于初始状态新建初始状态变种。'
        : base?.generation_error || '角色设定图只是参考，初始状态三视图才是基础层；完成后再配置服装、道具与初始状态变种属性。'}
    </p>
    <div className="flex flex-wrap justify-center gap-2">
      {baseReady ? (
        <Button size="sm" color="primary" startContent={<Plus size={13} />} isDisabled={disabled || operationBusy} onPress={() => { void createFromBase(); }}>新建初始状态变种</Button>
      ) : (
        <Button size="sm" color="primary" startContent={<Wand2 size={13} />} isDisabled={disabled || operationBusy || generationBusy || !selected.image} onPress={() => { void generateBaseThreeViews(); }}>{base?.generation_status === 'failed' ? '重新生成初始状态三视图' : '生成初始状态三视图'}</Button>
      )}
      <Button size="sm" variant="flat" startContent={<RefreshCw size={13} />} isLoading={loading} onPress={() => { void loadStates(); }}>刷新初始状态变种</Button>
    </div>
    {!baseReady && !selected.image && <p className="text-[11px] text-amber-400/80">请先在工程设置中选择图像生成模型。</p>}
  </div>;
  const fields = <div className="space-y-2 text-(--text-primary)">
    {draft.error && <p role="alert" className="text-danger text-xs">{draft.error}；草稿已保留，请重试。</p>}
    {data.id || isNew ? <div className="content-editor-fields">
      {editField('name', '初始状态变种名称')}
      {sectionLabel(current.is_base_model ? '初始状态基准' : '体貌与表演')}
      {bodyFields}
      {!current.is_base_model && <>{sectionLabel('妆面与道具')}{lookFields}{sectionLabel('表演参数')}{actFields}</>}
      {sectionLabel('参考图')}
      {refsFields}
      {!current.is_base_model && <details className="content-editor-full-width"><summary className="cursor-pointer text-xs text-(--text-secondary)">角色音色配置</summary><div className="content-editor-fields mt-2">{voiceGrid}</div></details>}
    </div> : emptyState}
  </div>;
  const generateCurrent = async () => {
    const target = draftRef.current;
    if (await target.flush() && alive.current && target.data.id) await generateViews(target.data.id);
  };
  const actions = !disabled ? <div className="flex flex-wrap items-center gap-2">
    <Button size="sm" color="primary" isDisabled={!selected.image || generationBusy || selectedGenerating || (!data.id && !isNew)} startContent={<Wand2 size={13} />} onPress={() => { void generateCurrent(); }}>{`${current.generation_status === 'failed' ? '重新生成' : '生成'}${current.is_base_model ? '初始状态三视图' : '初始状态变种三视图'}`}</Button>
    {current.id && VIEW_KEYS.map(([view, label]) => <Button key={view} size="sm" isDisabled={!selected.image || generationBusy || selectedGenerating}
      onPress={() => { void generateViews(current.id, view); }}>重新生成{label}</Button>)}
    {currentCostume && !['completed', 'generating'].includes(currentCostume.generation_status || '') && <Button size="sm" isDisabled={!selected.image || generationBusy} onPress={() => { void generateCostume(currentCostume.id); }}>生成关联服装设定图</Button>}
    {!current.is_base_model && <Button size="sm" variant="flat" isDisabled={!selected.text || analyzingVoice || (!data.id && !isNew)} startContent={<Wand2 size={13} />} onPress={() => { void analyzeVoice(); }}>AI分析音色</Button>}
    {actionsPortalTarget === undefined && <Button size="sm" isDisabled={draft.status === 'saving'} onPress={() => { void flush(); }}>{draft.status === 'error' ? '重试保存初始状态变种' : '保存初始状态变种'}</Button>}
  </div> : null;
  const stateOperations = (state: CharacterState) => <div className="flex flex-wrap gap-1">
    {!embedded && <Button size="sm" isDisabled={disabled || operationBusy} startContent={<Edit2 size={12} />} onPress={() => { void selectState(state, true); }}>编辑{state.is_base_model ? '初始状态' : '初始状态变种'}</Button>}
    {!state.is_active && <Button size="sm" isDisabled={disabled || operationBusy} startContent={<Star size={12} />} onPress={() => { void activate(state); }}>设为当前</Button>}
    {!state.is_base_model && <><Button size="sm" isDisabled={disabled || operationBusy} startContent={<Copy size={12} />} onPress={() => { void duplicate(state); }}>复制</Button>
      <Button size="sm" isDisabled={disabled || operationBusy || state.generation_status === 'generating'} color="danger" variant="light" startContent={<Trash2 size={12} />} onPress={() => { void removeState(state); }}>删除初始状态变种</Button></>}
  </div>;
  /**
   * 生成失败 / 视图缺张时的重做入口：
   * 主按钮整套重做（初始状态三视图需同源，失败通常是提示词或模型层面问题）；
   * 「补生成某面」只重做缺的那一张，保留已生成的好图，不重复付费。
   */
  const retryActions = (state: CharacterState) => {
    if (!state.id || disabled) return null;
    const missing = missingViews(state);
    const failed = state.generation_status === 'failed';
    const busy = disabled || operationBusy || !selected.image || state.generation_status === 'generating'
      || generationBusy || generationLocks.current.has(`state:${state.id}`);
    return <div className="flex flex-wrap items-center gap-1.5">
      <Button size="sm" color="primary" startContent={<RefreshCw size={12} />} isDisabled={busy}
        onPress={() => { void generateViews(state.id!); }}>{failed ? '重新生成' : '生成'}{state.is_base_model ? '初始状态三视图' : '初始状态变种三视图'}</Button>
      {missing.length > 0 && missing.length < 3 && missing.map(key => <Button key={key} size="sm" variant="flat" isDisabled={busy}
        onPress={() => { void generateViews(state.id!, key); }}>补生成{VIEW_KEYS.find(([k]) => k === key)?.[1]}</Button>)}
    </div>;
  };
  /** 失败/缺张提示：把服务层回写的失败原因摊开，不能只留一个看不懂的红色小标签。 */
  const retryNotice = (state: CharacterState) => {
    if (!state.id || disabled) return null;
    const missing = missingViews(state);
    const failed = state.generation_status === 'failed';
    const message = generationErrors[state.id] || state.generation_error || '';
    // 从未出过图的新初始状态变种不该一进来就报“缺视图”：那是待生成提示，不是错误。
    const started = !!(state.image_url || state.front_view_url || state.side_view_url || state.back_view_url);
    if (!failed && !message && !(started && missing.length && state.generation_status !== 'generating')) return null;
    return <div className="space-y-2 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-2">
      <p role="alert" className="text-[11px] leading-relaxed text-red-400">
        {message || `${state.is_base_model ? '初始状态' : '初始状态变种'}三视图还缺${missing.map(key => VIEW_KEYS.find(([k]) => k === key)?.[1]).join('、')}`}
      </p>
      {retryActions(state)}
    </div>;
  };
  const preview = (state: CharacterState, currentDraft = false) => {
    const creatingCurrent = currentDraft && isNew && !state.id;
    const slides = ([['image_url', '设定图'], ['front_view_url', '正面'], ['side_view_url', '侧面'], ['back_view_url', '背面']] as const)
      .filter(([key]) => state[key]).map(([key, label]) => ({ src: state[key], alt: `${state.name} · ${label}`, label, key }));
    // 初始状态变种尚无媒体时回退到角色设定图：资源侧与角色页使用同一张视觉基准，
    // 同时明确标注它还不是初始状态/初始状态变种三视图。
    if (!slides.length && characterImage) {
      return <div className="space-y-2">
        <div className="flex justify-center">
          <button type="button" onClick={() => openPreview([{ src: characterImage, alt: `${character?.name || '角色'} · 设定图` }], 0)} className="max-h-44 overflow-hidden rounded-lg bg-(--bg-card) shadow-sm">
            <img src={characterImage} alt={`${character?.name || '角色'} · 设定图`} className="max-h-44 max-w-full object-contain" />
          </button>
        </div>
        <p className="text-center text-[11px] text-(--text-muted)">{creatingCurrent ? '新初始状态变种尚未生成三视图，显示角色设定图参考' : state.id ? '当前初始状态变种暂无三视图，显示角色设定图参考' : '角色设定图 · 仅作参考，初始状态三视图尚未生成'}</p>
        {!baseReady && <>
          <p className="text-center text-[11px] leading-relaxed text-(--text-muted)">初始状态是角色的日常服饰三视图（常见形象）；初始状态变种 = 初始状态形象 + 变动服饰/道具 + 初始状态变种属性</p>
          {state.id ? retryNotice(state) : <div className="flex justify-center">
            <Button size="sm" variant="flat" startContent={<Wand2 size={12} />} isDisabled={disabled || operationBusy || generationBusy || !selected.image} onPress={() => { void generateBaseThreeViews(); }}>生成初始状态三视图</Button>
          </div>}
        </>}
      </div>;
    }
    const generation = state.generation_status || 'idle';
    const generationTone = generation === 'completed' ? 'text-emerald-400 bg-emerald-500/10'
      : generation === 'failed' ? 'text-red-400 bg-red-500/10'
        : generation === 'generating' ? 'text-(--accent) bg-(--accent)/10'
          : 'text-(--text-muted) bg-(--bg-input)';
    return <div className="flex shrink-0 flex-col gap-2">
      {slides.length ? <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${Math.min(slides.length, 4)}, minmax(0, 1fr))` }}>
        {slides.map((slide, index) => <div key={`${slide.src}:${index}`} className="group relative h-56 w-full overflow-hidden rounded-md bg-(--bg-input)">
          <button type="button" onClick={() => openPreview(slides, index)} className="block h-full w-full">
            <img src={slide.src} alt={slide.alt} loading="lazy" className="h-full w-full object-contain transition-transform duration-150 group-hover:scale-[1.02]" />
          </button>
          <span className="absolute bottom-1 left-1 truncate rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white/85">{slide.label}</span>
          {slide.key !== 'image_url' && state.id && !disabled && <div className="absolute right-1 top-1 opacity-0 transition-opacity group-hover:opacity-100">
            <Button size="sm" isIconOnly aria-label={`重新生成${slide.label}`} className="h-6 w-6 min-w-6 bg-black/60 text-white hover:bg-black/80"
              isDisabled={operationBusy || generationBusy || state.generation_status === 'generating' || !selected.image}
              onPress={() => { void generateViews(state.id!, slide.key as ViewKey); }}><RefreshCw size={12} /></Button>
          </div>}
        </div>)}</div>
        : <div className="flex min-h-44 flex-col items-center justify-center gap-2 px-4 text-center text-(--text-muted)">
          <ImageIcon size={26} className="opacity-40" />
          <p className="text-xs">{creatingCurrent ? '正在新建初始状态变种' : !state.id ? (states.length ? '从左侧选择一个初始状态变种查看详情' : '尚未建立初始状态变种') : `暂无「${state.name}」预览图`}</p>
          <p className="max-w-sm text-[11px] leading-relaxed opacity-70">
            {creatingCurrent ? '在下方编辑区填写初始状态变种属性，保存后即可生成三视图。' : state.id ? '生成初始状态变种三视图后在此预览' : '每个初始状态变种都可独立编辑属性、生成三视图、复制或设为当前初始状态变种。'}
          </p>
          {!state.id && !creatingCurrent && <Button size="sm" color="primary" startContent={baseReady ? <Plus size={12} /> : <Wand2 size={12} />}
            isDisabled={disabled || operationBusy || generationBusy || (!baseReady && !selected.image)}
            onPress={() => { void (baseReady ? createFromBase() : generateBaseThreeViews()); }}>
            {baseReady ? '新建初始状态变种' : '生成初始状态三视图'}
          </Button>}
        </div>}
      {retryNotice(state)}
      {(state.id || (slides.length > 0 && !disabled)) && <div className="flex items-center justify-between gap-2">
        <span role="status" className="min-w-0">{state.id && <span className={`inline-flex rounded px-1.5 py-0.5 text-[11px] ${generationTone}`}>{GENERATION_STATUS_TEXT[generation]}</span>}</span>
        {slides.length > 0 && !disabled && <Button size="sm" color="danger" variant="light" isDisabled={operationBusy || state.generation_status === 'generating'} onPress={() => { void deleteViews(state); }}>{state.is_base_model ? '删除初始状态设定图' : '删除初始状态变种三视图'}</Button>}
      </div>}
    </div>;
  };
  const filtered = [...states].filter(state => activeCategory === 'all' || categories(state.state_category).includes(activeCategory))
    .sort((a, b) => Number(!!b.is_base_model) - Number(!!a.is_base_model) || (a.sort_order || 0) - (b.sort_order || 0));
  const stateRows = [...states].sort((a, b) => Number(!!b.is_base_model) - Number(!!a.is_base_model) || (a.sort_order || 0) - (b.sort_order || 0));
  const stateOptions = stateRows.map(state => ({ value: String(state.id), label: `${state.is_base_model ? '初始状态 · ' : ''}${state.name || '未命名初始状态变种'}` }));
  const segments: { key: 'body' | 'look' | 'act' | 'refs' | 'voice' | 'role'; label: string }[] = [
    { key: 'body', label: '体貌' },
    ...(!current.is_base_model ? [{ key: 'look' as const, label: '妆面道具' }, { key: 'act' as const, label: '表演' }] : []),
    { key: 'refs', label: '参考图' },
    ...(!current.is_base_model ? [{ key: 'voice' as const, label: '音色' }] : []),
    { key: 'role', label: '角色' },
  ];
  const activeSegment = segments.some(item => item.key === segment) ? segment : 'body';
  const segmentContent = { body: bodyFields, look: lookFields, act: actFields, refs: refsFields, voice: voiceGrid,
    role: characterMeta ?? <p className="content-editor-full-width text-xs text-(--text-muted)">宿主未注入角色本体字段。</p> }[activeSegment];
  /** 主从工作区：左栏初始状态变种缩略图一键切换，右栏图像优先 + 分段表单，不再长滚动。 */
  const workspace = <div className="flex h-full min-h-0 gap-3 text-(--text-primary)">
    <div className="flex w-44 shrink-0 flex-col gap-1 overflow-y-auto pr-0.5">
      <div className="flex items-center justify-between px-1">
        <span className="text-[10px] font-medium tracking-wider text-(--text-muted)">初始状态变种</span>
        <div className="flex gap-0.5">
          <Tooltip content="批量生成初始状态变种图" placement="bottom">
            <Button size="sm" variant="light" isIconOnly aria-label="批量生成初始状态变种图" isDisabled={disabled || !baseReady || operationBusy} onPress={() => setBatchOpen(true)}><Wand2 size={13} /></Button>
          </Tooltip>
          <Tooltip content="刷新初始状态变种" placement="bottom">
            <Button size="sm" variant="light" isIconOnly aria-label="刷新初始状态变种" isLoading={loading} onPress={() => { void loadStates(); }}><RefreshCw size={13} /></Button>
          </Tooltip>
        </div>
      </div>
      {stateRows.map(state => {
        const thumb = state.front_view_url || state.image_url || characterImage;
        const st = state.generation_status || 'idle';
        return <button key={state.id} type="button" aria-label={`切换到初始状态变种「${state.name}」`} onClick={() => { void selectState(state); }}
          className={`flex items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors ${current.id === state.id ? 'bg-(--accent)/10' : 'hover:bg-(--bg-card-hover)'}`}>
          <span className="relative flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded bg-(--bg-input)">
            {thumb ? <img src={thumb} alt="" className="h-full w-full object-cover" /> : <ImageIcon size={14} className="opacity-40" />}
            <span className={`absolute bottom-0.5 right-0.5 h-1.5 w-1.5 rounded-full ${st === 'completed' ? 'bg-emerald-400' : st === 'failed' ? 'bg-red-400' : st === 'generating' ? 'bg-(--accent)' : 'bg-(--text-muted)/40'}`} />
          </span>
          <span className="min-w-0 flex-1 truncate text-[11px]">{state.is_base_model ? '初始状态 · ' : ''}{state.name || '未命名'}</span>
          {state.is_active && <Star size={11} className="shrink-0 text-(--accent)" />}
        </button>;
      })}
      <Button size="sm" variant="flat" startContent={<Plus size={12} />} isDisabled={disabled || !baseReady || operationBusy} onPress={() => { void createFromBase(); }} aria-label="新建初始状态变种">新建初始状态变种</Button>
    </div>
    <div className="flex min-w-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
      {loadError && <p role="alert" className="text-xs text-danger">{loadError}（可刷新重试）</p>}
      {draft.error && <p role="alert" className="text-danger text-xs">{draft.error}；草稿已保留，请重试。</p>}
      {data.id || isNew ? <>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Input size="sm" variant="flat" labelPlacement="outside" aria-label="初始状态变种名称" classNames={ASSET_FIELD_CLASS_NAMES} className="max-w-52"
            value={data.name || ''} onValueChange={value => draft.edit({ name: value })} isDisabled={disabled || current.is_base_model} />
          {current.is_base_model && <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-400/80">初始状态</span>}
          {current.is_active && <span className="rounded bg-(--accent)/10 px-1.5 py-0.5 text-[10px] text-(--accent)">当前</span>}
          {isNew && !data.id && <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-400">未保存</span>}
          <span className="text-[10px] text-(--text-muted)">{GENERATION_STATUS_TEXT[current.generation_status || 'idle']}</span>
          <div className="ml-auto flex items-center gap-1">
            <Button size="sm" color="primary" startContent={<Wand2 size={13} />} isDisabled={!selected.image || generationBusy || selectedGenerating || (!data.id && !isNew)} onPress={() => { void generateCurrent(); }}>
              {`${current.generation_status === 'failed' ? '重新生成' : '生成'}${current.is_base_model ? '初始状态三视图' : '初始状态变种三视图'}`}
            </Button>
            {!current.is_active && <Tooltip content="设为当前" placement="bottom">
              <Button size="sm" variant="light" isIconOnly aria-label="设为当前" isDisabled={disabled || operationBusy} onPress={() => { void activate(current); }}><Star size={14} /></Button>
            </Tooltip>}
            {!current.is_base_model && <>
              <Tooltip content="复制初始状态变种" placement="bottom">
                <Button size="sm" variant="light" isIconOnly aria-label="复制初始状态变种" isDisabled={disabled || operationBusy} onPress={() => { void duplicate(current); }}><Copy size={14} /></Button>
              </Tooltip>
              <Tooltip content="删除初始状态变种" placement="bottom">
                <Button size="sm" variant="light" color="danger" isIconOnly aria-label="删除初始状态变种" isDisabled={disabled || operationBusy || current.generation_status === 'generating'} onPress={() => { void removeState(current); }}><Trash2 size={14} /></Button>
              </Tooltip>
            </>}
          </div>
        </div>
        {preview(current, true)}
        <div className="flex shrink-0 gap-1 overflow-x-auto pb-0.5">
          {segments.map(item => <button key={item.key} type="button" aria-pressed={activeSegment === item.key} onClick={() => setSegment(item.key)}
            className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] transition-colors ${activeSegment === item.key ? 'bg-(--accent)/15 text-(--accent)' : 'bg-(--bg-input) text-(--text-secondary) hover:bg-(--bg-card-hover)'}`}>{item.label}</button>)}
        </div>
        <div className="content-editor-fields shrink-0">{segmentContent}</div>
      </> : emptyState}
    </div>
  </div>;
  if (!characterId) return <p className="text-xs text-(--text-muted)">请先保存角色后管理初始状态变种。</p>;
  return <div className={embedded ? 'contents' : 'space-y-2.5 text-(--text-primary)'}>
    {!embedded && <div className="flex flex-wrap items-center gap-2">
      <h4 className="shrink-0 text-sm font-medium">{character?.name || '角色'}</h4>
      <div className="w-44 min-w-28 max-w-[60%]">
        <DropdownSelect
          label="初始状态变种"
          value={String(current.id || '')}
          options={stateOptions}
          placeholder={isNew ? '新建初始状态变种' : loading ? '加载中…' : '初始状态变种'}
          disabled={disabled || operationBusy || loading || !stateOptions.length}
          onChange={value => {
            const next = states.find(state => String(state.id) === value);
            // 切换前先落盘未保存的修改，失败就不切走。
            if (next) void selectState(next);
          }}
          className="h-7 rounded-lg text-[11px]"
        />
      </div>
      {current.is_base_model && <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-400/80">初始状态</span>}
      {current.is_active && <span className="rounded bg-(--accent)/10 px-1.5 py-0.5 text-[10px] text-(--accent)">当前</span>}
      {isNew && !data.id && <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-400">未保存</span>}
      <div className="ml-auto flex items-center gap-1">
        <Tooltip content="新建初始状态变种" placement="bottom">
          <Button size="sm" isIconOnly aria-label="新建初始状态变种" isDisabled={disabled || !baseReady || operationBusy} onPress={() => { void createFromBase(); }}>
            <Plus size={14} />
          </Button>
        </Tooltip>
        <Tooltip content="批量生成初始状态变种图" placement="bottom">
          <Button size="sm" variant="light" isIconOnly aria-label="批量生成初始状态变种图" isDisabled={disabled || !baseReady || operationBusy} onPress={() => setBatchOpen(true)}>
            <Wand2 size={14} />
          </Button>
        </Tooltip>
        <Tooltip content="刷新初始状态变种" placement="bottom">
          <Button size="sm" variant="light" isIconOnly aria-label="刷新初始状态变种" isLoading={loading} onPress={() => { void loadStates(); }}>
            <RefreshCw size={14} />
          </Button>
        </Tooltip>
      </div>
    </div>}
    {!embedded && loadError && <p role="alert" className="text-xs text-danger">{loadError}（可刷新重试）</p>}
    {embedded ? (editorPortalTarget ? createPortal(workspace, editorPortalTarget) : null) : <>
      <div className="flex flex-wrap gap-2">{(['all', ...STATE_CATEGORIES.map(item => item.key)] as const).map(category => <Button key={category} size="sm" variant={activeCategory === category ? 'solid' : 'flat'}
        onPress={() => setActiveCategory(category)}>{category === 'all' ? '全部' : STATE_CATEGORIES.find(item => item.key === category)?.label} ({states.filter(item => category === 'all' || categories(item.state_category).includes(category)).length})</Button>)}</div>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-(--border-color) bg-(--bg-card)/40 px-2.5 py-2">
        <span className="text-[11px] font-medium">批量生成初始状态变种图</span>
        <Button size="sm" variant="flat" isDisabled={disabled || operationBusy} onPress={selectPendingBatch}>全选待生成</Button>
        <Button size="sm" variant="light" isDisabled={disabled || operationBusy || !batchSelected.size} onPress={() => setBatchSelected(new Set())}>清空</Button>
        <Button size="sm" color="primary" isDisabled={disabled || operationBusy || generationBusy || !batchSelected.size || !selected.image || !baseReady} onPress={() => { void generateBatch(); }}>
          {batchSelected.size ? `批量生成所选（${batchSelected.size}）` : '批量生成'}
        </Button>
        {batchNotice && <span className="text-[11px] text-(--accent)">{batchNotice}</span>}
        {!baseReady && <span className="text-[11px] text-amber-400/80">需先完成初始状态三视图</span>}
        {baseReady && batchSelected.size > 0 && <span className="text-[10px] text-(--text-muted)">初始状态与生成中的初始状态变种不参与批量</span>}
      </div>
      {filtered.map(state => <section key={state.id} className="rounded-xl p-3 border border-(--border-color) bg-(--bg-elevated) space-y-2">
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
            checked={batchSelected.has(state.id)}
            disabled={disabled || !canBatchState(state)}
            onChange={() => toggleBatch(state.id)}
            aria-label={`选择「${state.name}」参与批量生成`}
          />
          <button type="button" className="min-w-0 flex-1 text-left text-sm font-medium" onClick={() => setExpanded(prev => { const next = new Set(prev); if (next.has(state.id)) next.delete(state.id); else next.add(state.id); return next; })}>
            {state.is_base_model ? '★ 初始状态 · ' : ''}{state.name}{state.is_active ? ' · 当前初始状态变种' : ''}</button>
        </div>
        {stateOperations(state)}
        {expanded.has(state.id) && <>{preview(state)}<p className="text-xs whitespace-pre-wrap">{[state.description, state.age_stage, state.costume_outfit_prompt || state.outfit, state.hairstyle, state.accessories, state.body_elements].filter(Boolean).join('；')}</p>
          <div className="flex flex-wrap gap-2">{tags(state.tags).map((tag, i) => <Chip size="sm" key={`${tag}:${i}`}>{tag}</Chip>)}</div></>}
      </section>)}
      {!filtered.length && !loading && <p className="text-xs">暂无初始状态变种。</p>}
      {!modalOpen && <div className="sticky bottom-0 bg-(--bg-card) p-2"><p className="text-xs mb-1">正在编辑：{data.name || '请选择初始状态变种'} · {STATUS_TEXT[draft.status]}</p>{actions}</div>}
      <Modal isOpen={modalOpen} onOpenChange={open => { if (!open) void closeEditor(); }} size="5xl" scrollBehavior="inside" isDismissable={false}>
        <ModalContent><ModalHeader>{current.is_base_model ? '调整初始状态' : isNew ? '新建初始状态变种' : `编辑初始状态变种 · ${data.name}`}</ModalHeader>
          <ModalBody style={{ containerType: 'inline-size', containerName: 'content-editor' }}>{fields}</ModalBody><ModalFooter className="flex-wrap">{actions}<Button size="sm" onPress={() => { void closeEditor(); }}>保存并关闭</Button></ModalFooter>
        </ModalContent>
      </Modal>
    </>}
    <Modal isOpen={batchOpen} onOpenChange={setBatchOpen} size="md"><ModalContent>
      <ModalHeader>批量生成初始状态变种图</ModalHeader>
      <ModalBody className="space-y-3">
        <p className="text-xs text-(--text-muted)">初始状态与生成中的初始状态变种不参与；勾选后按顺序启动，进度可在初始状态变种列表查看。</p>
        <div className="flex gap-2">
          <Button size="sm" variant="flat" isDisabled={operationBusy} onPress={selectPendingBatch}>全选待生成</Button>
          <Button size="sm" variant="light" isDisabled={operationBusy || !batchSelected.size} onPress={() => setBatchSelected(new Set())}>清空</Button>
        </div>
        <div className="max-h-64 space-y-0.5 overflow-auto rounded-lg border border-(--border-color) p-1.5">
          {states.filter(state => !state.is_base_model).map(state => (
            <label key={state.id} className="flex items-center gap-2 rounded px-2 py-1 text-xs hover:bg-(--bg-card-hover)">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-[var(--accent)]"
                checked={batchSelected.has(state.id)}
                disabled={disabled || !canBatchState(state)}
                onChange={() => toggleBatch(state.id)}
              />
              <span className="min-w-0 flex-1 truncate">{state.name}</span>
              <span className="text-[10px] text-(--text-muted)">
                {state.generation_status === 'completed' ? '已生成'
                  : state.generation_status === 'failed' ? '失败'
                    : state.generation_status === 'generating' ? '生成中' : '待生成'}
              </span>
            </label>
          ))}
          {states.filter(state => !state.is_base_model).length === 0 && (
            <p className="px-2 py-2 text-xs text-(--text-muted)">暂无初始状态变种，请先新建初始状态变种。</p>
          )}
        </div>
        {batchNotice && <p className="text-[11px] text-(--accent)">{batchNotice}</p>}
        {!baseReady && <p className="text-[11px] text-amber-400/80">需先完成初始状态三视图</p>}
      </ModalBody>
      <ModalFooter>
        <Button variant="light" onPress={() => setBatchOpen(false)}>关闭</Button>
        <Button color="primary" isDisabled={operationBusy || generationBusy || !batchSelected.size || !selected.image || !baseReady} onPress={() => { void generateBatch(); }}>
          批量生成所选（{batchSelected.size}）
        </Button>
      </ModalFooter>
    </ModalContent></Modal>
    <Modal isOpen={equipOpen} onOpenChange={setEquipOpen} size="md"><ModalContent>
      <ModalHeader>叠加道具 · {states.find(state => state.id === equipStateId)?.name}</ModalHeader><ModalBody className="space-y-3">
        {!projectProps.length && <p className="text-xs">当前项目没有可用道具，请先在资源管理中创建。</p>}
        <Select label="选择道具" selectedKeys={selectedPropId ? [selectedPropId] : []} onSelectionChange={keys => setSelectedPropId(String(Array.from(keys)[0] || ''))}>
          {projectProps.map(prop => <SelectItem key={String(prop.id)} textValue={prop.name}>{prop.name}</SelectItem>)}</Select>
        <Select label="手持位置" selectedKeys={[handPosition]} onSelectionChange={keys => setHandPosition(String(Array.from(keys)[0] || 'right'))}>
          {[['right', '右手'], ['left', '左手'], ['both', '双手'], ['back', '背后'], ['waist', '腰间']].map(([value, label]) => <SelectItem key={value} textValue={label}>{label}</SelectItem>)}</Select>
        <Select label="持握方式" selectedKeys={[usageMode]} onSelectionChange={keys => setUsageMode(String(Array.from(keys)[0] || 'hold'))}>
          {[['hold', '持握'], ['wear', '佩戴'], ['carry', '背负'], ['ground', '放置']].map(([value, label]) => <SelectItem key={value} textValue={label}>{label}</SelectItem>)}</Select>
      </ModalBody><ModalFooter><Button variant="light" isDisabled={operationBusy} onPress={() => setEquipOpen(false)}>取消</Button><Button color="primary" isDisabled={!selectedPropId || operationBusy} onPress={() => { void equipProp(); }}>确认叠加</Button></ModalFooter>
    </ModalContent></Modal>
  </div>;
};
export default CharacterStateEditor;
