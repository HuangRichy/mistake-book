import { useEffect, useState } from 'react';
import { useI18n } from '../../../i18n';
import { PdfFilenameTemplateEditor } from '../../print/PdfFilenameTemplateEditor';
import {
  loadPdfFilenameTemplate,
  savePdfFilenameTemplate,
  subscribePdfFilenameTemplate,
} from '../../print/printFilename';
import { SubpageShell } from './shared';

interface PrintExportSubpageProps {
  onBack: () => void;
}

export function PrintExportSubpage({ onBack }: PrintExportSubpageProps) {
  const { t } = useI18n();
  const [template, setTemplate] = useState<string>(() => loadPdfFilenameTemplate());

  useEffect(() => {
    return subscribePdfFilenameTemplate(() => {
      setTemplate(loadPdfFilenameTemplate());
    });
  }, []);

  const handleTemplateChange = (next: string) => {
    setTemplate(next);
    if (next.trim().length > 0) {
      savePdfFilenameTemplate(next);
    }
  };

  const handleTemplateBlur = () => {
    if (template.trim().length === 0) {
      const normalized = savePdfFilenameTemplate('');
      setTemplate(normalized);
    }
  };

  return (
    <SubpageShell title={t('settings.printExport.title')} onBack={onBack}>
      <section>
        <h3 className="lg-group-header">{t('settings.printExport.filenameSection')}</h3>
        <div className="lg-inset-group">
          <div className="lg-list-row flex-col items-stretch py-3.5">
            <PdfFilenameTemplateEditor
              value={template}
              onChange={handleTemplateChange}
              onBlur={handleTemplateBlur}
              inputId="settings-pdf-filename-template"
            />
          </div>
        </div>
        <p className="lg-group-footer">{t('settings.printExport.filenameFooter')}</p>
      </section>
    </SubpageShell>
  );
}
