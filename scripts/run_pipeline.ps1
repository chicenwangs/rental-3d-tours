<#
.SYNOPSIS
    End-to-end local 3DGS rental tour pipeline orchestrator (Windows PowerShell 5.1).

.DESCRIPTION
    Automates all 6 local stages for a listing slug under listings\<Listing>\:
      Stage 0/1 : Automated QA gate + ffmpeg 4fps <=1024px + 80-bucket sharpness extractor + poster.jpg
      Stage 2   : COLMAP 4.2.1 CUDA SfM (feature_extractor -> exhaustive_matcher ->
                  view_graph_calibrator -> global_mapper, with automatic mapper fallback if <85% register)
      Stage 2b  : pycolmap.Sim3d Three.js Y-up/floor alignment -> isolated work\brush_input\ + tour.json
      Stage 3   : Brush v0.3.0 headless 3DGS training (4 GB VRAM safe defaults)
      Stage 4   : splat-transform cleanup & SPZ v4 compression (optional -Sog directly from room_raw.ply)
      Stage 5   : QR code + FB Marketplace/Mudah cover badge (generate_badge.mjs)
      Stage 6   : Optional -DeployToViewer copy to viewer\public\tours\<Listing>\

.EXAMPLE
    .\scripts\run_pipeline.ps1 -Listing pilot-room -DryRun

.EXAMPLE
    .\scripts\run_pipeline.ps1 -Listing pilot-room -Title "Master Room - Subang Jaya" -DeployToViewer
#>

[CmdletBinding()]
param(
    [string]$Listing = "pilot-room",
    [string]$Video = "",
    [string]$Title = "",
    [string]$TourUrl = "",
    [int]$FrameCount = 80,
    [int]$MaxResolution = 1024,
    [int]$Steps = 15000,
    [int]$MaxSplats = 400000,
    [double]$EyeHeight = 1.35,
    [switch]$ForceQA,
    [switch]$Sog,
    [switch]$SkipFloaters,
    [ValidateSet("", "vulkan", "d3d12")]
    [string]$GpuBackend = "",
    [switch]$QrOnBadge,
    [switch]$SkipBadge,
    [switch]$DeployToViewer,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ScriptsDir = Join-Path $RepoRoot "scripts"
$ListingRoot = Join-Path (Join-Path $RepoRoot "listings") $Listing
$InputDir = Join-Path $ListingRoot "input"
$WorkDir = Join-Path $ListingRoot "work"
$OutputDir = Join-Path $ListingRoot "output"

if ([string]::IsNullOrWhiteSpace($Title)) {
    $textInfo = (Get-Culture).TextInfo
    $Title = $textInfo.ToTitleCase(($Listing -replace "[-_]+", " ").Trim())
}
if ([string]::IsNullOrWhiteSpace($TourUrl)) {
    $TourUrl = "https://tours.example.com/tour/$Listing"
}

function Write-Banner {
    param([string]$Message)
    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Cyan
    Write-Host " $Message" -ForegroundColor Cyan
    Write-Host "============================================================" -ForegroundColor Cyan
}

function Find-Executable {
    param(
        [string]$Label,
        [string[]]$CommandNames,
        [string[]]$SearchPaths
    )

    foreach ($cmdName in $CommandNames) {
        $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) {
            return $cmd.Source
        }
    }

    foreach ($pathPattern in $SearchPaths) {
        if ([string]::IsNullOrWhiteSpace($pathPattern)) { continue }
        if (Test-Path $pathPattern -PathType Leaf) {
            return (Resolve-Path $pathPattern).Path
        }
        if (Test-Path $pathPattern -PathType Container) {
            foreach ($cmdName in $CommandNames) {
                $found = Get-ChildItem -Path $pathPattern -Filter $cmdName -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($found) {
                    return $found.FullName
                }
            }
        }
        else {
            # Support wildcard patterns (e.g., WinGet package folders)
            $resolved = Get-Item -Path $pathPattern -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($resolved -and (Test-Path $resolved.FullName -PathType Leaf)) {
                return $resolved.FullName
            }
        }
    }

    return $null
}

