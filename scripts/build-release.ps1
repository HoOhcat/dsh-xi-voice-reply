$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$pluginRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$package = Get-Content -LiteralPath (Join-Path $pluginRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $package.version
$distDir = Join-Path $pluginRoot 'dist'
$stageRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('dsh-reply-voice-release-' + [guid]::NewGuid().ToString('N'))

function Copy-RelativePath {
    param(
        [Parameter(Mandatory = $true)][string]$SourceRoot,
        [Parameter(Mandatory = $true)][string]$DestinationRoot,
        [Parameter(Mandatory = $true)][string]$RelativePath
    )

    $source = Join-Path $SourceRoot $RelativePath
    $destination = Join-Path $DestinationRoot $RelativePath
    if (-not (Test-Path -LiteralPath $source)) {
        throw "Required release input is missing: $RelativePath"
    }

    $parent = Split-Path -Parent $destination
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
    Copy-Item -LiteralPath $source -Destination $destination -Recurse -Force
}

function New-ZipArchive {
    param(
        [Parameter(Mandatory = $true)][string]$SourceDirectory,
        [Parameter(Mandatory = $true)][string]$Destination,
        [Parameter(Mandatory = $true)][System.IO.Compression.CompressionLevel]$Level
    )

    if (Test-Path -LiteralPath $Destination) {
        Remove-Item -LiteralPath $Destination -Force
    }
    [System.IO.Compression.ZipFile]::CreateFromDirectory($SourceDirectory, $Destination, $Level, $false)
}

New-Item -ItemType Directory -Force -Path $distDir, $stageRoot | Out-Null

try {
    $pluginStage = Join-Path $stageRoot 'plugin'
    $baseModelsStage = Join-Path $stageRoot 'base-models'
    $citlaliStage = Join-Path $stageRoot 'citlali-v2'
    New-Item -ItemType Directory -Force -Path $pluginStage, $baseModelsStage, $citlaliStage | Out-Null

    foreach ($file in @('package.json', 'cordis.patch.yml', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md')) {
        Copy-RelativePath -SourceRoot $pluginRoot -DestinationRoot $pluginStage -RelativePath $file
    }
    foreach ($directory in @('lib', 'licenses', 'cpu', 'skills')) {
        Copy-RelativePath -SourceRoot $pluginRoot -DestinationRoot $pluginStage -RelativePath $directory
    }

    $excludedExtensions = @('.ckpt', '.pth', '.onnx', '.wav', '.pyc', '.pyo')
    Get-ChildItem -LiteralPath $pluginStage -Recurse -Force -File | Where-Object {
        $relative = $_.FullName.Substring($pluginStage.Length + 1)
        $excludedExtensions -contains $_.Extension.ToLowerInvariant() -or
        $relative -match '(^|[\\/])__pycache__([\\/]|$)' -or
        ($relative -match '^cpu[\\/]GPT-SoVITS[\\/]GPT_SoVITS[\\/]pretrained_models[\\/]' -and $_.Extension -ieq '.bin')
    } | Remove-Item -Force

    Get-ChildItem -LiteralPath $pluginStage -Recurse -Force -Directory | Sort-Object {
        $_.FullName.Length
    } -Descending | Where-Object {
        -not (Get-ChildItem -LiteralPath $_.FullName -Force | Select-Object -First 1)
    } | Remove-Item -Force

    foreach ($relative in @(
        'cpu/GPT-SoVITS/GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large',
        'cpu/GPT-SoVITS/GPT_SoVITS/pretrained_models/chinese-hubert-base',
        'cpu/GPT-SoVITS/GPT_SoVITS/pretrained_models/fast_langdetect',
        'cpu/GPT-SoVITS/GPT_SoVITS/text/G2PWModel/g2pW.onnx'
    )) {
        Copy-RelativePath -SourceRoot $pluginRoot -DestinationRoot $baseModelsStage -RelativePath $relative
    }
    Copy-RelativePath -SourceRoot $pluginRoot -DestinationRoot $baseModelsStage -RelativePath 'THIRD_PARTY_NOTICES.md'
    Copy-RelativePath -SourceRoot $pluginRoot -DestinationRoot $baseModelsStage -RelativePath 'cpu/GPT-SoVITS/LICENSE'
    Copy-RelativePath -SourceRoot $pluginRoot -DestinationRoot $baseModelsStage -RelativePath 'licenses'

    foreach ($relative in @(
        'cpu/GPT-SoVITS/GPT_weights_v2/citlali-e15.ckpt',
        'cpu/GPT-SoVITS/SoVITS_weights_v2/citlali_e20_s480.pth',
        'cpu/reference/citlali.wav'
    )) {
        Copy-RelativePath -SourceRoot $pluginRoot -DestinationRoot $citlaliStage -RelativePath $relative
    }
    Copy-RelativePath -SourceRoot $pluginRoot -DestinationRoot $citlaliStage -RelativePath 'THIRD_PARTY_NOTICES.md'
    Copy-RelativePath -SourceRoot $pluginRoot -DestinationRoot $citlaliStage -RelativePath 'licenses'

    $pluginArchive = Join-Path $distDir "dsh-reply-voice-v$version-plugin.zip"
    $baseModelsArchive = Join-Path $distDir "dsh-reply-voice-v$version-base-models.zip"
    $citlaliArchive = Join-Path $distDir "dsh-reply-voice-v$version-citlali-v2.zip"

    New-ZipArchive -SourceDirectory $pluginStage -Destination $pluginArchive -Level Optimal
    New-ZipArchive -SourceDirectory $baseModelsStage -Destination $baseModelsArchive -Level NoCompression
    New-ZipArchive -SourceDirectory $citlaliStage -Destination $citlaliArchive -Level NoCompression

    $archivePaths = @($pluginArchive, $baseModelsArchive, $citlaliArchive)
    $checksumLines = foreach ($archive in $archivePaths) {
        $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
        "$hash  $(Split-Path -Leaf $archive)"
    }
    Set-Content -LiteralPath (Join-Path $distDir 'SHA256SUMS.txt') -Value $checksumLines -Encoding ASCII

    Get-ChildItem -LiteralPath $distDir -File | Sort-Object Name | Select-Object Name, Length
}
finally {
    if (Test-Path -LiteralPath $stageRoot) {
        Remove-Item -LiteralPath $stageRoot -Recurse -Force
    }
}
