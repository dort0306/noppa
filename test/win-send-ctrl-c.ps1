# Send a real console CTRL_C_EVENT to the console owned by one test process.
# The helper detaches its own console and ignores Ctrl+C before generating the
# event, so the test runner and unrelated console processes are never targeted.
param([Parameter(Mandatory = $true)][int]$ProcessId)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class NoppaCtrlC {
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
}
"@
[NoppaCtrlC]::FreeConsole() | Out-Null
if (-not [NoppaCtrlC]::AttachConsole([uint32]$ProcessId)) {
    throw "AttachConsole failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
}
[NoppaCtrlC]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
if (-not [NoppaCtrlC]::GenerateConsoleCtrlEvent(0, 0)) {
    $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    [NoppaCtrlC]::FreeConsole() | Out-Null
    throw "GenerateConsoleCtrlEvent failed: $code"
}
Start-Sleep -Milliseconds 400
[NoppaCtrlC]::FreeConsole() | Out-Null