function Format-CommandPreview {
    param(
        [string]$Exe,
        [string[]]$ArgList
    )
    $parts = @()
    if ($Exe -match "\s") { $parts += "`"$Exe`"" } else { $parts += $Exe }
    foreach ($a in $ArgList) {
        if ($a -match "\s") { $parts += "`"$a`"" } else { $parts += $a }
    }
    return ($parts -join " ")
}

function Invoke-PipelineCommand {
    param(
        [string]$StepName,
        [string]$Exe,
        [string[]]$ArgList,
        [switch]$AllowNonZero
    )
    $preview = Format-CommandPreview -Exe $Exe -ArgList $ArgList
    Write-Host "[$StepName] $preview" -ForegroundColor Gray

    if ($DryRun) {
        return 0
    }

    & $Exe @ArgList
    $code = $LASTEXITCODE
    if (-not $AllowNonZero -and $code -ne 0) {
        throw "$StepName failed with exit code $code."
    }
    return $code
}

function Get-BestColmapModel {
    param(
        [string]$PythonExe,
        [string]$ModelsRoot
    )
    if (-not (Test-Path $ModelsRoot)) {
        return $null
    }

    $pySnippet = @'
import json, pathlib, sys
import pycolmap

root = pathlib.Path(sys.argv[1])
best_dir = None
best_count = -1
for sub in sorted(root.iterdir()):
    if not sub.is_dir():
        continue
    if not ((sub / "cameras.bin").is_file() or (sub / "cameras.txt").is_file()):
        continue
    try:
        r = pycolmap.Reconstruction(str(sub))
        cnt = sum(1 for img in r.images.values() if (img.has_pose() if callable(getattr(img, "has_pose", True)) else getattr(img, "has_pose", True)))
        if cnt > best_count:
            best_count = cnt
            best_dir = str(sub.resolve())
    except Exception:
        pass
print(json.dumps({"dir": best_dir, "registered": best_count}))
'@
    $raw = & $PythonExe -c $pySnippet $ModelsRoot
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($raw)) {
        return $null
    }
    return ($raw | ConvertFrom-Json)
}

function Get-RoomBoundsArg {
    param([string]$TourJsonPath)
    if (-not (Test-Path $TourJsonPath)) {
        return "-3.5,-0.15,-3.5,3.5,2.8,3.5"
    }
    $tour = Get-Content -Raw -Path $TourJsonPath | ConvertFrom-Json
    $min = $tour.roomBounds.min
    $max = $tour.roomBounds.max
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $vals = @(
        ([double]$min[0]).ToString("0.###", $inv),
        ([double]$min[1]).ToString("0.###", $inv),
        ([double]$min[2]).ToString("0.###", $inv),
        ([double]$max[0]).ToString("0.###", $inv),
        ([double]$max[1]).ToString("0.###", $inv),
        ([double]$max[2]).ToString("0.###", $inv)
    )
    return ($vals -join ",")
}

# ---------------------------------------------------------------------------
# 1. Discover Tools
# ---------------------------------------------------------------------------
Write-Banner "Rental 3D Tours Pipeline - Listing: $Listing $(if ($DryRun) { '(DRY RUN)' })"

$WinGetLinks = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links"
$WinGetPkgs = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"

$FfmpegExe = Find-Executable -Label "ffmpeg" `
    -CommandNames @("ffmpeg.exe", "ffmpeg") `
    -SearchPaths @(
        (Join-Path $WinGetLinks "ffmpeg.exe"),
        (Join-Path $WinGetPkgs "Gyan.FFmpeg*\*\bin\ffmpeg.exe"),
        "C:\Tools\ffmpeg"
    )

$FfprobeExe = Find-Executable -Label "ffprobe" `
    -CommandNames @("ffprobe.exe", "ffprobe") `
    -SearchPaths @(
        (Join-Path $WinGetLinks "ffprobe.exe"),
        (Join-Path $WinGetPkgs "Gyan.FFmpeg*\*\bin\ffprobe.exe"),
        "C:\Tools\ffmpeg"
    )

