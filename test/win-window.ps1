# Drive only the window owned by the process id supplied by a test: either
# send WM_CLOSE or focus it and press a media seek key. The click focuses the
# transparent WebView2 overlay in the native host and the mpv window externally.
param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [ValidateSet('close', 'left', 'right')][string]$Action = 'close',
    [int]$Repeat = 1
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class NoppaWindow {
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    // A new minimized console can leave the GUI owner hidden; enumerate instead
    // of relying on Process.MainWindowHandle and prefer a titled main window.
    public static IntPtr FindMain(uint pid) {
        IntPtr best = IntPtr.Zero;
        int score = -1;
        EnumWindows((h, l) => {
            uint owner;
            GetWindowThreadProcessId(h, out owner);
            if (owner != pid) return true;
            var title = new StringBuilder(512);
            GetWindowText(h, title, 512);
            int current = (title.Length > 0 ? 2 : 0) + (IsWindowVisible(h) ? 1 : 0);
            if (current > score) { best = h; score = current; }
            return true;
        }, IntPtr.Zero);
        return best;
    }
}
"@
$p = Get-Process -Id $ProcessId -ErrorAction Stop
$h = [NoppaWindow]::FindMain([uint32]$ProcessId)
if ($h -eq [IntPtr]::Zero) { throw "No main window for process $ProcessId" }
if ($Action -eq 'close') {
    # WM_CLOSE reaches the WinForms owner even when the console spawned it hidden.
    if (-not [NoppaWindow]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) {
        throw "WM_CLOSE failed for process $ProcessId"
    }
    exit 0
}
[NoppaWindow]::ShowWindow($h, 9) | Out-Null
$foreground = [NoppaWindow]::GetForegroundWindow()
$foregroundPid = [uint32]0
$targetPid = [uint32]0
$foregroundThread = [NoppaWindow]::GetWindowThreadProcessId($foreground, [ref]$foregroundPid)
$targetThread = [NoppaWindow]::GetWindowThreadProcessId($h, [ref]$targetPid)
# A background test runner cannot call SetForegroundWindow directly when
# another app owns the foreground. Joining the input queues and delivering an
# ALT key press is the standard way to activate only this test's window.
[NoppaWindow]::AttachThreadInput($foregroundThread, $targetThread, $true) | Out-Null
[NoppaWindow]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
[NoppaWindow]::SetForegroundWindow($h) | Out-Null
[NoppaWindow]::BringWindowToTop($h) | Out-Null
[NoppaWindow]::SetFocus($h) | Out-Null
[NoppaWindow]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
[NoppaWindow]::AttachThreadInput($foregroundThread, $targetThread, $false) | Out-Null
Start-Sleep -Milliseconds 300
$rect = [NoppaWindow+RECT]::new()
if ([NoppaWindow]::GetWindowRect($h, [ref]$rect)) {
    $x = [int](($rect.Left + $rect.Right) / 2)
    $y = [int](($rect.Top + $rect.Bottom) / 2)
    [NoppaWindow]::SetCursorPos($x, $y) | Out-Null
    # Click the center so the overlay (native) or player surface (mpv) owns focus.
    [NoppaWindow]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [NoppaWindow]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
}
Start-Sleep -Milliseconds 350
$vk = if ($Action -eq 'left') { [byte]0x25 } else { [byte]0x27 }
# Arrow keys are extended keys: include the scan code and extended flag so
# mpv's window proc and Chromium's WebView2 both receive a real key event.
$scan = if ($Action -eq 'left') { [byte]0x4B } else { [byte]0x4D }
for ($i = 0; $i -lt $Repeat; $i++) {
    [NoppaWindow]::keybd_event($vk, $scan, 1, [UIntPtr]::Zero)
    [NoppaWindow]::keybd_event($vk, $scan, 3, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 500
}
