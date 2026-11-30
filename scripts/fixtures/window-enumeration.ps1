$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$source = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class KewuEnumerationFixture {
    delegate IntPtr WindowProc(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WindowClass {
        public uint style;
        public IntPtr windowProc;
        public int classExtra, windowExtra;
        public IntPtr instance, icon, cursor, background;
        public string menuName, className;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr GetModuleHandleW(string name);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern ushort RegisterClassW(ref WindowClass windowClass);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr DefWindowProcW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateWindowExW(uint exStyle, string className, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")]
    static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
    static extern IntPtr SetWindowLongPtr(IntPtr window, int index, IntPtr value);
    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")]
    static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("dwmapi.dll")]
    static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out int value, int size);
    static readonly List<IntPtr> windows = new List<IntPtr>();
    static readonly List<uint> styles = new List<uint>();
    static readonly WindowProc windowProc = DefWindowProcW;
    static readonly IntPtr instance = GetModuleHandleW(null);
    const string className = "KewuEnumerationFixtureWindow";
    static KewuEnumerationFixture() {
        WindowClass windowClass = new WindowClass { windowProc = Marshal.GetFunctionPointerForDelegate(windowProc), instance = instance, className = className };
        if (RegisterClassW(ref windowClass) == 0) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    public static long Foreground() { return GetForegroundWindow().ToInt64(); }
    public static object Describe(long id) {
        IntPtr handle = new IntPtr(id);
        int cloaked;
        int cloakResult = DwmGetWindowAttribute(handle, 14, out cloaked, 4);
        return new { visible = IsWindowVisible(handle), enabled = IsWindowEnabled(handle), style = GetWindowLongPtr(handle, -16).ToInt64().ToString("X"), exStyle = GetWindowLongPtr(handle, -20).ToInt64().ToString("X"), owner = GetWindow(handle, 4).ToInt64(), cloaked = cloaked, cloakResult = cloakResult };
    }
    public static long Create(string title, uint style, uint extraStyle, long parent) {
        // NOACTIVATE and an offscreen position keep every fixture away from the
        // user's foreground window. No existing HWND is changed or destroyed.
        IntPtr handle = CreateWindowExW(extraStyle | 0x08000000, className, title, style, -32000, -32000, 100, 80, new IntPtr(parent), IntPtr.Zero, instance, IntPtr.Zero);
        if (handle == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        windows.Add(handle);
        styles.Add(style);
        return handle.ToInt64();
    }
    public static void FinishCreating() {
        // CreateWindowEx supplies a default caption for overlapped windows.
        // Explicitly remove it from our own HWNDs to reproduce modern custom
        // chrome, and show fixtures without activating any of them.
        for (int index = 0; index < windows.Count; index++) {
            SetWindowLongPtr(windows[index], -16, new IntPtr(styles[index]));
            SetWindowPos(windows[index], IntPtr.Zero, 0, 0, 0, 0, 0x37);
            if ((styles[index] & 0x10000000) != 0) ShowWindow(windows[index], 4);
        }
    }
    public static void Close() {
        for (int index = windows.Count - 1; index >= 0; index--) DestroyWindow(windows[index]);
        windows.Clear();
        styles.Clear();
    }
}
'@
Add-Type -TypeDefinition $source
$prefix = 'Kewu fixture ' + $env:KEWU_WINDOW_FIXTURE_NONCE
$before = [KewuEnumerationFixture]::Foreground()
try {
    # VISIBLE only: deliberately no CAPTION and no POPUP.
    $borderless = [KewuEnumerationFixture]::Create(($prefix + ' borderless'), 0x10000000, 0, 0)
    $appWindow = [KewuEnumerationFixture]::Create('', 0x10000000, 0x00040000, 0)
    $tool = [KewuEnumerationFixture]::Create(($prefix + ' tool'), 0x10000000, 0x00000080, 0)
    $owned = [KewuEnumerationFixture]::Create(($prefix + ' owned'), 0x10000000, 0, $borderless)
    $child = [KewuEnumerationFixture]::Create(($prefix + ' child'), 0x50000000, 0, $borderless)
    $hidden = [KewuEnumerationFixture]::Create(($prefix + ' hidden'), 0, 0, 0)
    $untitled = [KewuEnumerationFixture]::Create('', 0x10000000, 0, 0)
    $disabled = [KewuEnumerationFixture]::Create(($prefix + ' disabled'), 0x18000000, 0, 0)
    [KewuEnumerationFixture]::FinishCreating()
    @{ event = 'ready'; beforeForeground = $before; afterForeground = [KewuEnumerationFixture]::Foreground(); windows = @{ borderless = $borderless; appWindow = $appWindow; tool = $tool; owned = $owned; child = $child; hidden = $hidden; untitled = $untitled; disabled = $disabled }; borderlessTitle = ($prefix + ' borderless'); borderlessDetails = [KewuEnumerationFixture]::Describe($borderless); appWindowDetails = [KewuEnumerationFixture]::Describe($appWindow) } | ConvertTo-Json -Depth 4 -Compress
    [Console]::Out.Flush()
    if ([Console]::ReadLine() -ne 'close') { throw 'Expected close command.' }
} finally {
    [KewuEnumerationFixture]::Close()
}
@{ event = 'closed' } | ConvertTo-Json -Compress