$ColmapExe = Find-Executable -Label "colmap" `
    -CommandNames @("colmap.exe") `
    -SearchPaths @("C:\Tools\colmap\bin\colmap.exe", "C:\Tools\colmap")

$BrushExe = Find-Executable -Label "brush" `
    -CommandNames @("brush_app.exe") `
    -SearchPaths @("C:\Tools\brush\brush_app.exe", "C:\Tools\brush")

$PythonExe = Find-Executable -Label "python" `
    -CommandNames @("python.exe", "python") `
    -SearchPaths @((Join-Path $RepoRoot ".venv\Scripts\python.exe"))
$VenvPython = Join-Path $RepoRoot ".venv\Scripts\python.exe"
if (Test-Path $VenvPython) {
    $PythonExe = (Resolve-Path $VenvPython).Path
}

$NodeExe = Find-Executable -Label "node" -CommandNames @("node.exe", "node") -SearchPaths @()

$LocalSplatTransform = Join-Path $ScriptsDir "node_modules\.bin\splat-transform.cmd"
if (Test-Path $LocalSplatTransform) {
    $SplatTransformExe = (Resolve-Path $LocalSplatTransform).Path
}
else {
    $SplatTransformExe = Find-Executable -Label "splat-transform" `
        -CommandNames @("splat-transform.cmd", "splat-transform") `
        -SearchPaths @()
}

$ToolMap = [ordered]@{
    "ffmpeg"          = $FfmpegExe
    "ffprobe"         = $FfprobeExe
    "colmap.exe"      = $ColmapExe
    "brush_app.exe"   = $BrushExe
    "python (.venv)"  = $PythonExe
    "node"            = $NodeExe
    "splat-transform" = $SplatTransformExe
}

$missingTools = @()
foreach ($key in $ToolMap.Keys) {
    $val = $ToolMap[$key]
    if ($val) {
        Write-Host ("  [OK]      {0,-16} -> {1}" -f $key, $val) -ForegroundColor Green
    }
    else {
        Write-Host ("  [MISSING] {0,-16}" -f $key) -ForegroundColor Yellow
        $missingTools += $key
    }
}

if ($missingTools.Count -gt 0 -and -not $DryRun) {
    throw "Missing required tools: $($missingTools -join ', '). Install them or check PATH / C:\Tools\ before running."
}

# Provide safe placeholders during -DryRun if a binary is not installed yet
if (-not $FfmpegExe) { $FfmpegExe = "ffmpeg" }
if (-not $FfprobeExe) { $FfprobeExe = "ffprobe" }
if (-not $ColmapExe) { $ColmapExe = "colmap.exe" }
if (-not $BrushExe) { $BrushExe = "brush_app.exe" }
if (-not $PythonExe) { $PythonExe = $VenvPython }
if (-not $NodeExe) { $NodeExe = "node" }
if (-not $SplatTransformExe) { $SplatTransformExe = $LocalSplatTransform }

# ---------------------------------------------------------------------------
# 2. Resolve Input Video & Listing Paths
# ---------------------------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($Video)) {
    $defaultRaw = Join-Path $InputDir "raw.mp4"
    if (Test-Path $defaultRaw) {
        $Video = $defaultRaw
    }
    elseif (Test-Path $InputDir) {
        $foundVid = Get-ChildItem -Path $InputDir -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Extension -in @(".mp4", ".mov", ".mkv", ".avi", ".m4v") } |
            Select-Object -First 1
        if ($foundVid) {
            $Video = $foundVid.FullName
        }
        else {
            $Video = $defaultRaw
        }
    }
    else {
        $Video = $defaultRaw
    }
}

if (-not (Test-Path $Video) -and -not $DryRun) {
    throw "Input video not found at '$Video'. Drop raw.mp4 into '$InputDir' or pass -Video <path>."
}

