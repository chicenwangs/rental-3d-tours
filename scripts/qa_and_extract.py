#!/usr/bin/env python3
"""
Stage 0 & Stage 1: Automated Video QA Gate + 80-Bucket Sharp Frame Extractor.

Runs ffprobe metadata checks and OpenCV frame analysis (Tenengrad + Laplacian
sharpness, luminance/50Hz flicker jump detection, orientation consistency,
static-frame detection), writes a structured JSON QA report, extracts up to
N (default 80) temporally bucketed sharp frames (<= 1024px) for COLMAP, and
exports the sharpest well-exposed entrance frame as poster.jpg.

Usage:
    python scripts/qa_and_extract.py \
        --video listings/pilot-room/input/raw.mp4 \
        --out listings/pilot-room/work/images \
        --poster listings/pilot-room/output/poster.jpg \
        --count 80 --max-size 1024
"""

from __future__ import annotations

import argparse
import json
import math
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np


@dataclass
class FrameMetrics:
    index: int
    path: Path
    width: int
    height: int
    laplacian: float
    tenengrad: float
    luma_mean: float
    luma_std: float
    diff_prev: float
    thumb: np.ndarray
    flicker_outlier: bool = False
    exposure_bad: bool = False
    sharpness_score: float = 0.0


def resolve_binary(preferred: str, fallback_name: str) -> str:
    """Resolve an executable path, checking explicit path first then PATH."""
    pref_path = Path(preferred)
    if pref_path.is_file():
        return str(pref_path)
    found = shutil.which(preferred) or shutil.which(fallback_name)
    if not found:
        raise FileNotFoundError(
            f"Could not find '{preferred}' on PATH. Install FFmpeg (e.g. `winget install --id Gyan.FFmpeg -e`)."
        )
    return found


def parse_fraction(frac: str | None) -> float:
    if not frac or frac == "0/0":
        return 0.0
    if "/" in frac:
        num_s, den_s = frac.split("/", 1)
        try:
            den = float(den_s)
            return float(num_s) / den if den != 0 else 0.0
        except ValueError:
            return 0.0
    try:
        return float(frac)
    except ValueError:
        return 0.0


