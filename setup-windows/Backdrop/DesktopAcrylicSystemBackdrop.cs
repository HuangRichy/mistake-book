using Microsoft.UI.Composition;
using Microsoft.UI.Composition.SystemBackdrops;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;

namespace MistakeBook.Setup.Backdrop;

public enum WindowBackdropMode
{
    MicaBase,
    MicaAlt,
    AcrylicBase,
    AcrylicThin,
    Solid
}

public sealed record BackdropOption(WindowBackdropMode Mode, string Key, string DisplayName, string Description);

/// <summary>
/// Custom SystemBackdrop wrapping DesktopAcrylicController with Base and Thin kinds,
/// handling window focus-loss deactivation and live Light/Dark theme transitions.
/// </summary>
public sealed class DesktopAcrylicSystemBackdrop : SystemBackdrop
{
    private readonly DesktopAcrylicKind _kind;
    private DesktopAcrylicController? _acrylicController;
    private SystemBackdropConfiguration? _configurationSource;
    private Window? _attachedWindow;
    private FrameworkElement? _rootElement;

    public DesktopAcrylicSystemBackdrop(DesktopAcrylicKind kind)
    {
        _kind = kind;
    }

    protected override void OnTargetConnected(ICompositionSupportsSystemBackdrop connectedTarget, XamlRoot xamlRoot)
    {
        base.OnTargetConnected(connectedTarget, xamlRoot);

        if (!DesktopAcrylicController.IsSupported())
        {
            return;
        }

        _configurationSource = new SystemBackdropConfiguration
        {
            IsInputActive = true,
            Theme = MapElementTheme(xamlRoot.Content as FrameworkElement)
        };

        if (xamlRoot.Content is FrameworkElement fe)
        {
            _rootElement = fe;
            _rootElement.ActualThemeChanged += OnActualThemeChanged;
        }

        _acrylicController = new DesktopAcrylicController
        {
            Kind = _kind
        };
        _acrylicController.AddSystemBackdropTarget(connectedTarget);
        _acrylicController.SetSystemBackdropConfiguration(_configurationSource);
    }

    public void AttachWindowLifecycle(Window window)
    {
        DetachWindowLifecycle();
        _attachedWindow = window;
        _attachedWindow.Activated += OnWindowActivated;
    }

    private void DetachWindowLifecycle()
    {
        if (_attachedWindow is not null)
        {
            _attachedWindow.Activated -= OnWindowActivated;
            _attachedWindow = null;
        }
    }

    private void OnWindowActivated(object sender, WindowActivatedEventArgs args)
    {
        if (_configurationSource is not null)
        {
            _configurationSource.IsInputActive =
                args.WindowActivationState != WindowActivationState.Deactivated;
        }
    }

    private void OnActualThemeChanged(FrameworkElement sender, object args)
    {
        if (_configurationSource is not null)
        {
            _configurationSource.Theme = MapElementTheme(sender);
        }
    }

    private static SystemBackdropTheme MapElementTheme(FrameworkElement? element)
    {
        if (element is null)
        {
            return SystemBackdropTheme.Default;
        }
        return element.ActualTheme switch
        {
            ElementTheme.Dark => SystemBackdropTheme.Dark,
            ElementTheme.Light => SystemBackdropTheme.Light,
            _ => SystemBackdropTheme.Default
        };
    }

    protected override void OnTargetDisconnected(ICompositionSupportsSystemBackdrop disconnectedTarget)
    {
        base.OnTargetDisconnected(disconnectedTarget);
        DetachWindowLifecycle();

        if (_rootElement is not null)
        {
            _rootElement.ActualThemeChanged -= OnActualThemeChanged;
            _rootElement = null;
        }

        if (_acrylicController is not null)
        {
            _acrylicController.Dispose();
            _acrylicController = null;
        }

        _configurationSource = null;
    }
}

