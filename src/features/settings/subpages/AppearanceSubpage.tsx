import { Droplets, Laptop, Layers, Moon, Sun } from 'lucide-react';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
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
  return (
    <SubpageShell title="外观" onBack={onBack}>
      <section className="space-y-2">
        <h3 className="lg-section-label px-2">主题模式</h3>
        <div className="lg-inset-group p-3.5">
          <LiquidSegmented<ThemeMode>
            ariaLabel="外观模式"
            size="sm"
            value={themeMode}
            onChange={onChangeThemeMode}
            options={[
              {
                value: 'system',
                label: '跟随系统',
                icon: <Laptop className="h-3.5 w-3.5" />,
              },
              {
                value: 'light',
                label: '浅色',
                icon: <Sun className="h-3.5 w-3.5" />,
              },
              {
                value: 'dark',
                label: '深色',
                icon: <Moon className="h-3.5 w-3.5" />,
              },
            ]}
          />
        </div>
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between px-2">
          <h3 className="lg-section-label">液态玻璃质感</h3>
          <span className="text-[11px] text-[var(--lg-text-tertiary)]">
            {reduceTransparency
              ? '受系统无障碍接管'
              : glassStyle === 'clear'
                ? '极致通透'
                : '标准'}
          </span>
        </div>

        <div className="lg-inset-group space-y-2.5 p-3.5">
          <LiquidSegmented<GlassStyle>
            ariaLabel="液态玻璃质感"
            size="sm"
            value={glassStyle}
            onChange={onChangeGlassStyle}
            options={[
              {
                value: 'clear',
                label: '极致通透',
                icon: <Droplets className="h-3.5 w-3.5" />,
                disabled: reduceTransparency,
              },
              {
                value: 'regular',
                label: '标准',
                icon: <Layers className="h-3.5 w-3.5" />,
                disabled: reduceTransparency,
              },
            ]}
          />

          {reduceTransparency && (
            <p className="text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
              系统已开启「降低透明度」，悬浮层已自动切换为不透明高对比度样式，当前无法调整玻璃通透度。
            </p>
          )}
        </div>
      </section>
    </SubpageShell>
  );
}