def probe_video(video_path: Path, ffprobe_bin: str) -> dict[str, Any]:
    """Run ffprobe and extract normalized video metadata."""
    cmd = [
        ffprobe_bin,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(video_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe failed on {video_path}: {proc.stderr.strip()}")

    data = json.loads(proc.stdout)
    v_stream = next(
        (s for s in data.get("streams", []) if s.get("codec_type") == "video"),
        None,
    )
    if v_stream is None:
        raise RuntimeError(f"No video stream found in {video_path}")

    fmt = data.get("format", {})
    raw_w = int(v_stream.get("width") or 0)
    raw_h = int(v_stream.get("height") or 0)

    rotation = 0
    tags = v_stream.get("tags") or {}
    if "rotate" in tags:
        try:
            rotation = int(float(tags["rotate"]))
        except ValueError:
            rotation = 0
    else:
        for side in v_stream.get("side_data_list") or []:
            if "rotation" in side:
                try:
                    rotation = int(round(float(side["rotation"])))
                except ValueError:
                    rotation = 0
                break

    if abs(rotation) % 180 == 90:
        disp_w, disp_h = raw_h, raw_w
    else:
        disp_w, disp_h = raw_w, raw_h

    duration_s = 0.0
    for candidate in (v_stream.get("duration"), fmt.get("duration")):
        if candidate is not None:
            try:
                duration_s = float(candidate)
                if duration_s > 0:
                    break
            except ValueError:
                pass

    bitrate_bps = 0
    for candidate in (v_stream.get("bit_rate"), fmt.get("bit_rate")):
        if candidate is not None:
            try:
                bitrate_bps = int(float(candidate))
                if bitrate_bps > 0:
                    break
            except ValueError:
                pass
    if bitrate_bps == 0 and duration_s > 0 and video_path.exists():
        bitrate_bps = int((video_path.stat().st_size * 8) / duration_s)

    fps = parse_fraction(v_stream.get("avg_frame_rate")) or parse_fraction(
        v_stream.get("r_frame_rate")
    )

    return {
        "path": str(video_path.resolve()),
        "file_size_mb": round(video_path.stat().st_size / (1024 * 1024), 2),
        "codec": v_stream.get("codec_name", "unknown"),
        "raw_width": raw_w,
        "raw_height": raw_h,
        "width": disp_w,
        "height": disp_h,
        "rotation_deg": rotation,
        "duration_sec": round(duration_s, 2),
        "bitrate_mbps": round(bitrate_bps / 1_000_000, 2),
        "fps": round(fps, 2),
    }


def decode_candidate_frames(
    video_path: Path,
    temp_dir: Path,
    ffmpeg_bin: str,
    sample_fps: float,
    max_size: int,
) -> list[Path]:
    """Decode candidate frames via ffmpeg at sample_fps with longest edge <= max_size."""
    max_even = max(64, (max_size // 2) * 2)
    scale_filter = (
        f"fps={sample_fps:.4f},"
        f"scale='if(gte(iw,ih),trunc(min(iw,{max_even})/2)*2,-2)':"
        f"'if(gte(iw,ih),-2,trunc(min(ih,{max_even})/2)*2)'"
    )
    out_pattern = str(temp_dir / "cand_%05d.jpg")
    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        str(video_path),
        "-vf",
        scale_filter,
        "-q:v",
        "2",
        out_pattern,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg frame decode failed: {proc.stderr.strip()}")

    frames = sorted(temp_dir.glob("cand_*.jpg"))
    if not frames:
        raise RuntimeError("ffmpeg produced zero frames from input video.")
    return frames


def analyze_frames(frame_paths: list[Path]) -> tuple[list[FrameMetrics], dict[str, Any]]:
    """Compute Tenengrad, Laplacian, luminance/flicker jumps, and motion stats."""
    metrics: list[FrameMetrics] = []
    prev_thumb: np.ndarray | None = None
    dims_set: set[tuple[int, int]] = set()

    for idx, fpath in enumerate(frame_paths):
        img = cv2.imread(str(fpath), cv2.IMREAD_COLOR)
        if img is None:
            continue
        h, w = img.shape[:2]
        dims_set.add((w, h))

        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())

        gx = cv2.Sobel(gray, cv2.CV_64F, 1, 0, ksize=3)
        gy = cv2.Sobel(gray, cv2.CV_64F, 0, 1, ksize=3)
        tenengrad = float(np.mean(gx * gx + gy * gy))

        luma_mean = float(np.mean(gray))
        luma_std = float(np.std(gray))

        thumb = cv2.resize(gray, (64, 64), interpolation=cv2.INTER_AREA).astype(
            np.float32
        )
        diff_prev = (
            float(np.mean(np.abs(thumb - prev_thumb)))
            if prev_thumb is not None
            else 999.0
        )
        prev_thumb = thumb

        exposure_bad = luma_mean < 28.0 or luma_mean > 238.0 or luma_std < 12.0

        metrics.append(
            FrameMetrics(
                index=idx,
                path=fpath,
                width=w,
                height=h,
                laplacian=lap_var,
                tenengrad=tenengrad,
                luma_mean=luma_mean,
                luma_std=luma_std,
                diff_prev=diff_prev,
                thumb=thumb,
                exposure_bad=exposure_bad,
            )
        )

    if not metrics:
        raise RuntimeError("No readable candidate frames decoded from video.")

    # Normalize Tenengrad and Laplacian using robust 90th percentile scaling
    laps = np.array([m.laplacian for m in metrics], dtype=np.float64)
    tens = np.array([m.tenengrad for m in metrics], dtype=np.float64)
    lumas = np.array([m.luma_mean for m in metrics], dtype=np.float64)
    diffs = np.array([m.diff_prev for m in metrics[1:]], dtype=np.float64) if len(metrics) > 1 else np.array([10.0])

    lap_scale = max(float(np.percentile(laps, 90)), 1e-6)
    ten_scale = max(float(np.percentile(tens, 90)), 1e-6)

    # Detect local luminance spikes (50Hz AC LED flicker / harsh auto-exposure jumps)
    n = len(metrics)
    flicker_count = 0
    for i, m in enumerate(metrics):
        lo = max(0, i - 2)
        hi = min(n, i + 3)
        local_med = float(np.median(lumas[lo:hi]))
        local_dev = abs(m.luma_mean - local_med)
        step_prev = abs(m.luma_mean - lumas[i - 1]) if i > 0 else 0.0
        step_next = abs(m.luma_mean - lumas[i + 1]) if i + 1 < n else 0.0
        if local_dev > 14.0 or (step_prev > 18.0 and step_next > 18.0):
            m.flicker_outlier = True
            flicker_count += 1

        norm_ten = min(m.tenengrad / ten_scale, 2.5)
        norm_lap = min(m.laplacian / lap_scale, 2.5)
        m.sharpness_score = 0.6 * norm_ten + 0.4 * norm_lap

    static_frames = int(np.sum(diffs < 1.5)) if len(metrics) > 1 else 0
    static_ratio = static_frames / max(1, len(metrics) - 1)
    bad_exposure_count = sum(1 for m in metrics if m.exposure_bad)
    sharp_enough_ratio = float(np.mean(laps >= 35.0))

    summary = {
        "candidate_frames": len(metrics),
        "decoded_dimensions": [list(d) for d in sorted(dims_set)],
        "orientation_consistent": len(dims_set) == 1,
        "median_laplacian": round(float(np.median(laps)), 2),
        "p90_laplacian": round(float(np.percentile(laps, 90)), 2),
        "median_tenengrad": round(float(np.median(tens)), 2),
        "sharp_frame_ratio": round(sharp_enough_ratio, 3),
        "mean_luma": round(float(np.mean(lumas)), 2),
        "flicker_jump_frames": flicker_count,
        "flicker_ratio": round(flicker_count / max(1, n), 3),
        "bad_exposure_frames": bad_exposure_count,
        "static_frame_ratio": round(static_ratio, 3),
    }
    return metrics, summary


def evaluate_qa(meta: dict[str, Any], summary: dict[str, Any]) -> tuple[str, list[dict[str, Any]], list[str]]:
    """Evaluate Stage 0 QA checks and return (overall_status, checks, guidance_tips)."""
    checks: list[dict[str, Any]] = []
    tips: list[str] = []

    def add_check(name: str, status: str, value: Any, message: str, tip: str | None = None) -> None:
        checks.append({"name": name, "status": status, "value": value, "message": message})
        if tip and status in ("WARN", "FAIL"):
            tips.append(tip)

    # 1. Resolution
    min_dim = min(meta["width"], meta["height"])
    if min_dim < 480:
        add_check(
            "resolution",
            "FAIL",
            f"{meta['width']}x{meta['height']}",
            "Video resolution is below 480p; detail is too low for SfM/3DGS.",
            "Resend the original video as a WhatsApp Document (File) instead of regular compressed video.",
        )
    elif min_dim < 720:
        add_check(
            "resolution",
            "WARN",
            f"{meta['width']}x{meta['height']}",
            "Video resolution is below 720p; reconstruction sharpness may be softer.",
            "For best quality, record at 1080p and send as a WhatsApp Document.",
        )
    else:
        add_check(
            "resolution",
            "PASS",
            f"{meta['width']}x{meta['height']}",
            "Resolution meets >=720p requirement.",
        )

    # 2. Bitrate
    br = meta["bitrate_mbps"]
    if br < 1.0:
        add_check(
            "bitrate",
            "FAIL",
            f"{br:.2f} Mbps",
            "Bitrate is critically low (<1.0 Mbps), likely heavily re-compressed.",
            "Ask landlord to re-send the video via WhatsApp Document/File so original bitrate is preserved.",
        )
    elif br < 2.5:
        add_check(
            "bitrate",
            "WARN",
            f"{br:.2f} Mbps",
            "Bitrate is modest (<2.5 Mbps); some compression artifacts may appear.",
            "Send via WhatsApp Document/File to avoid compression.",
        )
    else:
        add_check("bitrate", "PASS", f"{br:.2f} Mbps", "Bitrate is healthy.")

    # 3. Duration
    dur = meta["duration_sec"]
    if dur < 15.0:
        add_check(
            "duration",
            "FAIL",
            f"{dur:.1f}s",
            "Walkthrough is too short (<15s) to cover a room with sufficient parallax.",
            "Film a slow 45-90 second loop walking along the room walls (0.5x ultrawide helps if available).",
        )
    elif dur < 30.0:
        add_check(
            "duration",
            "WARN",
            f"{dur:.1f}s",
            "Walkthrough is shorter than recommended 45-90s.",
            "Aim for 45-90 seconds walking slowly around the room perimeter.",
        )
    elif dur > 180.0:
        add_check(
            "duration",
            "WARN",
            f"{dur:.1f}s",
            "Walkthrough is longer than 3 minutes; temporal buckets will be spaced wider.",
            "Keep single-room walkthroughs around 45-90 seconds for optimal overlap.",
        )
    else:
        add_check("duration", "PASS", f"{dur:.1f}s", "Duration is within target range.")

    # 4. Orientation consistency
    if not summary["orientation_consistent"]:
        add_check(
            "orientation",
            "FAIL",
            summary["decoded_dimensions"],
            "Frame dimensions changed mid-video (phone flipped orientation).",
            "Keep phone orientation locked throughout the walkthrough.",
        )
    else:
        add_check(
            "orientation",
            "PASS",
            summary["decoded_dimensions"][0],
            "Consistent frame orientation across video.",
        )

    # 5. Sharpness / Blur
    med_lap = summary["median_laplacian"]
    sharp_ratio = summary["sharp_frame_ratio"]
    if med_lap < 20.0 or sharp_ratio < 0.25:
        add_check(
            "sharpness",
            "FAIL",
            f"median_lap={med_lap:.1f}, sharp_ratio={sharp_ratio:.0%}",
            "Severe motion blur or out-of-focus footage detected.",
            "Walk slower, keep both hands steady, and turn on all room lights before filming.",
        )
    elif med_lap < 50.0 or sharp_ratio < 0.60:
        add_check(
            "sharpness",
            "WARN",
            f"median_lap={med_lap:.1f}, sharp_ratio={sharp_ratio:.0%}",
            "Moderate blur on some frames; temporal bucket selector will pick sharpest frames.",
            "Slow down turns slightly and ensure room lights are switched on.",
        )
    else:
        add_check(
            "sharpness",
            "PASS",
            f"median_lap={med_lap:.1f}, sharp_ratio={sharp_ratio:.0%}",
            "Frame sharpness looks strong.",
        )

    # 6. Exposure & 50Hz AC LED flicker jumps
    flicker_ratio = summary["flicker_ratio"]
    bad_exp_ratio = summary["bad_exposure_frames"] / max(1, summary["candidate_frames"])
    if flicker_ratio > 0.25 or bad_exp_ratio > 0.35:
        add_check(
            "lighting_flicker",
            "WARN",
            f"flicker={flicker_ratio:.0%}, bad_exposure={bad_exp_ratio:.0%}",
            "Significant exposure swings or 50Hz LED flicker detected; outlier frames will be deprioritized.",
            "Turn on all ceiling lights, draw sheer curtains over harsh windows, and avoid pointing directly into bulbs.",
        )
    else:
        add_check(
            "lighting_flicker",
            "PASS",
            f"flicker={flicker_ratio:.0%}, bad_exposure={bad_exp_ratio:.0%}",
            "Exposure and lighting stability look good.",
        )

    # 7. Camera motion / static frames
    static_ratio = summary["static_frame_ratio"]
    if static_ratio > 0.50:
        add_check(
            "camera_motion",
            "WARN",
            f"static={static_ratio:.0%}",
            "Large portion of video appears stationary; ensure physical walking parallax (not standing in one spot).",
            "Walk slowly around the room walls instead of standing still and panning.",
        )
    else:
        add_check(
            "camera_motion",
            "PASS",
            f"static={static_ratio:.0%}",
            "Good camera motion across clip.",
        )

    statuses = {c["status"] for c in checks}
    if "FAIL" in statuses:
        overall = "FAIL"
    elif "WARN" in statuses:
        overall = "WARN"
    else:
        overall = "PASS"

    # Deduplicate tips while preserving order
    unique_tips = list(dict.fromkeys(tips))
    return overall, checks, unique_tips


def select_bucket_frames(metrics: list[FrameMetrics], target_count: int) -> list[FrameMetrics]:
    """Split timeline into N equal buckets and select the best sharp frame per bucket."""
    n = len(metrics)
    num_buckets = min(max(1, target_count), n)
    buckets = np.array_split(np.arange(n), num_buckets)

    selected: list[FrameMetrics] = []
    prev_selected: FrameMetrics | None = None

    for bucket_indices in buckets:
        if len(bucket_indices) == 0:
            continue
        candidates = [metrics[int(i)] for i in bucket_indices]

        # Prefer clean frames (no flicker jump & good exposure)
        clean = [c for c in candidates if not c.flicker_outlier and not c.exposure_bad]
        pool = clean if clean else [c for c in candidates if not c.exposure_bad] or candidates

        def rank_key(m: FrameMetrics) -> float:
            score = m.sharpness_score
            # Penalize near-identical frame to previously chosen bucket frame
            if prev_selected is not None:
                mad = float(np.mean(np.abs(m.thumb - prev_selected.thumb)))
                if mad < 2.0:
                    score *= 0.65
                elif mad < 4.0:
                    score *= 0.85
            if m.flicker_outlier:
                score *= 0.75
            return score

        best = max(pool, key=rank_key)
        selected.append(best)
        prev_selected = best

    return selected


def pick_entrance_poster(selected: list[FrameMetrics]) -> FrameMetrics:
    """Pick the best crisp, well-exposed entrance frame from the opening ~15% of selected frames."""
    window = max(1, min(len(selected), max(5, int(math.ceil(len(selected) * 0.15)))))
    opening = selected[:window]

    def poster_score(m: FrameMetrics) -> float:
        # Favor ideal mid-range exposure (~130 luma) + good contrast + high sharpness
        luma_penalty = abs(m.luma_mean - 132.0) / 132.0
        exposure_bonus = max(0.2, 1.0 - 0.6 * luma_penalty)
        contrast_bonus = min(1.2, max(0.5, m.luma_std / 48.0))
        penalty = 0.7 if (m.flicker_outlier or m.exposure_bad) else 1.0
        return m.sharpness_score * exposure_bonus * contrast_bonus * penalty

    return max(opening, key=poster_score)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Stage 0 QA gate + Stage 1 80-bucket sharpness frame extraction."
    )
    parser.add_argument("--video", required=True, help="Path to input video file")
    parser.add_argument("--out", required=True, help="Output directory for selected COLMAP frames")
    parser.add_argument("--poster", default=None, help="Output path for entrance poster.jpg")
    parser.add_argument("--qa-report", default=None, help="Path to save QA JSON report")
    parser.add_argument("--count", type=int, default=80, help="Number of temporal buckets / output frames (default: 80)")
    parser.add_argument("--fps", type=float, default=4.0, help="Candidate decode FPS (default: 4.0)")
    parser.add_argument("--max-size", type=int, default=1024, help="Max longest edge in pixels (default: 1024)")
    parser.add_argument("--jpeg-quality", type=int, default=92, help="JPEG quality 1-100 (default: 92)")
    parser.add_argument("--ffmpeg", default="ffmpeg", help="Path or command name for ffmpeg")
    parser.add_argument("--ffprobe", default="ffprobe", help="Path or command name for ffprobe")
    parser.add_argument("--force", action="store_true", help="Proceed with extraction even if QA fails")
    parser.add_argument("--qa-only", action="store_true", help="Run QA check only and exit")
    args = parser.parse_args()

    video_path = Path(args.video)
    if not video_path.is_file():
        print(f"[ERROR] Input video not found: {video_path}", file=sys.stderr)
        return 1

    out_dir = Path(args.out)
    qa_report_path = Path(args.qa_report) if args.qa_report else out_dir.parent / "qa_report.json"

    try:
        ffmpeg_bin = resolve_binary(args.ffmpeg, "ffmpeg")
        ffprobe_bin = resolve_binary(args.ffprobe, "ffprobe")
    except FileNotFoundError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 1

    print(f"[Stage 0] Probing video: {video_path.name}")
    meta = probe_video(video_path, ffprobe_bin)
    print(
        f"          {meta['width']}x{meta['height']} | {meta['duration_sec']}s | "
        f"{meta['bitrate_mbps']} Mbps | {meta['fps']} fps | {meta['codec']}"
    )

    with tempfile.TemporaryDirectory(prefix="rental3d_frames_") as tmp_str:
        tmp_dir = Path(tmp_str)
        print(f"[Stage 1] Decoding candidate frames at {args.fps:g} fps (<= {args.max_size}px)...")
        cand_paths = decode_candidate_frames(
            video_path=video_path,
            temp_dir=tmp_dir,
            ffmpeg_bin=ffmpeg_bin,
            sample_fps=args.fps,
            max_size=args.max_size,
        )
        print(f"          Decoded {len(cand_paths)} candidate frames. Analyzing sharpness & lighting...")
        metrics, summary = analyze_frames(cand_paths)
        overall_status, checks, tips = evaluate_qa(meta, summary)

        for chk in checks:
            print(f"          [{chk['status']:4s}] {chk['name']}: {chk['value']} — {chk['message']}")

        report: dict[str, Any] = {
            "status": overall_status,
            "passed": overall_status != "FAIL",
            "forced": bool(overall_status == "FAIL" and args.force),
            "video": meta,
            "metrics": summary,
            "checks": checks,
            "reshoot_guidance": tips,
        }

        if overall_status == "FAIL" and not args.force:
            qa_report_path.parent.mkdir(parents=True, exist_ok=True)
            qa_report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
            print("\n[QA FAILED] Video did not pass pre-training QA checks.", file=sys.stderr)
            if tips:
                print(f"            Suggested reshoot note: {tips[0]}", file=sys.stderr)
            print("            Re-run with --force (or -ForceQA in run_pipeline.ps1) to override.", file=sys.stderr)
            print(f"            Report saved to: {qa_report_path}", file=sys.stderr)
            return 2

        if args.qa_only:
            qa_report_path.parent.mkdir(parents=True, exist_ok=True)
            qa_report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
            print(f"[QA {overall_status}] Report saved to: {qa_report_path}")
            return 0

        if overall_status == "FAIL" and args.force:
            print("[WARN] QA reported FAIL, but --force was specified. Continuing extraction...")

        selected = select_bucket_frames(metrics, args.count)
        out_dir.mkdir(parents=True, exist_ok=True)
        # Clean stale extracted frames so COLMAP never mixes old runs
        for stale in out_dir.glob("frame_*.jpg"):
            stale.unlink()

        selected_names: list[str] = []
        for idx, m in enumerate(selected, start=1):
            dst = out_dir / f"frame_{idx:04d}.jpg"
            img = cv2.imread(str(m.path), cv2.IMREAD_COLOR)
            if img is None:
                shutil.copy2(m.path, dst)
            else:
                cv2.imwrite(str(dst), img, [int(cv2.IMWRITE_JPEG_QUALITY), args.jpeg_quality])
            selected_names.append(dst.name)

        poster_info = None
        if args.poster:
            poster_metric = pick_entrance_poster(selected)
            poster_idx = selected.index(poster_metric) + 1
            poster_src = out_dir / f"frame_{poster_idx:04d}.jpg"
            poster_dst = Path(args.poster)
            poster_dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(poster_src, poster_dst)
            poster_info = {
                "path": str(poster_dst.resolve()),
                "source_frame": poster_src.name,
                "sharpness_score": round(poster_metric.sharpness_score, 3),
                "luma_mean": round(poster_metric.luma_mean, 1),
            }
            print(f"[Stage 1] Exported entrance poster: {poster_dst} (from {poster_src.name})")

        report["metrics"]["selected_frames"] = len(selected)
        report["selected_frames"] = selected_names
        if poster_info:
            report["poster"] = poster_info

        qa_report_path.parent.mkdir(parents=True, exist_ok=True)
        qa_report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(
            f"[Stage 1] Extracted {len(selected)} sharp frames into {out_dir} "
            f"(QA: {overall_status}, report: {qa_report_path})"
        )
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
