using System.Runtime.InteropServices;

namespace MistakeBook.Setup.Interop;

internal static class SetupCoreNative
{
    private const string DllName = "setup_core";

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    internal delegate void EventCallback(
        IntPtr ctx,
        [MarshalAs(UnmanagedType.LPUTF8Str)] string eventName,
        [MarshalAs(UnmanagedType.LPUTF8Str)] string payloadJson);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    [return: MarshalAs(UnmanagedType.I1)]
    internal static extern bool setup_core_init(EventCallback? callback, IntPtr ctx);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void setup_core_shutdown();

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void setup_core_free_string(IntPtr ptr);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    internal static extern IntPtr setup_core_invoke(
        [MarshalAs(UnmanagedType.LPUTF8Str)] string method,
        [MarshalAs(UnmanagedType.LPUTF8Str)] string? argsJson);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    internal static extern IntPtr setup_core_app_info();

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    internal static extern IntPtr setup_core_list_phones();

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    internal static extern IntPtr setup_core_check_driver_health();

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    internal static extern IntPtr setup_core_list_backups(
        [MarshalAs(UnmanagedType.LPUTF8Str)] string? deviceName);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    internal static extern IntPtr setup_core_get_expiry_reminders();

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
    internal static extern IntPtr setup_core_redact_text(
        [MarshalAs(UnmanagedType.LPUTF8Str)] string input);

    internal static string TakeJsonString(IntPtr ptr)
    {
        if (ptr == IntPtr.Zero)
        {
            return "{\"ok\":false,\"error\":{\"kind\":\"message\",\"message\":\"setup_core returned null pointer\"}}";
        }
        try
        {
            return Marshal.PtrToStringUTF8(ptr) ?? string.Empty;
        }
        finally
        {
            setup_core_free_string(ptr);
        }
    }
}