$ImagesDir = Join-Path $WorkDir "images"
$QaReportPath = Join-Path $WorkDir "qa_report.json"
$DbPath = Join-Path $WorkDir "database.db"
$SfmRawDir = Join-Path $WorkDir "sfm_raw"
$SfmIncDir = Join-Path $WorkDir "sfm_raw_incremental"
$BrushInputDir = Join-Path $WorkDir "brush_input"
$BrushRawOutDir = Join-Path $WorkDir "raw"
$RawPlyPath = Join-Path $BrushRawOutDir "room_raw.ply"

$TourJsonPath = Join-Path $OutputDir "tour.json"
$PosterPath = Join-Path $OutputDir "poster.jpg"
$SpzPath = Join-Path $OutputDir "room.spz"
$SogPath = Join-Path $OutputDir "room.sog"

Write-Host ""
Write-Host "  Listing  : $Listing ($Title)"
Write-Host "  Video    : $Video"
Write-Host "  Work Dir : $WorkDir"
Write-Host "  Out Dir  : $OutputDir"

if (-not $DryRun) {
    New-Item -ItemType Directory -Force -Path $InputDir, $WorkDir, $OutputDir, $SfmRawDir, $BrushRawOutDir | Out-Null
}

$stopwatch = [System.Diagnostics.Stopwatch]::StartNew()

# ---------------------------------------------------------------------------
# Stage 0 & 1: Automated QA Gate + 80-Bucket Sharp Frame Extraction
# ---------------------------------------------------------------------------
Write-Banner "Stage 0 & 1: QA Gate + Sharp Frame Extraction ($FrameCount frames, <= ${MaxResolution}px)"

$qaArgs = @(
    (Join-Path $ScriptsDir "qa_and_extract.py"),
    "--video", $Video,
    "--out", $ImagesDir,
    "--poster", $PosterPath,
    "--qa-report", $QaReportPath,
    "--count", "$FrameCount",
    "--max-size", "$MaxResolution",
    "--ffmpeg", $FfmpegExe,
    "--ffprobe", $FfprobeExe
)
if ($ForceQA) { $qaArgs += "--force" }

$qaCode = Invoke-PipelineCommand -StepName "Stage 0/1" -Exe $PythonExe -ArgList $qaArgs -AllowNonZero
if (-not $DryRun) {
    if ($qaCode -eq 2) {
        throw "Stage 0 QA rejected the video (exit 2). Review '$QaReportPath' or re-run with -ForceQA to override."
    }
    elseif ($qaCode -ne 0) {
        throw "qa_and_extract.py failed with exit code $qaCode."
    }
}

# ---------------------------------------------------------------------------
# Stage 2: COLMAP 4.2.1 CUDA SfM (global_mapper + automatic mapper fallback)
# ---------------------------------------------------------------------------
Write-Banner "Stage 2: COLMAP 4.2.1 CUDA SfM"

if (-not $DryRun) {
    # Clean stale DB and SfM outputs so re-runs are deterministic
    foreach ($staleDb in @($DbPath, "$DbPath-shm", "$DbPath-wal")) {
        if (Test-Path $staleDb) { Remove-Item -Force $staleDb }
    }
    if (Test-Path $SfmRawDir) { Remove-Item -Recurse -Force $SfmRawDir }
    if (Test-Path $SfmIncDir) { Remove-Item -Recurse -Force $SfmIncDir }
    New-Item -ItemType Directory -Force -Path $SfmRawDir | Out-Null
}

# Verified COLMAP 4.2.1 flags (--FeatureExtraction.use_gpu 1, NOT --SiftExtraction.use_gpu)
Invoke-PipelineCommand -StepName "COLMAP feature_extractor" -Exe $ColmapExe -ArgList @(
    "feature_extractor",
    "--database_path", $DbPath,
    "--image_path", $ImagesDir,
    "--ImageReader.single_camera", "1",
    "--ImageReader.camera_model", "SIMPLE_RADIAL",
    "--FeatureExtraction.use_gpu", "1",
    "--SiftExtraction.peak_threshold", "0.004",
    "--SiftExtraction.estimate_affine_shape", "0",
    "--SiftExtraction.max_num_features", "8192"
) | Out-Null

