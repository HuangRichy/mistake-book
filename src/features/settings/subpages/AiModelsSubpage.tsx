import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Loader2,
  PlugZap,
  Plus,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { isNativeIOSPlatform, type NativeTopBarItem } from 'native-ios-kit';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
import type {
  ActiveModelBindings,
  ModelProviderProfile,
  SavedModelItem,
} from '../../../types/schema';
import { useBackHandler } from '../../../utils/androidBack';
import { haptics } from '../../../utils/haptics';
import { generateLocalId } from '../../../utils/id';
import { presentNativeAlert } from '../../../utils/nativeIOSKit';
import { useHideNativeTabBar } from '../../../utils/nativeTabBar';
import { fetchProviderModels, testVlmConnection } from '../vlmTester';
import {
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  NoticeBanner,
  SubpageShell,
  type StatusNotice,
} from './shared';

interface ProviderPresetTemplate {
  id: string;
  name: string;
  subtitle: string;
  protocol: 'openai' | 'gemini';
  baseUrl: string;
  models: Array<{ modelId: string; label?: string; supportsVision: boolean }>;
}

const PROVIDER_PRESETS: ProviderPresetTemplate[] = [
  {
    id: 'dashscope',
    name: '阿里云百炼',
    subtitle: 'Qwen3.8 / Qwen-VL',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [
      { modelId: 'qwen3.8-flash', supportsVision: true },
      { modelId: 'qwen3.8-omni-flash', supportsVision: true },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    subtitle: 'R1 / V3 错题详解',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    models: [
      { modelId: 'deepseek-reasoner', label: 'DeepSeek R1', supportsVision: false },
      { modelId: 'deepseek-chat', label: 'DeepSeek V3', supportsVision: false },
    ],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    subtitle: 'Gemini 2.5 原生接口',
    protocol: 'gemini',
    baseUrl: DEFAULT_GEMINI_BASE_URL,
    models: [
      { modelId: 'gemini-2.5-flash', supportsVision: true },
      { modelId: 'gemini-2.5-pro', supportsVision: true },
    ],
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    subtitle: 'GLM-4.6V / GLM-4.5',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: [{ modelId: 'glm-4.6v-flash', supportsVision: true }],
  },
  {
    id: 'kimi',
    name: 'Kimi',
    subtitle: 'Moonshot Vision',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: [{ modelId: 'moonshot-v1-8k-vision-preview', supportsVision: true }],
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    subtitle: 'MiniMax 兼容接口',
    protocol: 'openai',
    baseUrl: 'https://api.minimaxi.com/v1',
    models: [{ modelId: 'MiniMax-Text-01', supportsVision: true }],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    subtitle: '聚合多厂模型',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [{ modelId: 'google/gemini-2.5-flash', supportsVision: true }],
  },
  {
    id: 'custom_openai',
    name: '自定义 OpenAI',
    subtitle: 'OpenAI / 私有反代',
    protocol: 'openai',
    baseUrl: DEFAULT_OPENAI_BASE_URL,
    models: [{ modelId: 'gpt-4o', supportsVision: true }],
  },
];

const FOLLOW_CAPTURE_VALUE = '__follow__';

function encodeRef(providerId: string, modelItemId: string): string {
  return `${providerId}::${modelItemId}`;
}

function decodeRef(
  value: string,
): { providerId: string; modelItemId: string } | null {
  const idx = value.indexOf('::');
  if (idx <= 0 || idx >= value.length - 2) return null;
  return {
    providerId: value.slice(0, idx),
    modelItemId: value.slice(idx + 2),
  };
}

function guessVisionSupport(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (
    /deepseek-(?:reasoner|chat|r1|v3)|qwq|o1-mini|text-davinci|gpt-3\.5|glm-4-flash(?!v)/i.test(
      lower,
    )
  ) {
    return false;
  }
  return true;
}

function formatModelDisplay(model: SavedModelItem): string {
  return model.label ? `${model.label} (${model.modelId})` : model.modelId;
}

interface ProviderDraft {
  isNew: boolean;
  profile: ModelProviderProfile;
  initialSnapshot: string;
}

function resolveEffectiveAnalysisModelItem(
  providers: ModelProviderProfile[],
  bindings: ActiveModelBindings,
): SavedModelItem | null {
  const ref =
    bindings.analysisMode === 'custom' ? bindings.analysisRef : bindings.captureRef;
  if (!ref) return null;
  const provider = providers.find((p) => p.id === ref.providerId);
  return provider?.models.find((m) => m.id === ref.modelItemId) ?? null;
}

function syncIncludeImagesWithEffectiveAnalysis(
  providers: ModelProviderProfile[],
  bindings: ActiveModelBindings,
): ActiveModelBindings {
  const effectiveModel = resolveEffectiveAnalysisModelItem(providers, bindings);
  if (effectiveModel && !effectiveModel.supportsVision && bindings.analysisIncludeImages) {
    return {
      ...bindings,
      analysisIncludeImages: false,
    };
  }
  return bindings;
}

interface AiModelsSubpageProps {
  configLoaded: boolean;
  providers: ModelProviderProfile[];
  bindings: ActiveModelBindings;
  saving: boolean;
  notice: StatusNotice | null;
  onUpdateRegistry: (
    nextProviders: ModelProviderProfile[],
    nextBindings: ActiveModelBindings,
    successText?: string,
  ) => void;
  onBack: () => void;
}

export function AiModelsSubpage({
  configLoaded,
  providers,
  bindings,
  saving,
  notice,
  onUpdateRegistry,
  onBack,
}: AiModelsSubpageProps) {
  const [presetPickerOpen, setPresetPickerOpen] = useState(false);
  const [editingDraft, setEditingDraft] = useState<ProviderDraft | null>(null);
  const [showDraftKey, setShowDraftKey] = useState(false);
  const [newModelId, setNewModelId] = useState('');
  const [newModelLabel, setNewModelLabel] = useState('');
  const [newModelVision, setNewModelVision] = useState(true);
  const [testingModelId, setTestingModelId] = useState<string | null>(null);
  const [editorNotice, setEditorNotice] = useState<StatusNotice | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  // 可选：从接口拉取模型列表
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchedModelIds, setFetchedModelIds] = useState<string[] | null>(null);
  const [selectedFetchedIds, setSelectedFetchedIds] = useState<string[]>([]);
  const [fetchedFilter, setFetchedFilter] = useState('');

  // 三级编辑器会话归属锁 + 请求中止控制器，切页或切换供应商时立刻中止旧请求，杜绝模型列表/测试结果串台
  const draftSessionRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);

  const bumpDraftSession = useCallback(() => {
    draftSessionRef.current += 1;
    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort();
      fetchAbortRef.current = null;
    }
    if (testAbortRef.current) {
      testAbortRef.current.abort();
      testAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      bumpDraftSession();
    };
  }, [bumpDraftSession]);

  // 进入三级供应商编辑器时隐藏原生 iOS 悬浮底栏，避免底栏遮挡底部保存/删除按钮
  useHideNativeTabBar(editingDraft !== null);

  const isDraftDirty = useMemo(() => {
    if (!editingDraft) return false;
    return (
      JSON.stringify(editingDraft.profile) !== editingDraft.initialSnapshot ||
      Boolean(newModelId.trim()) ||
      Boolean(newModelLabel.trim())
    );
  }, [editingDraft, newModelId, newModelLabel]);

  const forceCloseEditor = useCallback(() => {
    bumpDraftSession();
    setConfirmDiscardOpen(false);
    setConfirmDeleteOpen(false);
    setFetchingModels(false);
    setTestingModelId(null);
    setEditingDraft(null);
  }, [bumpDraftSession]);

  const requestCloseEditor = useCallback(() => {
    void haptics.impactLight();
    if (isDraftDirty) {
      if (isNativeIOSPlatform()) {
        void presentNativeAlert({
          title: '放弃未保存的更改？',
          message: '当前供应商配置尚未保存，直接返回将丢失本次修改。',
          actions: [
            { id: 'cancel', title: '继续编辑', style: 'cancel' },
            { id: 'discard', title: '放弃修改', style: 'destructive' },
          ],
        }).then((actionId) => {
          if (actionId === 'discard') {
            void haptics.notifyWarning();
            forceCloseEditor();
          }
        });
        return;
      }
      setConfirmDiscardOpen(true);
      return;
    }
    forceCloseEditor();
  }, [isDraftDirty, forceCloseEditor]);

  // Android 返回键逐层出栈：放弃确认弹窗 -> 三级供应商编辑器 -> 预设模板面板 -> 设置首页
  useBackHandler(editingDraft !== null && confirmDiscardOpen, () => {
    void haptics.impactLight();
    setConfirmDiscardOpen(false);
    return true;
  });
  useBackHandler(editingDraft !== null && !confirmDiscardOpen, () => {
    requestCloseEditor();
    return true;
  });
  useBackHandler(editingDraft === null && presetPickerOpen, () => {
    void haptics.impactLight();
    setPresetPickerOpen(false);
    return true;
  });

  const visionProviders = useMemo(
    () =>
      providers
        .map((p) => ({
          ...p,
          models: p.models.filter((m) => m.supportsVision),
        }))
        .filter((p) => p.models.length > 0),
    [providers],
  );

  const allProvidersWithModels = useMemo(
    () => providers.filter((p) => p.models.length > 0),
    [providers],
  );

  const captureSelectValue = bindings.captureRef
    ? encodeRef(bindings.captureRef.providerId, bindings.captureRef.modelItemId)
    : '';

  const analysisSelectValue =
    bindings.analysisMode === 'custom' && bindings.analysisRef
      ? encodeRef(bindings.analysisRef.providerId, bindings.analysisRef.modelItemId)
      : FOLLOW_CAPTURE_VALUE;

  const activeAnalysisModel = useMemo(() => {
    const ref =
      bindings.analysisMode === 'custom' ? bindings.analysisRef : bindings.captureRef;
    if (!ref) return null;
    const provider = providers.find((p) => p.id === ref.providerId);
    const model = provider?.models.find((m) => m.id === ref.modelItemId);
    return provider && model ? { provider, model } : null;
  }, [providers, bindings]);

  const activeCaptureProvider = useMemo(() => {
    if (!bindings.captureRef) return null;
    return providers.find((p) => p.id === bindings.captureRef?.providerId) ?? null;
  }, [providers, bindings.captureRef]);

  const resetEditorTransient = () => {
    bumpDraftSession();
    setShowDraftKey(false);
    setNewModelId('');
    setNewModelLabel('');
    setNewModelVision(true);
    setTestingModelId(null);
    setEditorNotice(null);
    setConfirmDeleteOpen(false);
    setConfirmDiscardOpen(false);
    setFetchingModels(false);
    setFetchedModelIds(null);
    setSelectedFetchedIds([]);
    setFetchedFilter('');
  };

  const openNewProviderFromPreset = (preset: ProviderPresetTemplate) => {
    void haptics.selection();
    resetEditorTransient();
    setPresetPickerOpen(false);
    const nextProfile: ModelProviderProfile = {
      id: generateLocalId('prv'),
      name: preset.name,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      apiKey: '',
      models: preset.models.map((m) => ({
        id: generateLocalId('mdl'),
        modelId: m.modelId,
        label: m.label,
        supportsVision: m.supportsVision,
      })),
    };
    setEditingDraft({
      isNew: true,
      profile: nextProfile,
      initialSnapshot: JSON.stringify(nextProfile),
    });
  };

  const openEditProvider = (provider: ModelProviderProfile) => {
    void haptics.selection();
    resetEditorTransient();
    setPresetPickerOpen(false);
    const clonedProfile: ModelProviderProfile = {
      ...provider,
      models: provider.models.map((m) => ({ ...m })),
    };
    setEditingDraft({
      isNew: false,
      profile: clonedProfile,
      initialSnapshot: JSON.stringify(clonedProfile),
    });
  };

  // 一键切换拍题识图模型
  const handleSelectCaptureModel = (rawValue: string) => {
    if (!configLoaded) return;
    const ref = decodeRef(rawValue);
    if (!ref) return;
    void haptics.selection();
    const nextBindings = syncIncludeImagesWithEffectiveAnalysis(providers, {
      ...bindings,
      captureRef: ref,
    });
    onUpdateRegistry(providers, nextBindings, '已切换拍题识图模型。');
  };

  // 一键切换错题详解模型
  const handleSelectAnalysisModel = (rawValue: string) => {
    if (!configLoaded) return;
    void haptics.selection();
    if (rawValue === FOLLOW_CAPTURE_VALUE) {
      const nextBindings = syncIncludeImagesWithEffectiveAnalysis(providers, {
        ...bindings,
        analysisMode: 'follow_capture',
        analysisRef: null,
      });
      onUpdateRegistry(
        providers,
        nextBindings,
        '错题详解已设为跟随拍题识图模型。',
      );
      return;
    }
    const ref = decodeRef(rawValue);
    if (!ref) return;
    const provider = providers.find((p) => p.id === ref.providerId);
    const model = provider?.models.find((m) => m.id === ref.modelItemId);
    const nextBindings = syncIncludeImagesWithEffectiveAnalysis(providers, {
      ...bindings,
      analysisMode: 'custom',
      analysisRef: ref,
    });
    onUpdateRegistry(
      providers,
      nextBindings,
      `错题详解已切换为 ${model?.modelId ?? '指定模型'}。`,
    );
  };

  const handleToggleIncludeImages = (nextVal: boolean) => {
    if (!configLoaded) return;
    void haptics.selection();
    onUpdateRegistry(
      providers,
      {
        ...bindings,
        analysisIncludeImages: nextVal,
      },
      nextVal ? '已开启详解附带题目图片。' : '已关闭详解附带题目图片。',
    );
  };

  // ---------------- 三级供应商编辑器交互 ----------------
  const updateDraftProfile = (
    updater: (prev: ModelProviderProfile) => ModelProviderProfile,
  ) => {
    setEditingDraft((prev) =>
      prev ? { ...prev, profile: updater(prev.profile) } : prev,
    );
  };

  const handleDraftProtocolChange = (nextProtocol: 'openai' | 'gemini') => {
    setEditorNotice(null);
    updateDraftProfile((prev) => {
      if (prev.protocol === nextProtocol) return prev;
      const isDefaultBase =
        !prev.baseUrl.trim() ||
        prev.baseUrl.trim() === DEFAULT_OPENAI_BASE_URL ||
        prev.baseUrl.trim() === DEFAULT_GEMINI_BASE_URL;
      return {
        ...prev,
        protocol: nextProtocol,
        baseUrl: isDefaultBase
          ? nextProtocol === 'gemini'
            ? DEFAULT_GEMINI_BASE_URL
            : DEFAULT_OPENAI_BASE_URL
          : prev.baseUrl,
      };
    });
  };

  const handleAddManualModel = () => {
    const trimmedId = newModelId.trim();
    if (!trimmedId || !editingDraft) return;
    if (
      editingDraft.profile.models.some(
        (m) => m.modelId.toLowerCase() === trimmedId.toLowerCase(),
      )
    ) {
      setEditorNotice({ type: 'info', text: `模型「${trimmedId}」已在列表中。` });
      return;
    }
    void haptics.selection();
    updateDraftProfile((prev) => ({
      ...prev,
      models: [
        ...prev.models,
        {
          id: generateLocalId('mdl'),
          modelId: trimmedId,
          label: newModelLabel.trim() || undefined,
          supportsVision: newModelVision,
        },
      ],
    }));
    setNewModelId('');
    setNewModelLabel('');
    setEditorNotice(null);
  };

  const handleFetchModels = async () => {
    if (!editingDraft || fetchingModels) return;
    void haptics.impactLight();
    const sessionId = draftSessionRef.current;
    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort();
    }
    const controller = new AbortController();
    fetchAbortRef.current = controller;

    setFetchingModels(true);
    setEditorNotice(null);
    try {
      const res = await fetchProviderModels(
        editingDraft.profile.protocol,
        editingDraft.profile.baseUrl,
        editingDraft.profile.apiKey,
        controller.signal,
      );
      if (draftSessionRef.current !== sessionId || controller.signal.aborted) {
        return;
      }
      if (res.ok) {
        setFetchedModelIds(res.models);
        setSelectedFetchedIds([]);
        setFetchedFilter('');
        setEditorNotice({ type: 'success', text: res.message });
      } else {
        setFetchedModelIds(null);
        setEditorNotice({ type: 'error', text: res.message });
      }
    } finally {
      if (fetchAbortRef.current === controller) {
        fetchAbortRef.current = null;
      }
      if (draftSessionRef.current === sessionId) {
        setFetchingModels(false);
      }
    }
  };

  const handleAddSelectedFetchedModels = () => {
    if (!editingDraft || selectedFetchedIds.length === 0) return;
    void haptics.notifySuccess();
    const existingSet = new Set(
      editingDraft.profile.models.map((m) => m.modelId.toLowerCase()),
    );
    const additions: SavedModelItem[] = [];
    for (const modelId of selectedFetchedIds) {
      if (existingSet.has(modelId.toLowerCase())) continue;
      existingSet.add(modelId.toLowerCase());
      additions.push({
        id: generateLocalId('mdl'),
        modelId,
        supportsVision: guessVisionSupport(modelId),
      });
    }
    if (additions.length > 0) {
      updateDraftProfile((prev) => ({
        ...prev,
        models: [...prev.models, ...additions],
      }));
      setEditorNotice({
        type: 'success',
        text: `已添加 ${additions.length} 个模型，点击右上角「保存」生效。`,
      });
    }
    setFetchedModelIds(null);
    setSelectedFetchedIds([]);
  };

  // 单模型连通性测试：先测试，失败绝不覆盖已保存的生效配置（带会话归属锁防串台）
  const handleTestDraftModel = async (model: SavedModelItem) => {
    if (!editingDraft || testingModelId) return;
    void haptics.impactLight();
    const sessionId = draftSessionRef.current;
    if (testAbortRef.current) {
      testAbortRef.current.abort();
    }
    const controller = new AbortController();
    testAbortRef.current = controller;

    setTestingModelId(model.id);
    setEditorNotice(null);
    try {
      const res = await testVlmConnection(
        {
          provider: editingDraft.profile.protocol,
          baseUrl: editingDraft.profile.baseUrl.trim(),
          apiKey: editingDraft.profile.apiKey.trim(),
          model: model.modelId,
        },
        controller.signal,
      );
      if (draftSessionRef.current !== sessionId || controller.signal.aborted) {
        return;
      }
      if (res.ok) {
        void haptics.notifySuccess();
        setEditorNotice({ type: 'success', text: res.message });
      } else {
        void haptics.notifyWarning();
        setEditorNotice({
          type: 'error',
          text: `${res.message}（未覆盖已保存配置）`,
        });
      }
    } catch (err) {
      if (draftSessionRef.current !== sessionId || controller.signal.aborted) {
        return;
      }
      void haptics.notifyWarning();
      setEditorNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '测试连通性失败，请重试',
      });
    } finally {
      if (testAbortRef.current === controller) {
        testAbortRef.current = null;
      }
      if (draftSessionRef.current === sessionId) {
        setTestingModelId(null);
      }
    }
  };

  const handleSaveDraftProvider = () => {
    if (!editingDraft || !configLoaded || saving) return;
    const profile = editingDraft.profile;
    const name = profile.name.trim();
    const baseUrl = profile.baseUrl.trim();
    const apiKey = profile.apiKey.trim();

    if (!name) {
      setEditorNotice({ type: 'error', text: '请填写供应商名称。' });
      return;
    }
    if (!baseUrl) {
      setEditorNotice({ type: 'error', text: '请填写 Base URL。' });
      return;
    }
    if (profile.models.length === 0) {
      setEditorNotice({ type: 'error', text: '请至少添加一个模型 ID。' });
      return;
    }

    const cleaned: ModelProviderProfile = {
      ...profile,
      name,
      baseUrl,
      apiKey,
    };

    const nextProviders = editingDraft.isNew
      ? [...providers, cleaned]
      : providers.map((p) => (p.id === cleaned.id ? cleaned : p));

    // 若当前尚未绑定拍题识图模型且新保存的供应商包含视觉模型，自动绑定以便立即可拍
    let nextBindings = bindings;
    if (!bindings.captureRef) {
      const firstVision = cleaned.models.find((m) => m.supportsVision);
      if (firstVision) {
        nextBindings = {
          ...bindings,
          captureRef: { providerId: cleaned.id, modelItemId: firstVision.id },
        };
      }
    }
    // 若当前生效详解模型为纯文本（supportsVision === false），自动联动关闭附带图片
    nextBindings = syncIncludeImagesWithEffectiveAnalysis(
      nextProviders,
      nextBindings,
    );

    void haptics.notifySuccess();
    onUpdateRegistry(
      nextProviders,
      nextBindings,
      `已保存供应商「${cleaned.name}」。`,
    );
    forceCloseEditor();
  };

  const handleDeleteDraftProvider = () => {
    if (!editingDraft || editingDraft.isNew || !configLoaded || saving) return;
    const targetId = editingDraft.profile.id;
    const targetName = editingDraft.profile.name.trim() || '未命名供应商';
    const nextProviders = providers.filter((p) => p.id !== targetId);
    const nextBindings = syncIncludeImagesWithEffectiveAnalysis(
      nextProviders,
      bindings,
    );
    void haptics.notifyWarning();
    onUpdateRegistry(
      nextProviders,
      nextBindings,
      `已删除供应商「${targetName}」。`,
    );
    forceCloseEditor();
  };

  const saveDraftProviderRef = useRef(handleSaveDraftProvider);
  saveDraftProviderRef.current = handleSaveDraftProvider;

  const editorNativeRightItems = useMemo<NativeTopBarItem[]>(
    () => [
      {
        id: 'save',
        title: '保存',
        role: 'primary',
        disabled: saving,
        loading: saving,
      },
    ],
    [saving],
  );

  const handleEditorNativeRightItemPress = useCallback((itemId: string) => {
    if (itemId === 'save') {
      saveDraftProviderRef.current();
    }
  }, []);

  const filteredFetchedModels = useMemo(() => {
    if (!fetchedModelIds) return [];
    const q = fetchedFilter.trim().toLowerCase();
    if (!q) return fetchedModelIds.slice(0, 60);
    return fetchedModelIds
      .filter((id) => id.toLowerCase().includes(q))
      .slice(0, 60);
  }, [fetchedModelIds, fetchedFilter]);

  return (
    <>
      <SubpageShell title="AI 模型" onBack={onBack}>
        {/* 分组 1：使用中（1-Tap 极速切换） */}
        <section className="space-y-2">
          <div className="flex items-center justify-between px-2">
            <h3 className="lg-section-label">使用中</h3>
            <span className="text-[11px] text-[var(--lg-text-tertiary)]">
              密钥仅存本机
            </span>
          </div>

          <div className="lg-inset-group divide-y lg-inset-divider">
            {/* 拍题识图模型选择器 */}
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0 shrink-0">
                <div className="text-[15px] font-medium text-[var(--lg-text)]">
                  拍题识图
                </div>
                {activeCaptureProvider && !activeCaptureProvider.apiKey.trim() && (
                  <p className="mt-0.5 text-[11px] text-[var(--lg-orange)]">
                    该供应商尚未填写 API Key
                  </p>
                )}
              </div>

              {visionProviders.length === 0 ? (
                <span className="text-[13px] text-[var(--lg-text-tertiary)]">
                  请先添加视觉模型
                </span>
              ) : (
                <select
                  aria-label="选择拍题识图模型"
                  disabled={!configLoaded || saving}
                  value={captureSelectValue}
                  onChange={(e) => handleSelectCaptureModel(e.target.value)}
                  className="max-w-[205px] truncate rounded-lg bg-transparent py-1 pr-1 text-right text-[14px] font-medium text-[var(--lg-accent)] focus:outline-none disabled:opacity-50"
                >
                  <option value="" disabled>
                    请选择拍题识图模型
                  </option>
                  {visionProviders.map((provider) => (
                    <optgroup key={provider.id} label={provider.name}>
                      {provider.models.map((m) => (
                        <option
                          key={m.id}
                          value={encodeRef(provider.id, m.id)}
                        >
                          {formatModelDisplay(m)}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              )}
            </div>

            {/* 错题详解模型选择器 */}
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <span className="shrink-0 text-[15px] font-medium text-[var(--lg-text)]">
                错题详解
              </span>

              <select
                aria-label="选择错题详解模型"
                disabled={!configLoaded || saving}
                value={analysisSelectValue}
                onChange={(e) => handleSelectAnalysisModel(e.target.value)}
                className="max-w-[205px] truncate rounded-lg bg-transparent py-1 pr-1 text-right text-[14px] font-medium text-[var(--lg-accent)] focus:outline-none disabled:opacity-50"
              >
                <option value={FOLLOW_CAPTURE_VALUE}>跟随拍题识图</option>
                {allProvidersWithModels.map((provider) => (
                  <optgroup key={provider.id} label={provider.name}>
                    {provider.models.map((m) => (
                      <option
                        key={m.id}
                        value={encodeRef(provider.id, m.id)}
                      >
                        {formatModelDisplay(m)}
                        {!m.supportsVision ? ' · 纯文本' : ''}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>

            {/* 附带题目图片开关 */}
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-[var(--lg-text)]">
                  详解附带题目图片
                </div>
                <p className="mt-0.5 text-[12px] text-[var(--lg-text-tertiary)]">
                  {activeAnalysisModel && !activeAnalysisModel.model.supportsVision
                    ? '当前详解模型为纯文本推理模型，建议保持关闭'
                    : '生成详解时附带插图或裁剪图，便于解析几何与图表题'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                disabled={!configLoaded || saving}
                aria-checked={bindings.analysisIncludeImages}
                aria-label="详解附带题目图片"
                onClick={() =>
                  handleToggleIncludeImages(!bindings.analysisIncludeImages)
                }
                className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-45 ${
                  bindings.analysisIncludeImages
                    ? 'bg-[var(--lg-accent)]'
                    : 'bg-[var(--lg-surface-tertiary)]'
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                    bindings.analysisIncludeImages
                      ? 'translate-x-6'
                      : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>

          <NoticeBanner notice={notice} />
        </section>

        {/* 分组 2：供应商列表 + 快速新增 */}
        <section className="space-y-2">
          <div className="flex items-center justify-between px-2">
            <h3 className="lg-section-label">供应商</h3>
            <span className="text-[11px] text-[var(--lg-text-tertiary)]">
              {providers.length} 个已保存
            </span>
          </div>

          <div className="lg-inset-group divide-y lg-inset-divider">
            {providers.length === 0 ? (
              <div className="px-4 py-5 text-center">
                <p className="text-[14px] font-medium text-[var(--lg-text)]">
                  尚未添加模型供应商
                </p>
                <p className="mt-1 text-[12px] text-[var(--lg-text-tertiary)]">
                  可同时保存百炼、DeepSeek、Gemini 等多个供应商，随时一键切换
                </p>
              </div>
            ) : (
              providers.map((provider) => {
                const usedForCapture =
                  bindings.captureRef?.providerId === provider.id;
                const usedForAnalysis =
                  bindings.analysisMode === 'custom' &&
                  bindings.analysisRef?.providerId === provider.id;
                const hasKey = Boolean(provider.apiKey.trim());

                return (
                  <button
                    key={provider.id}
                    type="button"
                    onClick={() => openEditProvider(provider)}
                    className="flex min-h-[56px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors active:bg-[var(--lg-surface-secondary)]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[15px] font-medium text-[var(--lg-text)]">
                          {provider.name}
                        </span>
                        {usedForCapture && (
                          <span className="shrink-0 rounded-full bg-[var(--lg-accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--lg-accent)]">
                            识图
                          </span>
                        )}
                        {usedForAnalysis && (
                          <span className="shrink-0 rounded-full bg-[var(--lg-green-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--lg-green)]">
                            详解
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-[12px] text-[var(--lg-text-tertiary)]">
                        {provider.models.length} 个模型 ·{' '}
                        {provider.protocol === 'gemini' ? 'Gemini' : 'OpenAI'} ·{' '}
                        <span
                          className={
                            hasKey
                              ? 'text-[var(--lg-green)]'
                              : 'text-[var(--lg-orange)]'
                          }
                        >
                          {hasKey ? '已配密钥' : '未填密钥'}
                        </span>
                      </div>
                    </div>

                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]"
                      strokeWidth={2}
                    />
                  </button>
                );
              })
            )}

            <button
              type="button"
              disabled={!configLoaded}
              onClick={() => {
                void haptics.selection();
                setPresetPickerOpen((v) => !v);
              }}
              className="flex min-h-[48px] w-full items-center justify-center gap-1.5 px-4 py-3 text-[15px] font-medium text-[var(--lg-accent)] transition-colors active:bg-[var(--lg-surface-secondary)] disabled:opacity-45"
            >
              <Plus className="h-4 w-4" strokeWidth={2.4} />
              <span>{presetPickerOpen ? '收起供应商模板' : '新增供应商'}</span>
            </button>
          </div>

          {/* 1-Tap 供应商模板快捷面板 */}
          {presetPickerOpen && (
            <div className="lg-inset-group space-y-2.5 p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold text-[var(--lg-text-secondary)]">
                  选择预置模板快速填入
                </span>
                <button
                  type="button"
                  onClick={() => setPresetPickerOpen(false)}
                  aria-label="关闭模板选择"
                  className="rounded-full p-1 text-[var(--lg-text-tertiary)] active:bg-[var(--lg-surface-tertiary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => openNewProviderFromPreset(preset)}
                    className="flex flex-col items-start rounded-xl border border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] px-3 py-2.5 text-left transition-colors active:scale-[0.98]"
                  >
                    <span className="text-[13px] font-semibold text-[var(--lg-text)]">
                      {preset.name}
                    </span>
                    <span className="mt-0.5 truncate text-[11px] text-[var(--lg-text-tertiary)]">
                      {preset.subtitle}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      </SubpageShell>

      {/* ==================== 三级子页：编辑/新增供应商 ==================== */}
      {editingDraft && (
        <SubpageShell
          title={
            editingDraft.isNew
              ? '新增供应商'
              : editingDraft.profile.name.trim() || '编辑供应商'
          }
          backLabel="AI 模型"
          zIndexClass="z-[32]"
          nativeTopBarPriority={30}
          allowNativeTopBarWhileTabBarHidden={!confirmDiscardOpen}
          nativeRightItems={editorNativeRightItems}
          onNativeRightItemPress={handleEditorNativeRightItemPress}
          onBack={requestCloseEditor}
          rightAction={
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveDraftProvider}
              className="rounded-full px-2.5 py-1 text-[15px] font-semibold text-[var(--lg-accent)] active:opacity-65 disabled:opacity-40"
            >
              保存
            </button>
          }
        >
          {/* 供应商基本信息 */}
          <section className="space-y-2">
            <h3 className="lg-section-label px-2">连接信息</h3>
            <div className="lg-inset-group space-y-3.5 p-4">
              <div>
                <label
                  htmlFor="provider-name"
                  className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  供应商名称
                </label>
                <input
                  id="provider-name"
                  type="text"
                  autoComplete="off"
                  value={editingDraft.profile.name}
                  onChange={(e) =>
                    updateDraftProfile((prev) => ({
                      ...prev,
                      name: e.target.value,
                    }))
                  }
                  placeholder="例如：阿里云百炼、DeepSeek"
                  className="lg-input px-3 py-2.5 text-[14px]"
                />
              </div>

              <LiquidSegmented<'openai' | 'gemini'>
                ariaLabel="接口协议"
                size="sm"
                value={editingDraft.profile.protocol}
                onChange={handleDraftProtocolChange}
                options={[
                  { value: 'openai', label: 'OpenAI Compatible' },
                  { value: 'gemini', label: 'Gemini Native' },
                ]}
              />

              <div>
                <label
                  htmlFor="provider-base-url"
                  className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  Base URL
                </label>
                <input
                  id="provider-base-url"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={editingDraft.profile.baseUrl}
                  onChange={(e) =>
                    updateDraftProfile((prev) => ({
                      ...prev,
                      baseUrl: e.target.value,
                    }))
                  }
                  placeholder={
                    editingDraft.profile.protocol === 'gemini'
                      ? DEFAULT_GEMINI_BASE_URL
                      : DEFAULT_OPENAI_BASE_URL
                  }
                  className="lg-input px-3 py-2.5 text-[14px]"
                />
              </div>

              <div>
                <label
                  htmlFor="provider-api-key"
                  className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  API Key
                </label>
                <div className="relative">
                  <input
                    id="provider-api-key"
                    type={showDraftKey ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    value={editingDraft.profile.apiKey}
                    onChange={(e) =>
                      updateDraftProfile((prev) => ({
                        ...prev,
                        apiKey: e.target.value,
                      }))
                    }
                    placeholder={
                      editingDraft.profile.protocol === 'gemini'
                        ? 'AIzaSy...'
                        : 'sk-...'
                    }
                    className="lg-input py-2.5 pl-3 pr-10 text-[14px]"
                  />
                  <button
                    type="button"
                    aria-label={showDraftKey ? '隐藏 API Key' : '显示 API Key'}
                    onClick={() => {
                      void haptics.selection();
                      setShowDraftKey((v) => !v);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-tertiary)] active:bg-[var(--lg-surface-tertiary)]"
                  >
                    {showDraftKey ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* 模型列表与单模型连通测试 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between px-2">
              <h3 className="lg-section-label">
                模型列表 ({editingDraft.profile.models.length})
              </h3>
              <button
                type="button"
                disabled={fetchingModels}
                onClick={() => void handleFetchModels()}
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-[var(--lg-accent)] active:opacity-65 disabled:opacity-45"
              >
                {fetchingModels ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span>从接口拉取模型</span>
              </button>
            </div>

            <div className="lg-inset-group divide-y lg-inset-divider">
              {editingDraft.profile.models.length === 0 ? (
                <div className="px-4 py-4 text-center text-[13px] text-[var(--lg-text-tertiary)]">
                  暂未添加模型，请在下方填写 Model ID 或从接口拉取
                </div>
              ) : (
                editingDraft.profile.models.map((model) => {
                  const isTestingThis = testingModelId === model.id;
                  return (
                    <div
                      key={model.id}
                      className="flex items-center justify-between gap-2 px-4 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[13px] font-medium text-[var(--lg-text)]">
                          {model.modelId}
                        </div>
                        {model.label && (
                          <div className="truncate text-[11px] text-[var(--lg-text-tertiary)]">
                            {model.label}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          title="切换是否支持图片输入（拍题识图仅列出支持识图的模型）"
                          onClick={() => {
                            void haptics.selection();
                            updateDraftProfile((prev) => ({
                              ...prev,
                              models: prev.models.map((m) =>
                                m.id === model.id
                                  ? { ...m, supportsVision: !m.supportsVision }
                                  : m,
                              ),
                            }));
                          }}
                          className={`rounded-full px-2 py-1 text-[11px] font-semibold transition-colors ${
                            model.supportsVision
                              ? 'bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
                              : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-tertiary)]'
                          }`}
                        >
                          {model.supportsVision ? '识图' : '纯文本'}
                        </button>

                        <button
                          type="button"
                          disabled={testingModelId !== null}
                          onClick={() => void handleTestDraftModel(model)}
                          className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 text-[11px] font-medium text-[var(--lg-text)] active:opacity-70 disabled:opacity-45"
                        >
                          {isTestingThis ? (
                            <Loader2 className="h-3 w-3 animate-spin text-[var(--lg-accent)]" />
                          ) : (
                            <PlugZap className="h-3 w-3 text-[var(--lg-accent)]" />
                          )}
                          <span>测试</span>
                        </button>

                        <button
                          type="button"
                          disabled={isTestingThis}
                          aria-label={`移除模型 ${model.modelId}`}
                          onClick={() => {
                            if (isTestingThis) return;
                            void haptics.impactLight();
                            if (isNativeIOSPlatform()) {
                              void presentNativeAlert({
                                title: '移除模型',
                                message: `确定从当前供应商移除模型「${model.modelId}」吗？`,
                                actions: [
                                  { id: 'cancel', title: '取消', style: 'cancel' },
                                  { id: 'delete', title: '移除', style: 'destructive' },
                                ],
                              }).then((actionId) => {
                                if (actionId === 'delete') {
                                  updateDraftProfile((prev) => ({
                                    ...prev,
                                    models: prev.models.filter((m) => m.id !== model.id),
                                  }));
                                }
                              });
                              return;
                            }
                            updateDraftProfile((prev) => ({
                              ...prev,
                              models: prev.models.filter((m) => m.id !== model.id),
                            }));
                          }}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--lg-text-tertiary)] active:bg-[var(--lg-red-soft)] active:text-[var(--lg-red)] disabled:opacity-35"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}

              {/* 手动新增单个模型 */}
              <div className="space-y-2.5 p-3.5">
                <div className="grid grid-cols-1 gap-2">
                  <input
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={newModelId}
                    onChange={(e) => setNewModelId(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddManualModel();
                      }
                    }}
                    placeholder="输入 Model ID，如 qwen3.8-flash、deepseek-reasoner"
                    className="lg-input px-3 py-2 text-[13px]"
                  />
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      autoComplete="off"
                      value={newModelLabel}
                      onChange={(e) => setNewModelLabel(e.target.value)}
                      placeholder="可选备注别名"
                      className="lg-input min-w-0 flex-1 px-3 py-2 text-[13px]"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        void haptics.selection();
                        setNewModelVision((v) => !v);
                      }}
                      className={`h-9 shrink-0 rounded-xl border px-2.5 text-[12px] font-semibold transition-colors ${
                        newModelVision
                          ? 'border-[var(--lg-accent-border)] bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
                          : 'border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)]'
                      }`}
                    >
                      {newModelVision ? '支持识图' : '纯文本'}
                    </button>
                    <button
                      type="button"
                      disabled={!newModelId.trim()}
                      onClick={handleAddManualModel}
                      className="lg-pill-btn h-9 shrink-0 px-3 text-[12px] font-semibold text-[var(--lg-accent)] disabled:opacity-40"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>添加</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* 接口拉取结果勾选面板 */}
            {fetchedModelIds && (
              <div className="lg-inset-group space-y-2.5 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-[var(--lg-text)]">
                    勾选要添加的模型（共 {fetchedModelIds.length} 个）
                  </span>
                  <button
                    type="button"
                    onClick={() => setFetchedModelIds(null)}
                    className="rounded-full p-1 text-[var(--lg-text-tertiary)]"
                    aria-label="关闭模型勾选列表"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-tertiary)]" />
                  <input
                    type="text"
                    value={fetchedFilter}
                    onChange={(e) => setFetchedFilter(e.target.value)}
                    placeholder="筛选模型名称，如 qwen / gemini / deepseek"
                    className="lg-input py-2 pl-8 pr-3 text-[13px]"
                  />
                </div>

                <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
                  {filteredFetchedModels.map((id) => {
                    const checked = selectedFetchedIds.includes(id);
                    const alreadyAdded = editingDraft.profile.models.some(
                      (m) => m.modelId.toLowerCase() === id.toLowerCase(),
                    );
                    return (
                      <button
                        key={id}
                        type="button"
                        disabled={alreadyAdded}
                        onClick={() => {
                          setSelectedFetchedIds((prev) =>
                            prev.includes(id)
                              ? prev.filter((item) => item !== id)
                              : [...prev, id],
                          );
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] transition-colors active:bg-[var(--lg-surface-secondary)] disabled:opacity-45"
                      >
                        <span className="truncate font-mono text-[var(--lg-text)]">
                          {id}
                        </span>
                        {alreadyAdded ? (
                          <span className="shrink-0 text-[11px] text-[var(--lg-text-tertiary)]">
                            已添加
                          </span>
                        ) : (
                          <span
                            className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                              checked
                                ? 'border-[var(--lg-accent)] bg-[var(--lg-accent)] text-white'
                                : 'border-[var(--lg-separator)]'
                            }`}
                          >
                            {checked && <Check className="h-3 w-3" strokeWidth={3} />}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  disabled={selectedFetchedIds.length === 0}
                  onClick={handleAddSelectedFetchedModels}
                  className="lg-primary-pill min-h-[38px] w-full text-[13px] font-semibold disabled:opacity-45"
                >
                  添加所选模型 ({selectedFetchedIds.length})
                </button>
              </div>
            )}

            <NoticeBanner notice={editorNotice} />
          </section>

          {/* 底部保存与删除 */}
          <section className="space-y-2.5 pt-1">
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveDraftProvider}
              className="lg-primary-pill min-h-[44px] w-full px-4 text-[15px] font-semibold"
            >
              {saving ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Save className="h-4 w-4" />
              )}
              <span>保存供应商</span>
            </button>

            {!editingDraft.isNew && (
              <div className="lg-inset-group overflow-hidden">
                {confirmDeleteOpen ? (
                  <div className="space-y-2.5 p-3.5">
                    <p className="text-[13px] leading-relaxed text-[var(--lg-red)]">
                      确定删除供应商「{editingDraft.profile.name}
                      」及其全部模型吗？若当前正在使用，将自动回退到其余可用模型。
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => setConfirmDeleteOpen(false)}
                        className="lg-pill-btn min-h-[38px] text-[13px] font-medium disabled:opacity-45"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={handleDeleteDraftProvider}
                        className="inline-flex min-h-[38px] items-center justify-center rounded-full bg-[var(--lg-red)] text-[13px] font-semibold text-white active:opacity-85 disabled:opacity-45"
                      >
                        确认删除
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      if (isNativeIOSPlatform()) {
                        void presentNativeAlert({
                          title: '删除供应商',
                          message: `确定删除供应商「${editingDraft.profile.name}」及其全部模型吗？若当前正在使用，将自动回退到其余可用模型。`,
                          actions: [
                            { id: 'cancel', title: '取消', style: 'cancel' },
                            { id: 'delete', title: '删除', style: 'destructive' },
                          ],
                        }).then((actionId) => {
                          if (actionId === 'delete') {
                            handleDeleteDraftProvider();
                          }
                        });
                        return;
                      }
                      setConfirmDeleteOpen(true);
                    }}
                    className="flex min-h-[46px] w-full items-center justify-center gap-1.5 text-[14px] font-medium text-[var(--lg-red)] active:bg-[var(--lg-red-soft)] disabled:opacity-45"
                  >
                    <Trash2 className="h-4 w-4" />
                    <span>删除此供应商</span>
                  </button>
                )}
              </div>
            )}
          </section>
        </SubpageShell>
      )}

      {/* 三级编辑器未保存更改退出确认弹窗 */}
      {editingDraft &&
        confirmDiscardOpen &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="provider-discard-dialog-title"
            className="fixed inset-0 z-[95] flex items-center justify-center bg-black/45 px-6 backdrop-blur-[2px]"
            onClick={() => setConfirmDiscardOpen(false)}
          >
            <div
              className="w-full max-w-xs overflow-hidden rounded-[22px] border border-[var(--lg-card-border)] bg-[var(--lg-surface)] shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="space-y-2 px-5 pb-4 pt-5 text-center">
                <h3
                  id="provider-discard-dialog-title"
                  className="text-[16px] font-semibold text-[var(--lg-text)]"
                >
                  放弃未保存的更改？
                </h3>
                <p className="text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
                  当前供应商配置尚未保存，直接返回将丢失本次修改。
                </p>
              </div>
              <div className="grid grid-cols-2 border-t border-[var(--lg-separator)]">
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setConfirmDiscardOpen(false);
                  }}
                  className="min-h-[46px] border-r border-[var(--lg-separator)] text-[15px] font-medium text-[var(--lg-accent)] active:bg-[var(--lg-surface-secondary)]"
                >
                  继续编辑
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void haptics.notifyWarning();
                    forceCloseEditor();
                  }}
                  className="min-h-[46px] text-[15px] font-semibold text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]"
                >
                  放弃修改
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
