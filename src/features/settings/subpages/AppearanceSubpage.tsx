import { Check, Droplets, Laptop, Layers, Moon, Sun } from 'lucide-react';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
import { LOCALE_PREFERENCES, useI18n, type LocalePreference } from '../../../i18n';
import { haptics } from '../../../utils/haptics';
import { usePlatformCapabilities } from '../../../utils/platformCapabilities';
import { useIsAndroidM3, useIsHarmonyDesign } from '../../../utils/platform';
import type { GlassStyle, ThemeMode } from '../../../utils/theme';
import { SubpageShell } from './shared';

interface AppearanceSubpageProps {
  themeMode: ThemeMode;
  onChangeThemeMode: (mode: ThemeMode) => void;
  glassStyle: GlassStyle;
  onChangeGlassStyle: (style: GlassStyle) => void;
  reduceTransparency: boolean;
  onBack: () => void;
}

export function AppearanceSubpage({
  themeMode,
  onChangeThemeMode,
  glassStyle,
  onChangeGlassStyle,
  reduceTransparency,
  onBack,
}: AppearanceSubpageProps) {
  const { t, preference, locale, setPreference, getLocaleLabel } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const isHarmonyDesign = useIsHarmonyDesign();
  const caps = usePlatformCapabilities();
  const isWebPlatform = caps.platform === 'web';

  const handleSelectLanguage = (nextPref: LocalePreference) => {
    void haptics.selection();
    setPreference(nextPref);
  };

  return (
    <SubpageShell title={t('appearance.title')} onBack={onBack}>
      <section>
        <h3 className="lg-group-header">{t('appearance.themeHeader')}</h3>
        <div className="lg-inset-group p-3.5">
          <LiquidSegmented<ThemeMode>
            ariaLabel={t('appearance.themeAria')}
            size="sm"
            value={themeMode}
            onChange={onChangeThemeMode}
            options={[
              {
                value: 'system',
                label: t('appearance.theme.system'),
                icon: <Laptop className="h-3.5 w-3.5" />,
              },
              {
                value: 'light',
                label: t('appearance.theme.light'),
                icon: <Sun className="h-3.5 w-3.5" />,
              },
              {
                value: 'dark',
                label: t('appearance.theme.dark'),
                icon: <Moon className="h-3.5 w-3.5" />,
              },
            ]}
          />
        </div>
      </section>

      <section>
        <h3 className="lg-group-header">{t('appearance.languageHeader')}</h3>
        <div className="lg-inset-group" role="radiogroup" aria-label={t('appearance.languageHeader')}>
          {LOCALE_PREFERENCES.map((opt) => {
            const selected = preference === opt;
            return (
              <button
                key={opt}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => handleSelectLanguage(opt)}
                className="lg-list-row min-h-[50px] justify-between gap-3 py-2.5"
              >
                <div className="min-w-0 flex-1 text-left">
                  <div className="lg-row-title truncate">{getLocaleLabel(opt)}</div>
                  {opt === 'auto' && (
                    <div className="lg-meta mt-0.5 truncate">
                      {t('locale.autoDesc', { current: getLocaleLabel(locale) })}
                    </div>
                  )}
                </div>
                {selected && (
                  <Check
                    aria-hidden="true"
                    className="h-[18px] w-[18px] shrink-0 text-[var(--lg-accent)]"
                    strokeWidth={2.5}
                  />
                )}
              </button>
            );
          })}
        </div>
        <p className="lg-group-footer">{t('appearance.languageFooter')}</p>
      </section>

      {!isAndroidM3 && !isHarmonyDesign && (
        <section>
          <div className="lg-group-header flex items-center justify-between gap-2">
            <h3>{t('appearance.glassHeader')}</h3>
            <span className="lg-meta shrink-0">
              {reduceTransparency
                ? t('appearance.glass.a11yOverride')
                : glassStyle === 'clear'
                  ? t('appearance.glass.clearUltra')
                  : t('appearance.glass.standard')}
            </span>
          </div>

          <div className="lg-inset-group p-3.5">
            <LiquidSegmented<GlassStyle>
              ariaLabel={t('appearance.glassHeader')}
              size="sm"
              value={glassStyle}
              onChange={onChangeGlassStyle}
              options={[
                {
                  value: 'clear',
                  label: t('appearance.glass.clearUltra'),
                  icon: <Droplets className="h-3.5 w-3.5" />,
                  disabled: reduceTransparency,
                },
                {
                  value: 'regular',
                  label: t('appearance.glass.standard'),
                  icon: <Layers className="h-3.5 w-3.5" />,
                  disabled: reduceTransparency,
                },
              ]}
            />
          </div>

          <p className="lg-group-footer">
            {reduceTransparency
              ? t(isWebPlatform ? 'appearance.glassFooterReducedWeb' : 'appearance.glassFooterReduced')
              : t(isWebPlatform ? 'appearance.glassFooterWeb' : 'appearance.glassFooterNormal')}
          </p>
        </section>
      )}
    </SubpageShell>
  );
}
