$ErrorActionPreference = 'Stop'

$root  = "E:\本地AI模型"
$exe   = "$root\engine\build-cuda\bin\llama-server.exe"
$modelDir = "$root\models"

if (-not (Test-Path $exe)) {
    throw "llama-server.exe not found at $exe`nRun engine\build-cuda.ps1 first."
}

$keyFile = "$root\data\upstream.key"
if (-not (Test-Path $keyFile)) {
    throw "upstream.key missing. Start the gateway once so it generates the shared internal key."
}
$apiKey = (Get-Content $keyFile -Raw).Trim()

# 只绑 127.0.0.1：外部流量必须经过网关，无法绕过 API key 校验
$args = @(
    "--models-dir", $modelDir,
    "--models-max", "2",
    "--host", "127.0.0.1",
    "--port", "8081",
    "--api-key", $apiKey,
    "-c", "16384",
    "-ngl", "999",
    "-fa", "on",
    "--jinja",
    "--metrics",
    "--sleep-idle-seconds", "900"
)

Write-Host "Starting llama-server (router mode)..."
Write-Host "  models dir : $modelDir"
Write-Host "  listen     : http://127.0.0.1:8081 (loopback only)"
Write-Host "  gateway    : http://0.0.0.0:8088"
Write-Host ""

& $exe @args