# Verified COLMAP 4.2.1 flag (--FeatureMatching.use_gpu 1, NOT --SiftMatching.use_gpu)
Invoke-PipelineCommand -StepName "COLMAP exhaustive_matcher" -Exe $ColmapExe -ArgList @(
    "exhaustive_matcher",
    "--database_path", $DbPath,
    "--FeatureMatching.use_gpu", "1"
) | Out-Null

# Verified COLMAP 4.2.1: view_graph_calibrator takes --database_path ONLY (NO --image_path!)
Invoke-PipelineCommand -StepName "COLMAP view_graph_calibrator" -Exe $ColmapExe -ArgList @(
    "view_graph_calibrator",
    "--database_path", $DbPath
) | Out-Null

# Verified COLMAP 4.2.1: --output_path must exist beforehand; writes 0/ inside it
$gmCode = Invoke-PipelineCommand -StepName "COLMAP global_mapper" -Exe $ColmapExe -ArgList @(
    "global_mapper",
    "--database_path", $DbPath,
    "--image_path", $ImagesDir,
    "--output_path", $SfmRawDir
) -AllowNonZero

$BestSparseDir = Join-Path $SfmRawDir "0"

if (-not $DryRun) {
    $totalFrames = (Get-ChildItem -Path $ImagesDir -Filter "frame_*.jpg" -File | Measure-Object).Count
    $gmBest = if ($gmCode -eq 0) { Get-BestColmapModel -PythonExe $PythonExe -ModelsRoot $SfmRawDir } else { $null }
    $gmReg = if ($gmBest -and $gmBest.dir) { [int]$gmBest.registered } else { 0 }
    $gmRatio = if ($totalFrames -gt 0) { $gmReg / [double]$totalFrames } else { 0.0 }

    Write-Host ("  [SfM] global_mapper registered {0}/{1} frames ({2:P0})" -f $gmReg, $totalFrames, $gmRatio) -ForegroundColor Cyan

    if ($gmRatio -lt 0.85) {
        Write-Host "  [WARN] global_mapper registered <85% frames; running incremental COLMAP mapper fallback..." -ForegroundColor Yellow
        New-Item -ItemType Directory -Force -Path $SfmIncDir | Out-Null
        $incCode = Invoke-PipelineCommand -StepName "COLMAP mapper (fallback)" -Exe $ColmapExe -ArgList @(
            "mapper",
            "--database_path", $DbPath,
            "--image_path", $ImagesDir,
            "--output_path", $SfmIncDir
        ) -AllowNonZero

        $incBest = if ($incCode -eq 0) { Get-BestColmapModel -PythonExe $PythonExe -ModelsRoot $SfmIncDir } else { $null }
        $incReg = if ($incBest -and $incBest.dir) { [int]$incBest.registered } else { 0 }
        Write-Host ("  [SfM] incremental mapper registered {0}/{1} frames" -f $incReg, $totalFrames) -ForegroundColor Cyan

        if ($incReg -gt $gmReg -and $incBest -and $incBest.dir) {
            $BestSparseDir = $incBest.dir
            Write-Host "  [SfM] Using incremental mapper model: $BestSparseDir" -ForegroundColor Green
        }
        elseif ($gmBest -and $gmBest.dir) {
            $BestSparseDir = $gmBest.dir
            Write-Host "  [SfM] Keeping global_mapper model: $BestSparseDir" -ForegroundColor Green
        }
        else {
            throw "Both global_mapper and incremental mapper failed to produce a valid reconstruction."
        }
    }
    elseif ($gmBest -and $gmBest.dir) {
        $BestSparseDir = $gmBest.dir
    }
    else {
        throw "COLMAP global_mapper produced no valid model in '$SfmRawDir'."
    }
}

# ---------------------------------------------------------------------------
# Stage 2b: pycolmap.Sim3d Alignment + Isolated brush_input/ + tour.json
# ---------------------------------------------------------------------------
Write-Banner "Stage 2b: Three.js Y-up Alignment + Isolated Brush Input + tour.json"

