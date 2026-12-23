# Downloads the local Piper TTS binary (Windows) and a Russian voice model into voice-proxy\tts\.
# Idempotent: existing files are kept unless -Force is given.
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\setup-tts.ps1 [-Voice irina|ruslan|dmitri] [-Quality low|medium] [-Force]
param(
    [ValidateSet("irina", "ruslan", "dmitri")][string]$Voice = "irina",
    [ValidateSet("low", "medium")][string]$Quality = "medium",
    [switch]$Force
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$root = Join-Path (Split-Path $PSScriptRoot -Parent) "tts"
$piperDir = Join-Path $root "piper"
$voicesDir = Join-Path $root "voices"
New-Item -ItemType Directory -Force -Path $piperDir, $voicesDir, (Join-Path $root "cache") | Out-Null

function Download-File([string]$Url, [string]$OutFile) {
    Write-Host "Downloading $Url"
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $OutFile -TimeoutSec 600
}

# --- Piper binary (MIT, rhasspy/piper) ---
$piperExe = Join-Path $piperDir "piper.exe"
if ($Force -or -not (Test-Path $piperExe)) {
    $zipUrl = "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip"
    $zip = Join-Path $root "piper_windows_amd64.zip"
    Download-File $zipUrl $zip
    $extract = Join-Path $root "piper-extract"
    if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
    Expand-Archive -Path $zip -DestinationPath $extract -Force
    # The zip contains a top-level "piper" folder holding piper.exe + espeak-ng-data.
    $inner = Get-ChildItem -Recurse $extract -Filter "piper.exe" | Select-Object -First 1
    if (-not $inner) { throw "piper.exe not found inside the downloaded archive." }
    Copy-Item -Recurse -Force (Join-Path $inner.DirectoryName "*") $piperDir
    Remove-Item $zip -Force
    Remove-Item $extract -Recurse -Force
    Write-Host "Piper installed to $piperDir"
} else {
    Write-Host "Piper already present, skipping (use -Force to reinstall)."
}

# --- Russian voice model (rhasspy/piper-voices) ---
$modelName = "ru_RU-$Voice-$Quality.onnx"
$modelPath = Join-Path $voicesDir $modelName
if ($Force -or -not (Test-Path $modelPath)) {
    $base = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ru/ru_RU/$Voice/$Quality/$modelName"
    Download-File $base $modelPath
    Download-File "$base.json" "$modelPath.json"
    Write-Host "Voice installed to $modelPath"
} else {
    Write-Host "Voice $modelName already present, skipping (use -Force to reinstall)."
}

# --- Source / licence note ---
$sources = Join-Path $root "SOURCES.md"
if (-not (Test-Path $sources)) {
    @"
# Local TTS assets — sources and licences

- **Piper** binary (Windows, release 2023.11.14-2): https://github.com/rhasspy/piper/releases/tag/2023.11.14-2
  Piper is MIT-licensed (see the LICENSE file in that repository).
- **Russian voice model** ``$modelName``: downloaded from the ``rhasspy/piper-voices`` dataset on Hugging Face
  (https://huggingface.co/rhasspy/piper-voices , path ru/ru_RU/$Voice/$Quality/). Voice licences are
  voice-specific — see the dataset card in that repository.
- Install/refresh with ``scripts/setup-tts.ps1`` (Windows) or ``scripts/setup-tts.sh`` (Linux).
"@ | Set-Content -Encoding UTF8 $sources
}

Write-Host ""
Write-Host "TTS assets ready under $root"
Write-Host "Restart the proxy (or it picks the files up on the next request). Verify: GET /api/v1/tts/status"
Write-Host "Optional env: Tts__Enabled=true (default), Tts__PiperPath, Tts__ModelPath, Tts__DefaultVoice=ru"
