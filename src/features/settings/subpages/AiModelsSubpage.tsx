import { useState } from 'react';
import { Eye, EyeOff, Loader2, PlugZap, Save } from 'lucide-react';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
import type { AnalysisModelConfig, VlmConfig } from '../../../types/schema';
import { haptics } from '../../../utils/haptics';
import {
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  NoticeBanner,
  SubpageShell,
  type StatusNotice,
} from './shared';

interface AiModelsSubpageProps {
  configLoaded: boolean;
  vlmConfig: VlmConfig;
  persistedVlmConfig: VlmConfig;
  onChangeVlmConfig: (updater: (prev: VlmConfig) => VlmConfig) => void;
  onChangeVlmProvider: (nextProvider: VlmConfig['provider']) => void;
  onSaveVlm: () => void;
  onTestVlm: () => void;
  vlmSaving: boolean;
  vlmTesting: boolean;
  vlmNotice: StatusNotice | null;

  analysisConfig: AnalysisModelConfig;
  analysisDirty: boolean;
  onChangeAnalysisConfig: (
    updater: (prev: AnalysisModelConfig) => AnalysisModelConfig,
  ) => void;
  onChangeAnalysisMode: (nextMode: AnalysisModelConfig['mode']) => void;
  onChangeAnalysisProvider: (
    nextProvider: AnalysisModelConfig['provider'],
  ) => void;
  onToggleAnalysisIncludeImages: (nextVal: boolean) => void;
  onSaveAnalysis: () => void;
  onTestAnalysis: () => void;
  analysisSaving: boolean;
  analysisTesting: boolean;
  analysisNotice: StatusNotice | null;
  onBack: () => void;
}