public static class BackdropManager
{
    public static int OsBuildNumber => Environment.OSVersion.Version.Build;

    public static bool IsWindows11 => OsBuildNumber >= 22000 && MicaController.IsSupported();

    public static WindowBackdropMode DefaultMode =>
        IsWindows11 ? WindowBackdropMode.MicaBase : WindowBackdropMode.AcrylicBase;

    public static IReadOnlyList<BackdropOption> AvailableOptions
    {
        get
        {
            var list = new List<BackdropOption>();
            if (IsWindows11)
            {
                list.Add(new BackdropOption(WindowBackdropMode.MicaBase, "mica_base", "云母 (Mica Base)", "Windows 11 默认柔和云母材质"));
                list.Add(new BackdropOption(WindowBackdropMode.MicaAlt, "mica_alt", "云母增强 (Mica Alt)", "更深邃层次感的标签页云母"));
            }
            list.Add(new BackdropOption(WindowBackdropMode.AcrylicBase, "acrylic_base", "亚克力 (Acrylic Base)", "Fluent 半透明毛玻璃质感"));
            list.Add(new BackdropOption(WindowBackdropMode.AcrylicThin, "acrylic_thin", "薄亚克力 (Thin Acrylic)", "高透光轻量毛玻璃材质"));
            list.Add(new BackdropOption(WindowBackdropMode.Solid, "solid", "纯色 (Solid)", "关闭系统透明材质，极致清晰"));
            return list;
        }
    }

    public static WindowBackdropMode ParseMode(string? raw)
    {
        var parsed = raw?.Trim().ToLowerInvariant() switch
        {
            "mica_base" => WindowBackdropMode.MicaBase,
            "mica_alt" => WindowBackdropMode.MicaAlt,
            "acrylic_base" => WindowBackdropMode.AcrylicBase,
            "acrylic_thin" => WindowBackdropMode.AcrylicThin,
            "solid" => WindowBackdropMode.Solid,
            _ => DefaultMode
        };

        if (!IsWindows11 && (parsed is WindowBackdropMode.MicaBase or WindowBackdropMode.MicaAlt))
        {
            return WindowBackdropMode.AcrylicBase;
        }
        return parsed;
    }

    public static string ToKey(WindowBackdropMode mode) => mode switch
    {
        WindowBackdropMode.MicaBase => "mica_base",
        WindowBackdropMode.MicaAlt => "mica_alt",
        WindowBackdropMode.AcrylicBase => "acrylic_base",
        WindowBackdropMode.AcrylicThin => "acrylic_thin",
        WindowBackdropMode.Solid => "solid",
        _ => "acrylic_base"
    };

    public static void Apply(Window window, WindowBackdropMode mode)
    {
        if (!IsWindows11 && (mode is WindowBackdropMode.MicaBase or WindowBackdropMode.MicaAlt))
        {
            mode = WindowBackdropMode.AcrylicBase;
        }

        switch (mode)
        {
            case WindowBackdropMode.MicaBase:
                window.SystemBackdrop = new MicaBackdrop { Kind = MicaKind.Base };
                break;
            case WindowBackdropMode.MicaAlt:
                window.SystemBackdrop = new MicaBackdrop { Kind = MicaKind.BaseAlt };
                break;
            case WindowBackdropMode.AcrylicBase:
            {
                var backdrop = new DesktopAcrylicSystemBackdrop(DesktopAcrylicKind.Base);
                backdrop.AttachWindowLifecycle(window);
                window.SystemBackdrop = backdrop;
                break;
            }
            case WindowBackdropMode.AcrylicThin:
            {
                var backdrop = new DesktopAcrylicSystemBackdrop(DesktopAcrylicKind.Thin);
                backdrop.AttachWindowLifecycle(window);
                window.SystemBackdrop = backdrop;
                break;
            }
            case WindowBackdropMode.Solid:
            default:
                window.SystemBackdrop = null;
                break;
        }
    }
}
