# Keep local dependencies and build output outside the tracked source tree.
param([string]$WebSdk='C:\Program Files\PowerToys',
      [string]$MpvDll='D:\codes\muqi\.native-test\libmpv-2.dll',
      [string]$VueScript='D:\codes\js\my-electron-app\node_modules\vue\dist\vue.global.prod.js')
$ErrorActionPreference='Stop'
$root=(Resolve-Path "$PSScriptRoot\..\..").Path
foreach($file in @("$WebSdk\Microsoft.Web.WebView2.Core.dll","$WebSdk\Microsoft.Web.WebView2.WinForms.dll",
                    "$WebSdk\WebView2Loader.dll",$MpvDll,$VueScript)) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing lab dependency: $file" }
}
$env:DOTNET_CLI_HOME="$root\.temp\dotnet"
$env:DOTNET_NOLOGO='1'
& dotnet build $PSScriptRoot -c Release --artifacts-path "$root\.temp\native-build" -o "$root\.temp\native" --source "$root\.temp" "-p:WebSdk=$WebSdk" "-p:MpvDll=$MpvDll" "-p:VueScript=$VueScript"
if ($LASTEXITCODE) { throw 'Native lab build failed' }
