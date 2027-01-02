import { useRef } from 'react';
import { FileText, Folder, RotateCcw } from 'lucide-react';
import { useI18n, type TranslationKey } from '../../i18n';
import { haptics } from '../../utils/haptics';
import { useIsAndroidM3 } from '../../utils/platform';
import {
  buildPdfExportFilename,
  DEFAULT_PDF_FILENAME_TEMPLATE,
  PDF_FILENAME_PRESETS,
  PDF_FILENAME_TOKENS,
  type PdfFilenamePresetDef,
  type PdfFilenameTokenKey,
} from './printFilename';

export interface PdfFilenameTemplateEditorProps {
  value: string;
  onChange: (nextTemplate: string) => void;
  onBlur?: () => void;
  /** 实时预览上下文（设置页使用示例值，打印页直接传入当前真实卷面信息） */
  previewContext?: {
    folder?: string | null;
    title?: string | null;
    subject?: string | null;
    date?: string | null;
    count?: number;
  };
  inputId?: string;
}

const TOKEN_LABEL_KEYS: Record<PdfFilenameTokenKey, TranslationKey> = {
  folder: 'print.filename.token.folder',
  title: 'print.filename.token.title',
  subject: 'print.filename.token.subject',
  date: 'print.filename.token.date',
  dateCompact: 'print.filename.token.dateCompact',
  count: 'print.filename.token.count',
};

const PRESET_LABEL_KEYS: Record<PdfFilenamePresetDef['id'], TranslationKey> = {
  default: 'print.filename.preset.default',
  subjectDate: 'print.filename.preset.subjectDate',
  compactCount: 'print.filename.preset.compactCount',
  underscoreFull: 'print.filename.preset.underscoreFull',
};

