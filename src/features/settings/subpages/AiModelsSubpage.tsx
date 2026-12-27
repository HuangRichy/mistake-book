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
import type { NativeTopBarItem } from 'native-ios-kit';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
import { PlatformSwitch } from '../../../components/PlatformSwitch';
import { useI18n, type TranslationKey } from '../../../i18n';
import {
  GEMMA4_MODEL_CATALOG,
  type ActiveModelBindings,
  type ModelProviderProfile,
  type SavedModelItem,
} from '../../../types/schema';
import { hasNativeSecretVault } from '../../../services/security/secureSecretStore';
import { useBackHandler } from '../../../utils/androidBack';
import { haptics } from '../../../utils/haptics';
import { generateLocalId } from '../../../utils/id';
import { hasNativeShellChrome, presentNativeAlert } from '../../../utils/nativeIOSKit';
import { useHideNativeTabBar } from '../../../utils/nativeTabBar';
import { useIsAndroidM3 } from '../../../utils/platform';
import { useIsTabActive } from '../../../utils/tabActive';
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
  nameKey: TranslationKey;
  subtitleKey: TranslationKey;
  protocol: 'openai' | 'gemini';
  baseUrl: string;
  models: Array<{ modelId: string; label?: string; supportsVision: boolean }>;
}

const PROVIDER_PRESETS: ProviderPresetTemplate[] = [
  {
    id: 'dashscope',
    nameKey: 'aiModels.preset.aliyun',
    subtitleKey: 'aiModels.preset.dashscopeSub',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [
      { modelId: 'qwen3.8-flash', supportsVision: true },
      { modelId: 'qwen3.8-omni-flash', supportsVision: true },
    ],
  },
  {
    id: 'deepseek',
    nameKey: 'aiModels.preset.deepseek',
    subtitleKey: 'aiModels.preset.deepseekSub',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    models: [
      { modelId: 'deepseek-reasoner', label: 'DeepSeek R1', supportsVision: false },
      { modelId: 'deepseek-chat', label: 'DeepSeek V3', supportsVision: false },
    ],
  },
  {
    id: 'gemini',
    nameKey: 'aiModels.preset.gemini',
    subtitleKey: 'aiModels.preset.geminiSub',
    protocol: 'gemini',
    baseUrl: DEFAULT_GEMINI_BASE_URL,
    models: [
      { modelId: 'gemini-helium', supportsVision: true },
      { modelId: 'gemini-2.5-pro', supportsVision: true },
    ],
  },
  {
    id: 'zhipu',
    nameKey: 'aiModels.preset.zhipu',
    subtitleKey: 'aiModels.preset.zhipuSub',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: [{ modelId: 'glm-4.6v-flash', supportsVision: true }],
  },
  {
    id: 'kimi',
    nameKey: 'aiModels.preset.kimi',
    subtitleKey: 'aiModels.preset.kimiSub',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: [{ modelId: 'moonshot-v1-8k-vision-preview', supportsVision: true }],
  },
  {
    id: 'minimax',
    nameKey: 'aiModels.preset.minimax',
    subtitleKey: 'aiModels.preset.minimaxSub',
    protocol: 'openai',
    baseUrl: 'https://api.minimaxi.com/v1',
    models: [{ modelId: 'MiniMax-Text-01', supportsVision: true }],
  },
  {
    id: 'openrouter',
    nameKey: 'aiModels.preset.openrouter',
    subtitleKey: 'aiModels.preset.openrouterSub',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [{ modelId: 'google/gemini-helium', supportsVision: true }],
  },
  {
    id: 'custom_openai',
    nameKey: 'aiModels.preset.customOpenai',
    subtitleKey: 'aiModels.preset.customOpenaiSub',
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
  const { t } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const isTabActive = useIsTabActive();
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
      if (hasNativeShellChrome()) {
        void presentNativeAlert({
          title: t('aiModels.discardTitle'),
          message: t('aiModels.discardDesc'),
          actions: [
            { id: 'cancel', title: t('common.continueEdit'), style: 'cancel' },
            { id: 'discard', title: t('aiModels.discardBtnIOS'), style: 'destructive' },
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
  }, [isDraftDirty, forceCloseEditor, t]);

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
      name: t(preset.nameKey),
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
    onUpdateRegistry(providers, nextBindings, t('aiModels.noticeCaptureSwitchedSimple'));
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
        t('aiModels.noticeAnalysisFollow'),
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
      t('aiModels.noticeAnalysisSwitched', {
        name: model?.modelId ?? t('aiModels.specifiedModelFallback'),
      }),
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
      nextVal
        ? t('aiModels.noticeIncludeImagesOn')
        : t('aiModels.noticeIncludeImagesOff'),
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
      setEditorNotice({
        type: 'info',
        text: t('aiModels.noticeModelExists', { id: trimmedId }),
      });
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
        text: t('aiModels.noticeModelsBatchAdded', { count: additions.length }),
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
          text: t('aiModels.noticeTestFailedNotOverwritten', { message: res.message }),
        });
      }
    } catch (err) {
      if (draftSessionRef.current !== sessionId || controller.signal.aborted) {
        return;
      }
      void haptics.notifyWarning();
      setEditorNotice({
        type: 'error',
        text: err instanceof Error ? err.message : t('aiModels.noticeTestErrorGeneric'),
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
      setEditorNotice({ type: 'error', text: t('aiModels.noticeNameRequired') });
      return;
    }
    if (!baseUrl) {
      setEditorNotice({ type: 'error', text: t('aiModels.noticeUrlEmpty') });
      return;
    }
    if (profile.models.length === 0) {
      setEditorNotice({ type: 'error', text: t('aiModels.noticeModelsRequired') });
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
      t('aiModels.noticeProviderSaved', { name: cleaned.name }),
    );
    forceCloseEditor();
  };

  const handleDeleteDraftProvider = () => {
    if (!editingDraft || editingDraft.isNew || !configLoaded || saving) return;
    const targetId = editingDraft.profile.id;
    const targetName = editingDraft.profile.name.trim() || t('aiModels.unnamedProvider');
    const nextProviders = providers.filter((p) => p.id !== targetId);
    const nextBindings = syncIncludeImagesWithEffectiveAnalysis(
      nextProviders,
      bindings,
    );
    void haptics.notifyWarning();
    onUpdateRegistry(
      nextProviders,
      nextBindings,
      t('aiModels.noticeProviderDeleted', { name: targetName }),
    );
    forceCloseEditor();
  };

  const saveDraftProviderRef = useRef(handleSaveDraftProvider);
  saveDraftProviderRef.current = handleSaveDraftProvider;

  const editorNativeRightItems = useMemo<NativeTopBarItem[]>(
    () => [
      {
        id: 'save',
        title: t('common.save'),
        role: 'primary',
        disabled: saving,
        loading: saving,
      },
    ],
    [saving, t],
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
      <SubpageShell title={t('aiModels.title')} onBack={onBack}>
        {/* 分组 1：使用中（1-Tap 极速切换） */}
        <section>
          <div className="lg-group-header flex items-center justify-between gap-2">
            <h3>{t('aiModels.inUseHeader')}</h3>
            <span className="lg-meta shrink-0">{t('aiModels.keysLocalOnly')}</span>
          </div>

          <div className="lg-inset-group">
            {/* 拍题识图模型选择器 */}
            <div className="lg-list-row justify-between gap-3 py-3">
              <div className="min-w-0 shrink-0">
                <div className="text-[16px] text-[var(--lg-text)]">
                  {t('aiModels.captureModel')}
                </div>
                {activeCaptureProvider && !activeCaptureProvider.apiKey.trim() && (
                  <p className="mt-0.5 text-[12px] text-[var(--lg-orange)]">
                    {t('aiModels.noApiKeyWarning')}
                  </p>
                )}
              </div>

              {visionProviders.length === 0 ? (
                <span className="lg-row-value">{t('aiModels.addVisionFirst')}</span>
              ) : (
                <select
                  aria-label={t('aiModels.captureModelAria')}
                  disabled={!configLoaded || saving}
                  value={captureSelectValue}
                  onChange={(e) => handleSelectCaptureModel(e.target.value)}
                  className="max-w-[205px] truncate rounded-lg bg-transparent py-1 pr-1 text-right text-[15px] font-medium text-[var(--lg-accent)] focus:outline-none disabled:opacity-45"
                >
                  <option value="" disabled>
                    {t('aiModels.selectCapturePlaceholder')}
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
            <div className="lg-list-row justify-between gap-3 py-3">
              <span className="shrink-0 text-[16px] text-[var(--lg-text)]">
                {t('aiModels.analysisModel')}
              </span>

              <select
                aria-label={t('aiModels.analysisModelAria')}
                disabled={!configLoaded || saving}
                value={analysisSelectValue}
                onChange={(e) => handleSelectAnalysisModel(e.target.value)}
                className="max-w-[205px] truncate rounded-lg bg-transparent py-1 pr-1 text-right text-[15px] font-medium text-[var(--lg-accent)] focus:outline-none disabled:opacity-45"
              >
                <option value={FOLLOW_CAPTURE_VALUE}>{t('aiModels.followCapture')}</option>
                {allProvidersWithModels.map((provider) => (
                  <optgroup key={provider.id} label={provider.name}>
                    {provider.models.map((m) => (
                      <option
                        key={m.id}
                        value={encodeRef(provider.id, m.id)}
                      >
                        {formatModelDisplay(m)}
                        {!m.supportsVision ? t('aiModels.textOnlySuffix') : ''}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>

            {/* 附带题目图片开关 */}
            <div className="lg-list-row justify-between gap-3 py-3">
              <span className="lg-row-title">{t('aiModels.includeImages')}</span>
              <PlatformSwitch
                checked={bindings.analysisIncludeImages}
                disabled={!configLoaded || saving}
                ariaLabel={t('aiModels.includeImages')}
                onChange={handleToggleIncludeImages}
              />
            </div>
          </div>

          <p className="lg-group-footer">
            {activeAnalysisModel && !activeAnalysisModel.model.supportsVision
              ? t('aiModels.includeImagesFooterTextOnly')
              : t('aiModels.includeImagesFooterVision')}
          </p>

          {notice && (
            <div className="mt-3">
              <NoticeBanner notice={notice} />
            </div>
          )}
        </section>

        {/* 分组 2：供应商列表 + 快速新增 */}
        <section>
          <div className="lg-group-header flex items-center justify-between gap-2">
            <h3>{t('aiModels.providersHeader')}</h3>
            <span className="lg-meta shrink-0 tabular-nums">
              {t('aiModels.providersCount', { count: providers.length })}
            </span>
          </div>

          <div className="lg-inset-group">
            {providers.length === 0 ? (
              <div className="px-4 py-6 text-center">
                <p className="text-[15px] font-medium text-[var(--lg-text)]">
                  {t('aiModels.providersEmptyTitle')}
                </p>
                <p className="mt-1 text-[13px] text-[var(--lg-text-secondary)]">
                  {t('aiModels.providersEmptyDesc')}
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
                    className="lg-list-row min-h-[58px] py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[16px] text-[var(--lg-text)]">
                          {provider.name}
                        </span>
                        {usedForCapture && (
                          <span className="lg-tag" data-tone="accent">
                            {t('aiModels.tagVision')}
                          </span>
                        )}
                        {usedForAnalysis && (
                          <span className="lg-tag" data-tone="green">
                            {t('aiModels.tagAnalysis')}
                          </span>
                        )}
                      </div>
                      <div className="lg-meta mt-0.5 truncate">
                        {t('aiModels.providerMeta', {
                          count: provider.models.length,
                          protocol: provider.protocol === 'gemini' ? 'Gemini' : 'OpenAI',
                        })}{' '}
                        ·{' '}
                        <span
                          className={
                            hasKey
                              ? 'text-[var(--lg-green)]'
                              : 'text-[var(--lg-orange)]'
                          }
                        >
                          {hasKey ? t('aiModels.keyConfigured') : t('aiModels.keyMissing')}
                        </span>
                      </div>
                    </div>

                    <ChevronRight
                      aria-hidden="true"
                      className="lg-row-chevron -mr-1 h-[18px] w-[18px]"
                      strokeWidth={2.2}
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
              className="lg-list-row justify-center text-[16px] font-medium text-[var(--lg-accent)]"
            >
              <Plus className="h-4 w-4" strokeWidth={2.4} />
              <span>
                {presetPickerOpen
                  ? t('aiModels.collapsePresets')
                  : t('aiModels.addProvider')}
              </span>
            </button>
          </div>

          {/* 1-Tap 供应商模板快捷面板 */}
          {presetPickerOpen && (
            <div className="lg-inset-group mt-3 space-y-3 p-4">
              <div className="flex items-center justify-between">
                <span className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                  {t('aiModels.choosePreset')}
                </span>
                <button
                  type="button"
                  onClick={() => setPresetPickerOpen(false)}
                  aria-label={t('aiModels.closePresetsAria')}
                  className="lg-icon-btn h-7 w-7"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => openNewProviderFromPreset(preset)}
                    className="flex min-h-[56px] flex-col justify-center rounded-[12px] bg-[var(--lg-surface-secondary)] px-3 py-2.5 text-left transition-transform active:scale-[0.98]"
                  >
                    <span className="truncate text-[14px] font-semibold text-[var(--lg-text)]">
                      {t(preset.nameKey)}
                    </span>
                    <span className="mt-0.5 truncate text-[12px] text-[var(--lg-text-secondary)]">
                      {t(preset.subtitleKey)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <p className="lg-group-footer">
            {hasNativeSecretVault() ? `${t('security.vaultStoredNote')} ` : ''}
            {t('aiModels.privacyNote')}
          </p>
        </section>

        {/* 端侧 Gemma 4 多模态模型规格参考 */}
        <section>
          <h3 className="lg-group-header">{t('aiModels.gemma4CatalogTitle')}</h3>
          <div className="lg-inset-group">
            {GEMMA4_MODEL_CATALOG.map((spec) => (
              <div key={spec.id} className="lg-list-row justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-[14px] font-medium text-[var(--lg-text)]">
                    {spec.name}
                  </div>
                  <div className="text-[12px] text-[var(--lg-text-secondary)]">
                    {spec.activeParameterLabel
                      ? `${spec.parameterLabel} (${spec.activeParameterLabel})`
                      : spec.parameterLabel}
                  </div>
                </div>
                <span className="shrink-0 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-0.5 font-mono text-[12px] tabular-nums text-[var(--lg-text-secondary)]">
                  {spec.contextLabel}
                </span>
              </div>
            ))}
          </div>
          <p className="lg-group-footer">{t('aiModels.gemma4CatalogDesc')}</p>
        </section>
      </SubpageShell>

      {/* ==================== 三级子页：编辑/新增供应商 ==================== */}
      {editingDraft && (
        <SubpageShell
          title={
            editingDraft.isNew
              ? t('aiModels.editorNewTitle')
              : editingDraft.profile.name.trim() || t('aiModels.editorEditTitle')
          }
          backLabel={t('aiModels.title')}
          zIndexClass={isAndroidM3 ? 'z-[38]' : 'z-[32]'}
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
              className="inline-flex min-h-[44px] items-center rounded-full px-2 text-[16px] font-semibold text-[var(--lg-accent)] active:opacity-60 disabled:opacity-40"
            >
              {t('common.save')}
            </button>
          }
        >
          {/* 供应商基本信息 */}
          <section>
            <h3 className="lg-group-header">{t('aiModels.connectionHeader')}</h3>
            <div className="lg-inset-group">
              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <label
                  htmlFor="provider-name"
                  className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                >
                  {t('aiModels.providerName')}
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
                  placeholder={t('aiModels.providerNamePlaceholder')}
                  className="lg-input h-10 px-3 text-[15px]"
                />
              </div>

              <div className="lg-list-row flex-col items-stretch gap-2 py-3">
                <span className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                  {t('aiModels.protocol')}
                </span>
                <LiquidSegmented<'openai' | 'gemini'>
                  ariaLabel={t('aiModels.protocol')}
                  size="sm"
                  value={editingDraft.profile.protocol}
                  onChange={handleDraftProtocolChange}
                  options={[
                    { value: 'openai', label: 'OpenAI Compatible' },
                    { value: 'gemini', label: 'Gemini Native' },
                  ]}
                />
              </div>

              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <label
                  htmlFor="provider-base-url"
                  className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                >
                  {t('aiModels.baseUrl')}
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
                  className="lg-input h-10 px-3 text-[15px]"
                />
              </div>

              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <label
                  htmlFor="provider-api-key"
                  className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                >
                  {t('aiModels.apiKey')}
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
                    className="lg-input h-10 pl-3 pr-10 text-[15px]"
                  />
                  <button
                    type="button"
                    aria-label={
                      showDraftKey ? t('aiModels.hideApiKey') : t('aiModels.showApiKey')
                    }
                    onClick={() => {
                      void haptics.selection();
                      setShowDraftKey((v) => !v);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)]"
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
          <section>
            <div className="lg-group-header flex items-center justify-between gap-2">
              <h3 className="tabular-nums">
                {t('aiModels.modelsHeader', {
                  count: editingDraft.profile.models.length,
                })}
              </h3>
              <button
                type="button"
                disabled={fetchingModels}
                onClick={() => void handleFetchModels()}
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[13px] font-medium text-[var(--lg-accent)] active:opacity-65 disabled:opacity-45"
              >
                {fetchingModels ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span>{t('aiModels.fetchModels')}</span>
              </button>
            </div>

            <div className="lg-inset-group">
              {editingDraft.profile.models.length === 0 ? (
                <div className="px-4 py-5 text-center text-[13px] text-[var(--lg-text-secondary)]">
                  {t('aiModels.modelsEmpty')}
                </div>
              ) : (
                editingDraft.profile.models.map((model) => {
                  const isTestingThis = testingModelId === model.id;
                  return (
                    <div
                      key={model.id}
                      className="lg-list-row justify-between gap-2 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[13px] font-medium text-[var(--lg-text)]">
                          {model.modelId}
                        </div>
                        {model.label && (
                          <div className="lg-meta truncate">{model.label}</div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          aria-pressed={model.supportsVision}
                          title={t('aiModels.visionToggleTitle')}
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
                          data-tone={model.supportsVision ? 'accent' : undefined}
                          className="lg-tag min-h-[44px] rounded-full px-3 text-[11px] active:scale-95"
                        >
                          {model.supportsVision
                            ? t('aiModels.tagVision')
                            : t('aiModels.tagTextOnly')}
                        </button>

                        <button
                          type="button"
                          disabled={testingModelId !== null}
                          onClick={() => void handleTestDraftModel(model)}
                          className="lg-pill-btn min-h-[44px] px-3 text-[12px] font-medium"
                        >
                          {isTestingThis ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--lg-accent)]" />
                          ) : (
                            <PlugZap className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                          )}
                          <span>{t('aiModels.testBtn')}</span>
                        </button>

                        <button
                          type="button"
                          disabled={isTestingThis}
                          aria-label={t('aiModels.removeModelAria', { id: model.modelId })}
                          onClick={() => {
                            if (isTestingThis) return;
                            void haptics.impactLight();
                            if (hasNativeShellChrome()) {
                              void presentNativeAlert({
                                title: t('aiModels.removeModelTitle'),
                                message: t('aiModels.removeModelMessage', {
                                  id: model.modelId,
                                }),
                                actions: [
                                  { id: 'cancel', title: t('common.cancel'), style: 'cancel' },
                                  {
                                    id: 'delete',
                                    title: t('aiModels.removeBtn'),
                                    style: 'destructive',
                                  },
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
                          className="lg-icon-btn min-h-[44px] min-w-[44px] bg-transparent text-[var(--lg-text-tertiary)] active:bg-[var(--lg-red-soft)] active:text-[var(--lg-red)]"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}

              {/* 手动新增单个模型 */}
              <div className="lg-list-row flex-col items-stretch gap-2 py-3.5">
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
                  placeholder={t('aiModels.modelIdPlaceholder')}
                  className="lg-input h-10 px-3 text-[14px]"
                />
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    autoComplete="off"
                    value={newModelLabel}
                    onChange={(e) => setNewModelLabel(e.target.value)}
                    placeholder={t('aiModels.modelAliasPlaceholder')}
                    className="lg-input h-10 min-w-0 flex-1 px-3 text-[14px]"
                  />
                  <button
                    type="button"
                    aria-pressed={newModelVision}
                    onClick={() => {
                      void haptics.selection();
                      setNewModelVision((v) => !v);
                    }}
                    className={`min-h-[44px] shrink-0 rounded-[10px] px-3 text-[12px] font-semibold transition-colors ${
                      newModelVision
                        ? 'bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
                        : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)]'
                    }`}
                  >
                    {newModelVision
                      ? t('aiModels.supportsVision')
                      : t('aiModels.tagTextOnly')}
                  </button>
                  <button
                    type="button"
                    disabled={!newModelId.trim()}
                    onClick={handleAddManualModel}
                    className="lg-pill-btn min-h-[44px] shrink-0 px-3 text-[13px] font-medium text-[var(--lg-accent)]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{t('common.add')}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* 接口拉取结果勾选面板 */}
            {fetchedModelIds && (
              <div className="lg-inset-group mt-3 space-y-3 p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-semibold tabular-nums text-[var(--lg-text)]">
                    {t('aiModels.fetchedHeader', { count: fetchedModelIds.length })}
                  </span>
                  <button
                    type="button"
                    onClick={() => setFetchedModelIds(null)}
                    className="lg-icon-btn min-h-[44px] min-w-[44px]"
                    aria-label={t('aiModels.closeFetchedAria')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="lg-search">
                  <Search className="h-4 w-4 shrink-0 text-[var(--lg-text-secondary)]" />
                  <input
                    type="text"
                    value={fetchedFilter}
                    onChange={(e) => setFetchedFilter(e.target.value)}
                    placeholder={t('aiModels.filterModelsPlaceholder')}
                  />
                </div>

                <div className="max-h-52 space-y-0.5 overflow-y-auto pr-0.5">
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
                        className="flex min-h-[40px] w-full items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 text-left text-[13px] transition-colors active:bg-[var(--lg-surface-secondary)] disabled:opacity-45"
                      >
                        <span className="truncate font-mono text-[var(--lg-text)]">
                          {id}
                        </span>
                        {alreadyAdded ? (
                          <span className="lg-meta shrink-0">
                            {t('aiModels.alreadyAdded')}
                          </span>
                        ) : (
                          <span
                            data-checked={checked}
                            className="lg-check h-5 w-5"
                          >
                            <Check className="h-3 w-3" strokeWidth={2.75} />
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
                  className="lg-primary-pill min-h-[44px] w-full text-[14px] font-semibold tabular-nums"
                >
                  {t('aiModels.addSelectedModels', { count: selectedFetchedIds.length })}
                </button>
              </div>
            )}

            {editorNotice && (
              <div className="mt-3">
                <NoticeBanner notice={editorNotice} />
              </div>
            )}
          </section>

          {/* 底部保存与删除 */}
          <section className="space-y-3 pt-1">
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveDraftProvider}
              className="lg-primary-pill min-h-[48px] w-full px-4 text-[16px] font-semibold"
            >
              {saving ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Save className="h-4 w-4" />
              )}
              <span>{t('aiModels.saveProvider')}</span>
            </button>

            {!editingDraft.isNew && (
              <div className="lg-inset-group overflow-hidden">
                {confirmDeleteOpen ? (
                  <div className="space-y-3 p-4">
                    <div className="lg-banner" data-tone="error" role="alert">
                      <span className="min-w-0 flex-1 leading-relaxed">
                        {t('aiModels.deleteProviderConfirm', {
                          name: editingDraft.profile.name,
                        })}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => setConfirmDeleteOpen(false)}
                        className="lg-pill-btn min-h-[42px] text-[14px] font-medium"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={handleDeleteDraftProvider}
                        className="inline-flex min-h-[42px] items-center justify-center rounded-full bg-[var(--lg-red-fill)] text-[14px] font-semibold text-white active:opacity-85 disabled:opacity-45"
                      >
                        {t('common.confirmDelete')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      if (hasNativeShellChrome()) {
                        void presentNativeAlert({
                          title: t('aiModels.deleteProviderTitle'),
                          message: t('aiModels.deleteProviderConfirmIOS', {
                            name: editingDraft.profile.name,
                          }),
                          actions: [
                            { id: 'cancel', title: t('common.cancel'), style: 'cancel' },
                            { id: 'delete', title: t('common.delete'), style: 'destructive' },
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
                    className="lg-list-row justify-center text-[16px] font-medium text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]"
                  >
                    <Trash2 className="h-4 w-4" />
                    <span>{t('aiModels.deleteProviderBtn')}</span>
                  </button>
                )}
              </div>
            )}
          </section>
        </SubpageShell>
      )}

      {/* 三级编辑器未保存更改退出确认弹窗 */}
      {isTabActive &&
        editingDraft &&
        confirmDiscardOpen &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="provider-discard-dialog-title"
            className={`lg-animate-backdrop fixed inset-0 z-[95] flex items-center justify-center px-6 ${
              isAndroidM3 ? 'bg-[var(--md-sys-color-scrim)]' : 'bg-black/45 backdrop-blur-[3px]'
            }`}
            onClick={() => setConfirmDiscardOpen(false)}
          >
            {isAndroidM3 ? (
              <div
                className="lg-popover w-full max-w-[328px] overflow-hidden p-6"
                onClick={(e) => e.stopPropagation()}
              >
                <h3
                  id="provider-discard-dialog-title"
                  className="text-[22px] font-medium leading-7 text-[var(--md-sys-color-on-surface)]"
                >
                  {t('aiModels.discardTitle')}
                </h3>
                <p className="mt-3 text-[14px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
                  {t('aiModels.discardDesc')}
                </p>
                <div className="mt-6 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      void haptics.impactLight();
                      setConfirmDiscardOpen(false);
                    }}
                    className="m3-btn-text"
                  >
                    {t('common.continueEdit')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void haptics.notifyWarning();
                      forceCloseEditor();
                    }}
                    data-tone="error"
                    className="m3-btn-text font-semibold"
                  >
                    {t('common.discard')}
                  </button>
                </div>
              </div>
            ) : (
              <div
                className="lg-popover w-full max-w-[300px] overflow-hidden"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="space-y-2 px-5 pb-4 pt-5 text-center">
                  <h3
                    id="provider-discard-dialog-title"
                    className="text-[17px] font-semibold text-[var(--lg-text)]"
                  >
                    {t('aiModels.discardTitle')}
                  </h3>
                  <p className="text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
                    {t('aiModels.discardDesc')}
                  </p>
                </div>
                <div className="grid grid-cols-2 border-t border-[var(--lg-separator)]">
                  <button
                    type="button"
                    onClick={() => {
                      void haptics.impactLight();
                      setConfirmDiscardOpen(false);
                    }}
                    className="min-h-[48px] border-r border-[var(--lg-separator)] text-[16px] font-medium text-[var(--lg-accent)] active:bg-[var(--lg-surface-secondary)]"
                  >
                    {t('common.continueEdit')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void haptics.notifyWarning();
                      forceCloseEditor();
                    }}
                    className="min-h-[48px] text-[16px] font-semibold text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]"
                  >
                    {t('common.discard')}
                  </button>
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