Invoke-PipelineCommand -StepName "Stage 2b align_and_path" -Exe $PythonExe -ArgList @(
    (Join-Path $ScriptsDir "align_and_path.py"),
    "--images", $ImagesDir,
    "--sparse", $BestSparseDir,
    "--out-brush-dir", $BrushInputDir,
    "--out-tour", $TourJsonPath,
    "--slug", $Listing,
    "--title", $Title,
    "--eye-height", $EyeHeight.ToString("0.##", [System.Globalization.CultureInfo]::InvariantCulture)
) | Out-Null

# ---------------------------------------------------------------------------
# Stage 3: Brush v0.3.0 Headless 3DGS Training (GTX 1650 4 GB VRAM Safe)
# ---------------------------------------------------------------------------
Write-Banner "Stage 3: Brush v0.3.0 Training ($Steps steps, $MaxSplats max splats, SH=1)"
Write-Host "  Tip: Close Chrome/GPU-heavy apps on 4 GB VRAM (GTX 1650) for peak stability." -ForegroundColor DarkYellow

Invoke-PipelineCommand -StepName "Stage 3 Brush" -Exe $BrushExe -ArgList @(
    $BrushInputDir,
    "--total-steps", "$Steps",
    "--export-every", "$Steps",
    "--max-splats", "$MaxSplats",
    "--sh-degree", "1",
    "--max-resolution", "$MaxResolution",
    "--export-path", $BrushRawOutDir,
    "--export-name", "room_raw.ply"
) | Out-Null

# ---------------------------------------------------------------------------
# Stage 4: splat-transform Cleanup & SPZ v4 Compression (+ Optional SOG)
# ---------------------------------------------------------------------------
Write-Banner "Stage 4: Cleanup & Compression (splat-transform -> SPZ v4)"

$RoomBbox = Get-RoomBoundsArg -TourJsonPath $TourJsonPath
Write-Host "  Room bounds crop (-B): $RoomBbox" -ForegroundColor Cyan

function Invoke-SplatTransformExport {
    param(
        [string]$FormatLabel,
        [string]$InputPly,
        [string]$OutputFile,
        [string]$BboxArg
    )

    function Build-BaseArgs {
        param(
            [bool]$IncludeFloaters,
            [string]$Backend,
            [bool]$UseCpu
        )
        $list = @(
            "-w",
            $InputPly,
            "--filter-nan",
            "-B", $BboxArg
        )
        if ($IncludeFloaters) {
            $list += @("--filter-floaters", "0.05,0.1,0.004")
        }
        $list += @(
            "-V", "opacity,gt,0.08",
            "--filter-harmonics", "1"
        )
        if ($UseCpu) {
            $list += @("-g", "cpu")
        }
        elseif (-not [string]::IsNullOrWhiteSpace($Backend)) {
            $list += @("--gpu-backend", $Backend)
        }
        $list += $OutputFile
        return $list
    }

    if ($SkipFloaters) {
        $cpuArgs = Build-BaseArgs -IncludeFloaters $false -Backend "" -UseCpu $true
        Invoke-PipelineCommand -StepName "Stage 4 splat-transform ($FormatLabel, no-floaters CPU)" -Exe $SplatTransformExe -ArgList $cpuArgs | Out-Null
        return
    }

    $primaryArgs = Build-BaseArgs -IncludeFloaters $true -Backend $GpuBackend -UseCpu $false
    $code = Invoke-PipelineCommand -StepName "Stage 4 splat-transform ($FormatLabel)" -Exe $SplatTransformExe -ArgList $primaryArgs -AllowNonZero
    if ($DryRun -or $code -eq 0) {
        return
    }

    # Retry #1: Vulkan backend workaround for Windows Dawn D3D12 bugs (keeps GPU floater voxelization)
    if ($GpuBackend -ne "vulkan") {
        Write-Host "  [WARN] $FormatLabel GPU run failed (exit $code); retrying with --gpu-backend vulkan..." -ForegroundColor Yellow
        $vkArgs = Build-BaseArgs -IncludeFloaters $true -Backend "vulkan" -UseCpu $false
        $code = Invoke-PipelineCommand -StepName "Stage 4 splat-transform ($FormatLabel, vulkan)" -Exe $SplatTransformExe -ArgList $vkArgs -AllowNonZero
        if ($code -eq 0) {
            return
        }
    }

    # Retry #2: CPU fallback without --filter-floaters (since --filter-floaters is GPU-only)
    Write-Host "  [WARN] GPU floater voxelization unavailable (exit $code); falling back to -g cpu without --filter-floaters..." -ForegroundColor Yellow
    $fallbackArgs = Build-BaseArgs -IncludeFloaters $false -Backend "" -UseCpu $true
    Invoke-PipelineCommand -StepName "Stage 4 splat-transform ($FormatLabel, CPU fallback)" -Exe $SplatTransformExe -ArgList $fallbackArgs | Out-Null
}