export function AiModelsSubpage({
  configLoaded,
  vlmConfig,
  persistedVlmConfig,
  onChangeVlmConfig,
  onChangeVlmProvider,
  onSaveVlm,
  onTestVlm,
  vlmSaving,
  vlmTesting,
  vlmNotice,
  analysisConfig,
  analysisDirty,
  onChangeAnalysisConfig,
  onChangeAnalysisMode,
  onChangeAnalysisProvider,
  onToggleAnalysisIncludeImages,
  onSaveAnalysis,
  onTestAnalysis,
  analysisSaving,
  analysisTesting,
  analysisNotice,
  onBack,
}: AiModelsSubpageProps) {
  const [showVlmKey, setShowVlmKey] = useState(false);
  const [showAnalysisKey, setShowAnalysisKey] = useState(false);

  return (
    <SubpageShell title="AI 模型" onBack={onBack}>
      {/* 分组 1：拍题识图模型 */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-2">
          <h3 className="lg-section-label">拍题识图模型</h3>
          <span className="text-[11px] text-[var(--lg-text-tertiary)]">
            密钥仅存本机
          </span>
        </div>

        <div className="lg-inset-group space-y-3.5 p-4">
          <LiquidSegmented<VlmConfig['provider']>
            ariaLabel="AI 视觉模型供应商"
            size="sm"
            value={vlmConfig.provider}
            onChange={onChangeVlmProvider}
            options={[
              {
                value: 'openai',
                label: 'OpenAI Compatible',
                disabled: !configLoaded,
              },
              {
                value: 'gemini',
                label: 'Gemini Native',
                disabled: !configLoaded,
              },
            ]}
          />

          <div className="space-y-3">
            <div>
              <label
                htmlFor="vlm-base-url"
                className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
              >
                Base URL
              </label>
              <input
                id="vlm-base-url"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                disabled={!configLoaded}
                value={vlmConfig.baseUrl}
                onChange={(e) =>
                  onChangeVlmConfig((prev) => ({ ...prev, baseUrl: e.target.value }))
                }
                placeholder={
                  vlmConfig.provider === 'gemini'
                    ? DEFAULT_GEMINI_BASE_URL
                    : DEFAULT_OPENAI_BASE_URL
                }
                className="lg-input px-3 py-2.5 text-[14px]"
              />
            </div>

            <div>
              <label
                htmlFor="vlm-api-key"
                className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
              >
                API Key
              </label>
              <div className="relative">
                <input
                  id="vlm-api-key"
                  type={showVlmKey ? 'text' : 'password'}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={!configLoaded}
                  value={vlmConfig.apiKey}
                  onChange={(e) =>
                    onChangeVlmConfig((prev) => ({ ...prev, apiKey: e.target.value }))
                  }
                  placeholder={
                    vlmConfig.provider === 'gemini' ? 'AIzaSy...' : 'sk-...'
                  }
                  className="lg-input py-2.5 pl-3 pr-10 text-[14px]"
                />
                <button
                  type="button"
                  aria-label={showVlmKey ? '隐藏 API Key' : '显示 API Key'}
                  onClick={() => {
                    void haptics.selection();
                    setShowVlmKey((v) => !v);
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-tertiary)] active:bg-[var(--lg-surface-tertiary)]"
                >
                  {showVlmKey ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>

            <div>
              <label
                htmlFor="vlm-model"
                className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
              >
                Model Name
              </label>
              <input
                id="vlm-model"
                type="text"
                autoComplete="off"
                spellCheck={false}
                disabled={!configLoaded}
                value={vlmConfig.model}
                onChange={(e) =>
                  onChangeVlmConfig((prev) => ({ ...prev, model: e.target.value }))
                }
                placeholder={
                  vlmConfig.provider === 'gemini'
                    ? DEFAULT_GEMINI_MODEL
                    : DEFAULT_OPENAI_MODEL
                }
                className="lg-input px-3 py-2.5 text-[14px]"
              />
            </div>

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                disabled={!configLoaded || vlmSaving || vlmTesting}
                onClick={onSaveVlm}
                className="lg-primary-pill min-h-[42px] px-3 text-[14px] font-semibold"
              >
                {vlmSaving ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Save className="h-4 w-4" />
                )}
                <span>保存配置</span>
              </button>
              <button
                type="button"
                disabled={!configLoaded || vlmSaving || vlmTesting}
                onClick={onTestVlm}
                className="lg-pill-btn min-h-[42px] px-3 text-[14px] font-medium"
              >
                {vlmTesting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <PlugZap className="h-4 w-4 text-[var(--lg-accent)]" />
                )}
                <span>测试连通</span>
              </button>
            </div>

            <NoticeBanner notice={vlmNotice} />
          </div>
        </div>
      </section>

      {/* 分组 2：错题详解模型（扁平分隔，无卡片套娃） */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-2">
          <h3 className="lg-section-label">错题详解模型</h3>
          {analysisDirty && analysisConfig.mode === 'custom' && (
            <span className="text-[11px] font-medium text-[var(--lg-orange)]">
              有未保存更改
            </span>
          )}
        </div>

        <div className="lg-inset-group divide-y lg-inset-divider">
          <div className="p-4">
            <LiquidSegmented<AnalysisModelConfig['mode']>
              ariaLabel="AI 错题详解模型来源"
              size="sm"
              value={analysisConfig.mode}
              onChange={onChangeAnalysisMode}
              options={[
                {
                  value: 'reuse_vlm',
                  label: '复用识图模型',
                  disabled: !configLoaded,
                },
                {
                  value: 'custom',
                  label: '专用模型',
                  disabled: !configLoaded,
                },
              ]}
            />
          </div>

          {analysisConfig.mode === 'reuse_vlm' ? (
            <>
              <div className="flex items-center justify-between gap-3 px-4 py-3 text-[13px]">
                <span className="text-[var(--lg-text-secondary)]">已保存识图模型</span>
                <div className="min-w-0 text-right">
                  <div className="truncate font-mono text-[13px] font-medium text-[var(--lg-text)]">
                    {persistedVlmConfig.model.trim() || '未配置'}
                  </div>
                  <div className="text-[11px] text-[var(--lg-text-tertiary)]">
                    {persistedVlmConfig.provider === 'gemini'
                      ? 'Gemini Native'
                      : 'OpenAI Compatible'}
                    {' · '}
                    <span
                      className={
                        persistedVlmConfig.apiKey.trim()
                          ? 'text-[var(--lg-green)]'
                          : 'text-[var(--lg-orange)]'
                      }
                    >
                      {persistedVlmConfig.apiKey.trim()
                        ? '已配置密钥'
                        : '未保存 API Key'}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <div className="text-[14px] font-medium text-[var(--lg-text)]">
                    附带题目图片
                  </div>
                  <p className="mt-0.5 text-[12px] text-[var(--lg-text-tertiary)]">
                    生成详解时附带插图或裁剪图，便于解析几何与图表题
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  disabled={!configLoaded}
                  aria-checked={analysisConfig.includeImages}
                  aria-label="生成详解时附带题目图片"
                  onClick={() => {
                    void haptics.selection();
                    onToggleAnalysisIncludeImages(!analysisConfig.includeImages);
                  }}
                  className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-45 ${
                    analysisConfig.includeImages
                      ? 'bg-[var(--lg-accent)]'
                      : 'bg-[var(--lg-surface-tertiary)]'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                      analysisConfig.includeImages ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </>
          ) : (
            <div className="space-y-3 p-4">
              <LiquidSegmented<AnalysisModelConfig['provider']>
                ariaLabel="AI 详解模型供应商"
                size="sm"
                value={analysisConfig.provider}
                onChange={onChangeAnalysisProvider}
                options={[
                  {
                    value: 'openai',
                    label: 'OpenAI Compatible',
                    disabled: !configLoaded,
                  },
                  {
                    value: 'gemini',
                    label: 'Gemini Native',
                    disabled: !configLoaded,
                  },
                ]}
              />

              <div>
                <label
                  htmlFor="analysis-base-url"
                  className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  Base URL
                </label>
                <input
                  id="analysis-base-url"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={!configLoaded}
                  value={analysisConfig.baseUrl}
                  onChange={(e) =>
                    onChangeAnalysisConfig((prev) => ({
                      ...prev,
                      baseUrl: e.target.value,
                    }))
                  }
                  placeholder={
                    analysisConfig.provider === 'gemini'
                      ? DEFAULT_GEMINI_BASE_URL
                      : 'https://api.deepseek.com/v1'
                  }
                  className="lg-input px-3 py-2.5 text-[14px]"
                />
              </div>

              <div>
                <label
                  htmlFor="analysis-api-key"
                  className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  API Key
                </label>
                <div className="relative">
                  <input
                    id="analysis-api-key"
                    type={showAnalysisKey ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={!configLoaded}
                    value={analysisConfig.apiKey}
                    onChange={(e) =>
                      onChangeAnalysisConfig((prev) => ({
                        ...prev,
                        apiKey: e.target.value,
                      }))
                    }
                    placeholder={
                      analysisConfig.provider === 'gemini' ? 'AIzaSy...' : 'sk-...'
                    }
                    className="lg-input py-2.5 pl-3 pr-10 text-[14px]"
                  />
                  <button
                    type="button"
                    aria-label={
                      showAnalysisKey ? '隐藏详解模型 API Key' : '显示详解模型 API Key'
                    }
                    onClick={() => {
                      void haptics.selection();
                      setShowAnalysisKey((v) => !v);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-tertiary)] active:bg-[var(--lg-surface-tertiary)]"
                  >
                    {showAnalysisKey ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <div>
                <label
                  htmlFor="analysis-model"
                  className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  Model Name
                </label>
                <input
                  id="analysis-model"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={!configLoaded}
                  value={analysisConfig.model}
                  onChange={(e) =>
                    onChangeAnalysisConfig((prev) => ({
                      ...prev,
                      model: e.target.value,
                    }))
                  }
                  placeholder="如 deepseek-reasoner、qwen3-max、gemini-2.5-pro"
                  className="lg-input px-3 py-2.5 text-[14px]"
                />
              </div>

              <div className="flex items-center justify-between gap-3 border-t border-[var(--lg-separator)] pt-3">
                <div className="min-w-0">
                  <div className="text-[14px] font-medium text-[var(--lg-text)]">
                    附带题目图片
                  </div>
                  <p className="mt-0.5 text-[12px] text-[var(--lg-text-tertiary)]">
                    纯文本推理模型请保持关闭，多模态模型可开启
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  disabled={!configLoaded}
                  aria-checked={analysisConfig.includeImages}
                  aria-label="附带题目图片"
                  onClick={() => {
                    void haptics.selection();
                    onToggleAnalysisIncludeImages(!analysisConfig.includeImages);
                  }}
                  className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-45 ${
                    analysisConfig.includeImages
                      ? 'bg-[var(--lg-accent)]'
                      : 'bg-[var(--lg-surface-tertiary)]'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                      analysisConfig.includeImages ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={!configLoaded || analysisSaving || analysisTesting}
                  onClick={onSaveAnalysis}
                  className="lg-primary-pill min-h-[42px] px-3 text-[14px] font-semibold"
                >
                  {analysisSaving ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Save className="h-4 w-4" />
                  )}
                  <span>保存配置</span>
                </button>
                <button
                  type="button"
                  disabled={!configLoaded || analysisSaving || analysisTesting}
                  onClick={onTestAnalysis}
                  className="lg-pill-btn min-h-[42px] px-3 text-[14px] font-medium"
                >
                  {analysisTesting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <PlugZap className="h-4 w-4 text-[var(--lg-accent)]" />
                  )}
                  <span>测试连通</span>
                </button>
              </div>
            </div>
          )}

          {analysisNotice && (
            <div className="p-3.5">
              <NoticeBanner notice={analysisNotice} />
            </div>
          )}
        </div>
      </section>
    </SubpageShell>
  );
}
