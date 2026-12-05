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
      <section>
        <h3 className="lg-group-header">主题模式</h3>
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

      <section>
        <div className="lg-group-header flex items-center justify-between gap-2">
          <h3>液态玻璃质感</h3>
          <span className="lg-meta shrink-0">
            {reduceTransparency
              ? '系统无障碍接管'
              : glassStyle === 'clear'
                ? '极致通透'
                : '标准'}
          </span>
        </div>

        <div className="lg-inset-group p-3.5">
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
        </div>

        <p className="lg-group-footer">
          {reduceTransparency
            ? '系统已开启「降低透明度」，悬浮控制层已自动切换为不透明高对比度样式。'
            : '仅调整悬浮控制层质感，内容阅读卡片始终保持纯正实体表面。'}
        </p>
      </section>
    </SubpageShell>
  );
}