Invoke-SplatTransformExport -FormatLabel "SPZ" -InputPly $RawPlyPath -OutputFile $SpzPath -BboxArg $RoomBbox

if ($Sog) {
    # Always encode .sog directly from room_raw.ply (never double-quantize from room.spz)
    Invoke-SplatTransformExport -FormatLabel "SOG fallback" -InputPly $RawPlyPath -OutputFile $SogPath -BboxArg $RoomBbox
}

if (-not $DryRun -and (Test-Path $SpzPath)) {
    $spzMb = [math]::Round((Get-Item $SpzPath).Length / 1MB, 2)
    Write-Host "  Output SPZ size: $spzMb MB ($SpzPath)" -ForegroundColor Green
    if ($spzMb -gt 8.0) {
        Write-Host "  [WARN] SPZ exceeds 8 MB mobile target. Consider -Sog or lowering -MaxSplats." -ForegroundColor Yellow
    }
}

# ---------------------------------------------------------------------------
# Stage 5: QR Code & Marketplace/Mudah Listing Cover Badge
# ---------------------------------------------------------------------------
if (-not $SkipBadge) {
    Write-Banner "Stage 5: QR Code & Listing Cover Badge"
    $badgeArgs = @(
        (Join-Path $ScriptsDir "generate_badge.mjs"),
        "--url", $TourUrl,
        "--out-dir", $OutputDir,
        "--photo", $PosterPath,
        "--title", $Title
    )
    if ($QrOnBadge) { $badgeArgs += "--qr-on-badge" }
    Invoke-PipelineCommand -StepName "Stage 5 generate_badge" -Exe $NodeExe -ArgList $badgeArgs | Out-Null
}

# ---------------------------------------------------------------------------
# Stage 6: Optional Deploy to Viewer (viewer\public\tours\<Listing>\)
# ---------------------------------------------------------------------------
if ($DeployToViewer) {
    Write-Banner "Stage 6: Copying Tour Bundle to viewer\public\tours\$Listing"
    $ViewerTourDir = Join-Path (Join-Path (Join-Path (Join-Path $RepoRoot "viewer") "public") "tours") $Listing
    $filesToCopy = @($SpzPath, $TourJsonPath, $PosterPath)
    if ($Sog) { $filesToCopy += $SogPath }

    if ($DryRun) {
        Write-Host "  [DRY RUN] Would create '$ViewerTourDir' and copy:" -ForegroundColor Gray
        foreach ($f in $filesToCopy) {
            Write-Host "    - $f" -ForegroundColor Gray
        }
    }
    else {
        New-Item -ItemType Directory -Force -Path $ViewerTourDir | Out-Null
        foreach ($f in $filesToCopy) {
            if (Test-Path $f) {
                Copy-Item -Force -Path $f -Destination $ViewerTourDir
                Write-Host "  Copied $(Split-Path $f -Leaf) -> $ViewerTourDir" -ForegroundColor Green
            }
            else {
                Write-Host "  [WARN] Skipped missing file: $f" -ForegroundColor Yellow
            }
        }
    }
}

$stopwatch.Stop()
Write-Banner "Pipeline Complete in $([math]::Round($stopwatch.Elapsed.TotalSeconds, 1))s $(if ($DryRun) { '(DRY RUN)' })"
Write-Host "  Outputs in: $OutputDir" -ForegroundColor Green
