import { AlertTriangle, Camera, CheckCircle2, Image as ImageIcon, Settings } from 'lucide-react';
import type { VlmConfig } from '../../types/schema';
import { haptics } from '../../utils/haptics';

export interface CaptureEmptyStateProps {
  configLoaded: boolean;
  hasApiKey: boolean;
  vlmConfig: VlmConfig | null;
  onOpenCamera: () => void;
  onOpenAlbum: () => void;
  onOpenSettings: () => void;
}

export function CaptureEmptyState({
  configLoaded,
  hasApiKey,
  vlmConfig,
  onOpenCamera,
  onOpenAlbum,
  onOpenSettings,
}: CaptureEmptyStateProps) {
  return (
    <div className="flex flex-1 flex-col justify-between gap-6 px-4 pb-6 pt-2">
      <div className="space-y-4">
        {/* 未配置 API Key 顶部显眼提醒条 */}
        {configLoaded && !hasApiKey && (
          <div className="flex items-start gap-3 rounded-[24px] border border-[var(--lg-orange)]/30 bg-[var(--lg-orange-soft)] p-4">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[var(--lg-orange)]" />
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-semibold text-[var(--lg-text)]">
                未配置 AI 视觉模型 API Key
              </p>
              <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
                配置 OpenAI 或 Gemini API Key 后，拍照即可自动圈出标记错题并识别公式与插图。
              </p>
              <button
                type="button"
                onClick={() => {
                  void haptics.impactLight();
                  onOpenSettings();
                }}
                className="mt-2.5 inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--lg-orange)] px-3.5 text-[12px] font-semibold text-white shadow-sm active:scale-95"
              >
                <Settings className="h-3.5 w-3.5" />
                去设置页配置
              </button>
            </div>
          </div>
        )}

        {/* 拍题指引卡片（高对比度纯净内容层） */}
        <div className="lg-card p-5">
          <div className="flex items-center gap-3.5">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[18px] bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]">
              <Camera className="h-6 w-6" />
            </div>
            <div>
              <h2 className="text-[16px] font-semibold tracking-tight text-[var(--lg-text)]">
                一拍整页，多图并行提错题
              </h2>
              <p className="mt-0.5 text-[12px] text-[var(--lg-text-secondary)]">
                自动剥离手写步骤，支持插图净化与手指白笔擦除
              </p>
            </div>
          </div>

          <ol className="mt-4 space-y-2.5 rounded-[20px] bg-[var(--lg-surface-secondary)] p-3.5 text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
            <li className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--lg-accent)] text-[10px] font-bold text-white">
                1
              </span>
              <span>
                在试卷或作业上用红笔/铅笔标记错题（画圈、打叉 ×、星号 ★、半勾或高亮），AI 自动回溯整道印刷原题。
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--lg-accent)] text-[10px] font-bold text-white">
                2
              </span>
              <span>
                可一次从相册多选多张试卷，或拍完后继续追加，队列后台自动并行识别。
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--lg-accent)] text-[10px] font-bold text-white">
                3
              </span>
              <span>
                插图残留黑笔字可点「擦笔迹」用手指涂白抹除，核对无误后一键批量入库。
              </span>
            </li>
          </ol>

          {configLoaded && hasApiKey && vlmConfig && (
            <div className="mt-3.5 flex items-center justify-between gap-2 rounded-[16px] border border-[var(--lg-green)]/25 bg-[var(--lg-green-soft)] px-3.5 py-2 text-[12px] text-[var(--lg-green)]">
              <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span className="truncate">
                  已就绪：{vlmConfig.provider === 'gemini' ? 'Gemini' : 'OpenAI'} ·{' '}
                  {vlmConfig.model || '默认模型'}
                </span>
              </span>
              <button
                type="button"
                onClick={() => {
                  void haptics.impactLight();
                  onOpenSettings();
                }}
                className="shrink-0 font-semibold underline underline-offset-2 active:opacity-75"
              >
                切换
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 底部单手大拇指易触达液态胶囊操作区 */}
      <div className="space-y-3 pt-1">
        <button
          type="button"
          onClick={() => {
            void haptics.impactMedium();
            onOpenCamera();
          }}
          className="lg-primary-pill h-14 w-full text-[16px] font-semibold"
        >
          <Camera className="h-5 w-5" />
          拍照录题
        </button>

        <button
          type="button"
          onClick={() => {
            void haptics.impactLight();
            onOpenAlbum();
          }}
          className="lg-pill-btn h-12 w-full text-[14px] font-semibold"
        >
          <ImageIcon className="h-4 w-4 text-[var(--lg-accent)]" />
          从相册选图（支持多选）
        </button>

        <p className="hidden text-center text-[11px] text-[var(--lg-text-tertiary)] sm:block">
          桌面端支持直接按{' '}
          <kbd className="rounded-md border border-[var(--lg-card-border)] bg-[var(--lg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--lg-text-secondary)]">
            Ctrl
          </kbd>{' '}
          +{' '}
          <kbd className="rounded-md border border-[var(--lg-card-border)] bg-[var(--lg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--lg-text-secondary)]">
            V
          </kbd>{' '}
          连续粘贴截图或图片进入批量队列（兼容 JPG / PNG / WebP / HEIC）
        </p>
      </div>
    </div>
  );
}
