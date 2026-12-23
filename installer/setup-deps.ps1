param(
  [Parameter(Mandatory=$true)][string]$AppDir,
  [Parameter(Mandatory=$true)][string]$ModelsDir
)

$ErrorActionPreference = 'Continue'
Write-Host "=== Configurando Claude Local Gateway ===" -ForegroundColor Cyan

# 1. Verificar/Instalar Node.js LTS
$nodeExe = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeExe -and (Test-Path "C:\Program Files\nodejs\node.exe")) {
  $env:Path += ";C:\Program Files\nodejs"
  $nodeExe = Get-Command node -ErrorAction SilentlyContinue
}
if (-not $nodeExe) {
  Write-Host "[1/3] Instalando Node.js LTS via winget..." -ForegroundColor Yellow
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  $env:Path += ";C:\Program Files\nodejs"
} else {
  Write-Host "[1/3] Node.js OK ($($nodeExe.Source))" -ForegroundColor Green
}

# 2. Verificar/Instalar llama.cpp (llama-server)
$llamaFound = Get-Command llama-server -ErrorAction SilentlyContinue
if (-not $llamaFound) {
  $wingetPkgs = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
  if (Test-Path $wingetPkgs) {
    $llamaFound = Get-ChildItem $wingetPkgs -Directory -Filter "ggml.llamacpp*" -ErrorAction SilentlyContinue |
      ForEach-Object { Join-Path $_.FullName "llama-server.exe" } |
      Where-Object { Test-Path $_ } | Select-Object -First 1
  }
}
if (-not $llamaFound) {
  Write-Host "[2/3] Instalando llama.cpp (llama-server) via winget..." -ForegroundColor Yellow
  winget install --id ggml.llamacpp -e --accept-source-agreements --accept-package-agreements
} else {
  Write-Host "[2/3] llama.cpp OK" -ForegroundColor Green
}

# 3. Criar pasta de modelos e gerar/atualizar config.json
if (-not (Test-Path $ModelsDir)) {
  New-Item -ItemType Directory -Path $ModelsDir -Force | Out-Null
}

$cfgPath = Join-Path $AppDir "config.json"
if (Test-Path $cfgPath) {
  Write-Host "[3/3] Atualizando modelsDir no config.json existente..." -ForegroundColor Green
  $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $cfg.modelsDir = $ModelsDir
  $json = $cfg | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($cfgPath, $json, (New-Object System.Text.UTF8Encoding($false)))
} else {
  Write-Host "[3/3] Criando config.json inicial..." -ForegroundColor Green
  $bytes = New-Object Byte[] 20
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $apiKey = "local-gw-" + (-join ($bytes | ForEach-Object { "{0:x2}" -f $_ }))

  $firstGguf = Get-ChildItem -Path $ModelsDir -Recurse -File -Filter "*.gguf" -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notlike "mmproj*" } |
    Select-Object -First 1
  $defaultModel = if ($firstGguf) { $firstGguf.FullName.Substring($ModelsDir.TrimEnd('\').Length + 1) } else { "" }

  $cfg = @{
    port = 4000
    llamaPort = 4001
    apiKey = $apiKey
    modelsDir = $ModelsDir
    llamaServerPath = ""
    ctxSize = 0
    gpuLayers = -1
    slots = @{
      opus = @{ provider = "local"; model = $defaultModel }
      sonnet = @{ provider = "local"; model = $defaultModel }
      haiku = @{ provider = "local"; model = $defaultModel }
      codex = @{ provider = "local"; model = $defaultModel }
    }
    providers = @(
      @{ id = "nvidia"; name = "NVIDIA NIM"; baseUrl = "https://integrate.api.nvidia.com/v1"; apiKey = ""; enabled = $false; models = @() },
      @{ id = "google"; name = "Google Gemini"; baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai"; apiKey = ""; enabled = $false; models = @() }
    )
  }
  $json = $cfg | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($cfgPath, $json, (New-Object System.Text.UTF8Encoding($false)))
  [Environment]::SetEnvironmentVariable("LOCAL_GATEWAY_KEY", $apiKey, "User")
}

Write-Host "Instalacao concluida!" -ForegroundColor Green