export function PdfFilenameTemplateEditor({
  value,
  onChange,
  onBlur,
  previewContext,
  inputId = 'pdf-filename-template-input',
}: PdfFilenameTemplateEditorProps) {
  const { t, locale } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const isInputFocusedRef = useRef(false);

  const sampleFolder =
    previewContext?.folder && previewContext.folder.trim().length > 0
      ? previewContext.folder.trim()
      : t('print.filename.sampleFolder');
  const sampleTitle =
    previewContext?.title && previewContext.title.trim().length > 0
      ? previewContext.title.trim()
      : t('print.defaultDocTitle');
  const sampleSubject =
    previewContext?.subject && previewContext.subject.trim().length > 0
      ? previewContext.subject.trim()
      : t('subject.chemistry');
  const sampleDate = previewContext?.date || undefined;
  const sampleCount =
    typeof previewContext?.count === 'number' && previewContext.count > 0
      ? previewContext.count
      : 12;

  const previewWithFolder = buildPdfExportFilename(value, {
    folder: sampleFolder,
    title: sampleTitle,
    subject: sampleSubject,
    date: sampleDate,
    count: sampleCount,
    locale,
  });

  const previewWithoutFolder = buildPdfExportFilename(value, {
    folder: '',
    title: sampleTitle,
    subject: sampleSubject,
    date: sampleDate,
    count: sampleCount,
    locale,
  });

  const handleInsertToken = (token: string) => {
    void haptics.selection();
    const input = inputRef.current;
    const isFocused =
      isInputFocusedRef.current ||
      (typeof document !== 'undefined' && input !== null && document.activeElement === input);
    if (
      isFocused &&
      input &&
      typeof input.selectionStart === 'number' &&
      typeof input.selectionEnd === 'number'
    ) {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const before = value.slice(0, start);
      const after = value.slice(end);
      const needsDashBefore =
        before.length > 0 && !/[-_\s·—–([（【]$/.test(before);
      const inserted = needsDashBefore ? `-${token}` : token;
      const next = `${before}${inserted}${after}`;
      onChange(next);
      window.requestAnimationFrame(() => {
        if (!inputRef.current) return;
        const pos = start + inserted.length;
        inputRef.current.focus();
        inputRef.current.setSelectionRange(pos, pos);
      });
      return;
    }
    const trimmed = value.trim();
    const next = trimmed
      ? /[-_\s·—–([（【]$/.test(trimmed)
        ? `${trimmed}${token}`
        : `${trimmed}-${token}`
      : token;
    onChange(next);
  };

  const handleApplyPreset = (presetTemplate: string) => {
    void haptics.selection();
    onChange(presetTemplate);
  };

  const handleResetDefault = () => {
    void haptics.impactLight();
    onChange(DEFAULT_PDF_FILENAME_TEMPLATE);
  };

  const handleInputBlur = () => {
    isInputFocusedRef.current = false;
    if (value.trim().length === 0) {
      onChange(DEFAULT_PDF_FILENAME_TEMPLATE);
    }
    onBlur?.();
  };

  const isDefault = value.trim() === DEFAULT_PDF_FILENAME_TEMPLATE;

  return (
    <div className="space-y-3">
      {/* 输入框 + 恢复默认 */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={inputId}
            className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
          >
            {t('print.filename.inputLabel')}
          </label>
          {!isDefault && (
            <button
              type="button"
              onClick={handleResetDefault}
              className={
                isAndroidM3
                  ? 'm3-btn-text min-h-[32px] px-2 text-[12px]'
                  : 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-[var(--lg-accent)] active:bg-[var(--lg-accent-soft)]'
              }
            >
              <RotateCcw className="h-3 w-3" />
              {t('print.filename.resetDefault')}
            </button>
          )}
        </div>
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          value={value}
          onFocus={() => {
            isInputFocusedRef.current = true;
          }}
          onBlur={handleInputBlur}
          onChange={(e) => onChange(e.target.value)}
          placeholder={DEFAULT_PDF_FILENAME_TEMPLATE}
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          className="lg-input block h-10 w-full min-w-0 max-w-full px-3 font-mono text-[13.5px]"
        />
      </div>

      {/* 可点按插入的占位符芯片 */}
      <div className="space-y-1.5">
        <div className="text-[12px] text-[var(--lg-text-secondary)]">
          {t('print.filename.tokensHeading')}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {PDF_FILENAME_TOKENS.map(({ key, token }) => (
            <button
              key={key}
              type="button"
              onMouseDown={(e) => {
                // 保持输入框当前聚焦与光标选区不被按钮点击提前失焦打断
                if (isInputFocusedRef.current) {
                  e.preventDefault();
                }
              }}
              onClick={() => handleInsertToken(token)}
              className={
                isAndroidM3
                  ? 'm3-assist-chip min-h-[34px] px-2.5 text-[12px]'
                  : 'inline-flex items-center gap-1 rounded-full border border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] px-2.5 py-1 text-[12px] font-medium text-[var(--lg-text)] active:scale-[0.97] active:bg-[var(--lg-accent-soft)]'
              }
            >
              <span>{t(TOKEN_LABEL_KEYS[key])}</span>
              <code className="font-mono text-[11px] text-[var(--lg-accent)]">{token}</code>
            </button>
          ))}
        </div>
      </div>

      {/* 常用预设按钮 */}
      <div className="space-y-1.5">
        <div className="text-[12px] text-[var(--lg-text-secondary)]">
          {t('print.filename.presetsHeading')}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {PDF_FILENAME_PRESETS.map((preset) => {
            const active = value.trim() === preset.template;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleApplyPreset(preset.template)}
                aria-pressed={active}
                data-active={active ? 'true' : undefined}
                className={
                  isAndroidM3
                    ? 'm3-filter-chip min-h-[34px] px-2.5 text-[12px]'
                    : `inline-flex items-center rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors ${
                        active
                          ? 'bg-[var(--lg-accent-fill)] text-white'
                          : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)] active:opacity-75'
                      }`
                }
              >
                {t(PRESET_LABEL_KEYS[preset.id])}
              </button>
            );
          })}
        </div>
      </div>

      {/* 双态实时预览（有文件夹 / 无文件夹） */}
      <div className="space-y-1.5 rounded-[12px] bg-[var(--lg-surface-secondary)] px-3 py-2.5 text-[12px]">
        <div className="font-medium text-[var(--lg-text-secondary)]">
          {t('print.filename.previewHeading')}
        </div>
        <div className="flex items-start gap-2">
          <Folder className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--lg-accent)]" />
          <div className="min-w-0 flex-1">
            <span className="mr-1.5 text-[11px] text-[var(--lg-text-tertiary)]">
              {t('print.filename.previewWithFolder')}
            </span>
            <span className="break-all font-mono text-[12px] text-[var(--lg-text)]">
              {previewWithFolder}
            </span>
          </div>
        </div>
        <div className="flex items-start gap-2">
          <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--lg-text-secondary)]" />
          <div className="min-w-0 flex-1">
            <span className="mr-1.5 text-[11px] text-[var(--lg-text-tertiary)]">
              {t('print.filename.previewWithoutFolder')}
            </span>
            <span className="break-all font-mono text-[12px] text-[var(--lg-text)]">
              {previewWithoutFolder}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
