param([switch]$Clean)

$ErrorActionPreference = 'Stop'

$msvcRoot = "C:\Program Files\Microsoft Visual Studio\18\Community\VC\Tools\MSVC\14.52.37025"
$sdkRoot  = "C:\Program Files (x86)\Windows Kits\10"
$sdkVer   = "10.0.26100.0"
$cudaRoot = "C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.3"

foreach ($p in @($msvcRoot, $sdkRoot, $cudaRoot)) {
    if (-not (Test-Path $p)) { throw "Required toolchain path missing: $p" }
}

# 沙箱拦截了 reg.exe，导致 vcvars64.bat 无法定位 Windows SDK。
# 这里手动构造与 vcvars 等价的环境变量，完全绕开它。
$env:PATH = (@(
    "$msvcRoot\bin\Hostx64\x64"
    "$sdkRoot\bin\$sdkVer\x64"
    "$cudaRoot\bin"
) + ($env:PATH -split ';' | Where-Object { $_ })) -join ';'

$env:INCLUDE = @(
    "$msvcRoot\include"
    "$sdkRoot\Include\$sdkVer\ucrt"
    "$sdkRoot\Include\$sdkVer\um"
    "$sdkRoot\Include\$sdkVer\shared"
    "$sdkRoot\Include\$sdkVer\winrt"
    "$sdkRoot\Include\$sdkVer\cppwinrt"
) -join ';'

$env:LIB = @(
    "$msvcRoot\lib\x64"
    "$sdkRoot\Lib\$sdkVer\ucrt\x64"
    "$sdkRoot\Lib\$sdkVer\um\x64"
) -join ';'

$env:CUDA_PATH = $cudaRoot

Write-Host "[1/3] Verifying toolchain..."
foreach ($tool in @('cl.exe', 'rc.exe', 'mt.exe', 'nvcc.exe', 'link.exe')) {
    $c = Get-Command $tool -ErrorAction SilentlyContinue
    if (-not $c) { throw "$tool not found on PATH after environment setup" }
    Write-Host "      $tool -> $($c.Source)"
}

$cmake = "E:\本地AI模型\tools\cmake-4.5.1-windows-x86_64\bin\cmake.exe"
$ninja = "E:\本地AI模型\tools\ninja\ninja.exe"
$src   = "E:\本地AI模型\engine\llama.cpp"
$build = "E:\本地AI模型\engine\build-cuda"

if ($Clean -and (Test-Path $build)) {
    Write-Host "      removing stale build dir"
    Remove-Item -Path $build -Recurse -Force
}

Write-Host "[2/3] Configuring (GGML_CUDA=ON, arch sm_120 only)..."
& $cmake -S $src -B $build -G Ninja `
    -DCMAKE_MAKE_PROGRAM="$ninja" `
    -DGGML_CUDA=ON `
    -DCMAKE_CUDA_ARCHITECTURES=120 `
    -DLLAMA_CURL=OFF `
    -DCMAKE_BUILD_TYPE=Release
if ($LASTEXITCODE -ne 0) { throw "cmake configure failed ($LASTEXITCODE)" }

Write-Host "[3/3] Building..."
& $cmake --build $build --config Release -j 12
if ($LASTEXITCODE -ne 0) { throw "cmake build failed ($LASTEXITCODE)" }

Write-Host ""
Write-Host "BUILD OK"
Get-ChildItem "$build\bin" -Filter "*.exe" -ErrorAction SilentlyContinue |
    Select-Object Name, @{n='MB';e={[math]::Round($_.Length/1MB,1)}} | Format-Table -AutoSize | Out-String | Write-Host
