#!/usr/bin/env python3
"""
Stage 2b: pycolmap.Sim3d Alignment (Three.js Y-up, Floor Y=0, Metric Scale),
Isolated Brush v0.3.0 Input Staging, and tour.json Walkable Grid Export.

Reads an unaligned COLMAP reconstruction (e.g., work/sfm_raw/0), aligns it to
Three.js right-handed Y-up (+Y up, floor Y=0, det(R)=+1, ~1.35m camera height),
populates an ISOLATED work/brush_input/ containing ONLY images/ + aligned sparse/0/
(preventing Brush v0.3.0's recursive cameras.bin scan from loading unaligned SfM),
and writes tour.json matching the web viewer's navigation contract.

Usage:
    python scripts/align_and_path.py \
        --images listings/pilot-room/work/images \
        --sparse listings/pilot-room/work/sfm_raw/0 \
        --out-brush-dir listings/pilot-room/work/brush_input \
        --out-tour listings/pilot-room/output/tour.json \
        --slug pilot-room --title "Pilot Room"
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import sys
from collections import deque
from pathlib import Path
from typing import Any

import numpy as np
import pycolmap
from scipy.ndimage import binary_dilation
from scipy.spatial.transform import Rotation as ScipyRotation


def _normalize(v: np.ndarray, fallback: np.ndarray | None = None) -> np.ndarray:
    norm = float(np.linalg.norm(v))
    if norm < 1e-8:
        if fallback is not None:
            return fallback.copy()
        return np.array([0.0, 1.0, 0.0], dtype=np.float64)
    return v / norm


def _has_pose(img: Any) -> bool:
    attr = getattr(img, "has_pose", True)
    return bool(attr()) if callable(attr) else bool(attr)


def _get_cam_from_world(img: Any) -> Any:
    attr = getattr(img, "cam_from_world")
    return attr() if callable(attr) else attr


def _make_sim3d(scale: float, rot_matrix: np.ndarray, translation: np.ndarray) -> pycolmap.Sim3d:
    """Construct pycolmap.Sim3d safely across minor pycolmap 4.x binding variants."""
    rot_m = np.asarray(rot_matrix, dtype=np.float64)
    det = float(np.linalg.det(rot_m))
    if abs(det - 1.0) > 1e-3:
        raise ValueError(f"Alignment rotation must be proper right-handed (det=+1), got det={det:.6f}")

    try:
        rot = pycolmap.Rotation3d(rot_m)
    except TypeError:
        quat_xyzw = ScipyRotation.from_matrix(rot_m).as_quat()
        rot = pycolmap.Rotation3d(quat_xyzw)

    return pycolmap.Sim3d(
        float(scale),
        rot,
        np.asarray(translation, dtype=np.float64),
    )


def extract_registered_cameras(recon: pycolmap.Reconstruction) -> list[dict[str, Any]]:
    """Return registered cameras sorted chronologically by image filename."""
    cams: list[dict[str, Any]] = []
    for img_id, img in recon.images.items():
        if not _has_pose(img):
            continue
        cfw = _get_cam_from_world(img)
        r_cw = np.asarray(cfw.rotation.matrix(), dtype=np.float64)
        t_cw = np.asarray(cfw.translation, dtype=np.float64)
        center = -r_cw.T @ t_cw
        # COLMAP OpenCV convention: +X right, +Y down, +Z forward
        cam_right = r_cw[0, :]
        cam_up = -r_cw[1, :]
        cam_fwd = r_cw[2, :]
        cams.append(
            {
                "id": int(img_id),
                "name": str(img.name),
                "center": center,
                "right": cam_right,
                "up": cam_up,
                "forward": cam_fwd,
            }
        )
    cams.sort(key=lambda c: c["name"])
    return cams


def extract_points3d(recon: pycolmap.Reconstruction) -> np.ndarray:
    """Extract clean 3D sparse points (filtered by mild reprojection/track sanity)."""
    pts = []
    all_pts = []
    for pt in recon.points3D.values():
        xyz = np.asarray(pt.xyz, dtype=np.float64)
        if not np.all(np.isfinite(xyz)):
            continue
        all_pts.append(xyz)
        track_len = pt.track.length() if hasattr(pt, "track") else 3
        err = float(getattr(pt, "error", 0.0))
        if track_len >= 3 and err <= 3.0:
            pts.append(xyz)
    if len(pts) >= 50:
        return np.asarray(pts, dtype=np.float64)
    return np.asarray(all_pts, dtype=np.float64) if all_pts else np.zeros((0, 3), dtype=np.float64)


def ransac_floor_plane(
    points: np.ndarray,
    up_hint: np.ndarray,
    cam_heights: np.ndarray,
    max_tilt_deg: float = 22.0,
    iterations: int = 400,
) -> tuple[np.ndarray, float, int] | None:
    """Fit a horizontal floor plane below camera height using deterministic RANSAC."""
    if len(points) < 40:
        return None

    up_unit = _normalize(up_hint)
    proj = points @ up_unit
    cam_med_h = float(np.median(cam_heights))

    # Keep points strictly below camera median height
    below_mask = proj < (cam_med_h - 0.05 * max(float(np.ptp(proj)), 1e-3))
    below_pts = points[below_mask]
    if len(below_pts) < 30:
        return None

    # Focus on the bottom 45% of below-camera points (likely floor surface)
    below_proj = below_pts @ up_unit
    cutoff = float(np.percentile(below_proj, 45))
    cand_pts = below_pts[below_proj <= cutoff]
    if len(cand_pts) < 25:
        cand_pts = below_pts

    # Distance threshold proportional to scene scale
    scene_span = max(float(np.percentile(proj, 95) - np.percentile(proj, 5)), 1e-3)
    inlier_thresh = 0.025 * scene_span
    cos_min = math.cos(math.radians(max_tilt_deg))

    rng = np.random.default_rng(42)
    n_cand = len(cand_pts)
    best_inliers: np.ndarray | None = None
    best_count = 0

    for _ in range(iterations):
        idx = rng.choice(n_cand, size=3, replace=False)
        p0, p1, p2 = cand_pts[idx]
        normal = np.cross(p1 - p0, p2 - p0)
        norm_len = float(np.linalg.norm(normal))
        if norm_len < 1e-8:
            continue
        normal /= norm_len
        if float(np.dot(normal, up_unit)) < 0.0:
            normal = -normal
        if float(np.dot(normal, up_unit)) < cos_min:
            continue

        d = -float(np.dot(normal, p0))
        dists = np.abs(cand_pts @ normal + d)
        inliers = dists < inlier_thresh
        count = int(np.sum(inliers))
        if count > best_count:
            best_count = count
            best_inliers = inliers

    min_required = max(25, int(0.12 * n_cand))
    if best_inliers is None or best_count < min_required:
        return None

    # Refine plane via SVD on inliers
    inlier_pts = cand_pts[best_inliers]
    centroid = np.mean(inlier_pts, axis=0)
    _, _, vh = np.linalg.svd(inlier_pts - centroid, full_matrices=False)
    refined_normal = _normalize(vh[-1])
    if float(np.dot(refined_normal, up_unit)) < 0.0:
        refined_normal = -refined_normal
    if float(np.dot(refined_normal, up_unit)) < cos_min:
        return None

    floor_offset = float(np.median(inlier_pts @ refined_normal))
    return refined_normal, floor_offset, best_count


def compute_alignment_sim3d(
    cams: list[dict[str, Any]],
    points: np.ndarray,
    target_eye_height: float,
) -> tuple[pycolmap.Sim3d, dict[str, Any]]:
    """
    Compute right-handed Sim3d mapping COLMAP world -> Three.js Y-up:
      - +Y is physical up (refined via floor RANSAC when strong, else camera-up average)
      - Floor sits at Y = 0.0
      - Metric scale set so median camera height above floor == target_eye_height (~1.35m)
      - Horizontal (X, Z) centroid of cameras centered at (0, 0)
      - det(R) == +1.0 strictly
    """
    cam_centers = np.array([c["center"] for c in cams], dtype=np.float64)
    cam_ups = np.array([c["up"] for c in cams], dtype=np.float64)

    # Robust camera-up estimate (median direction, normalized)
    up_cam = _normalize(np.median(cam_ups, axis=0), fallback=np.array([0.0, 1.0, 0.0]))
    cam_h_raw = cam_centers @ up_cam

    plane_fit = ransac_floor_plane(points, up_cam, cam_h_raw)
    if plane_fit is not None:
        up_vec, floor_proj, floor_inliers = plane_fit
        alignment_method = f"floor_ransac ({floor_inliers} inliers)"
    else:
        up_vec = up_cam
        alignment_method = "camera_up_median"
        if len(points) > 0:
            pts_h = points @ up_vec
            below = pts_h[pts_h < float(np.median(cam_centers @ up_vec))]
            if len(below) >= 10:
                floor_proj = float(np.percentile(below, 10))
            else:
                floor_proj = float(np.percentile(pts_h, 5))
        else:
            floor_proj = float(np.median(cam_centers @ up_vec)) - 1.0

    # Choose horizontal X/Z axes aligned to room's primary horizontal PCA axis
    u_y = _normalize(up_vec)
    ref_horiz = None
    if len(points) >= 30:
        # Project centered points onto horizontal plane orthogonal to u_y
        p_cent = points - np.median(points, axis=0)
        p_horiz = p_cent - np.outer(p_cent @ u_y, u_y)
        # Filter extreme outliers before PCA
        radii = np.linalg.norm(p_horiz, axis=1)
        p_horiz = p_horiz[radii <= float(np.percentile(radii, 95))]
        if len(p_horiz) >= 10:
            cov = p_horiz.T @ p_horiz
            eigvals, eigvecs = np.linalg.eigh(cov)
            ref_horiz = eigvecs[:, int(np.argmax(eigvals))]

    if ref_horiz is None or float(np.linalg.norm(ref_horiz - np.dot(ref_horiz, u_y) * u_y)) < 1e-5:
        ref_horiz = cams[0]["right"]

    u_x = _normalize(ref_horiz - float(np.dot(ref_horiz, u_y)) * u_y)
    if float(np.linalg.norm(u_x)) < 1e-5:
        fallback_axis = np.array([1.0, 0.0, 0.0]) if abs(u_y[0]) < 0.9 else np.array([0.0, 0.0, 1.0])
        u_x = _normalize(fallback_axis - float(np.dot(fallback_axis, u_y)) * u_y)

    # Right-handed basis: u_z = u_x x u_y => det([u_x; u_y; u_z]) == +1
    u_z = _normalize(np.cross(u_x, u_y))
    # Re-orthogonalize u_x cleanly
    u_x = _normalize(np.cross(u_y, u_z))

    rot_matrix = np.vstack([u_x, u_y, u_z])
    if float(np.linalg.det(rot_matrix)) < 0.0:
        u_z = -u_z
        rot_matrix = np.vstack([u_x, u_y, u_z])

    # Compute raw camera height above floor in rotated frame
    cam_rot = (rot_matrix @ cam_centers.T).T
    cam_y_med = float(np.median(cam_rot[:, 1]))
    raw_eye_h = cam_y_med - floor_proj

    # Guard against degenerate point clouds with missing floor geometry
    if raw_eye_h <= 1e-4:
        cam_span = float(np.linalg.norm(np.ptp(cam_rot[:, [0, 2]], axis=0)))
        scale = (2.5 / cam_span) if cam_span > 1e-4 else 1.0
        y_floor_scaled = scale * cam_y_med - target_eye_height
        alignment_method += " + trajectory_span_scale_fallback"
    else:
        scale = target_eye_height / raw_eye_h
        y_floor_scaled = scale * floor_proj

    cx_rot = float(np.mean(cam_rot[:, 0]))
    cz_rot = float(np.mean(cam_rot[:, 2]))

    translation = np.array(
        [-scale * cx_rot, -y_floor_scaled, -scale * cz_rot],
        dtype=np.float64,
    )

    sim3d = _make_sim3d(scale, rot_matrix, translation)
    info = {
        "method": alignment_method,
        "scale": round(float(scale), 5),
        "det_R": round(float(np.linalg.det(rot_matrix)), 6),
        "raw_eye_height": round(float(raw_eye_h), 5),
    }
    return sim3d, info


def build_walkable_grid_and_tour(
    cams: list[dict[str, Any]],
    points: np.ndarray,
    slug: str,
    title: str,
    eye_height: float,
    cell_size: float,
) -> dict[str, Any]:
    """Build 2D walkable occupancy grid, waypoints, defaultPose, and roomBounds."""
    cam_centers = np.array([c["center"] for c in cams], dtype=np.float64)

    # 1. Room bounds (used by viewer + splat-transform -B box crop)
    if len(points) >= 30:
        px_lo, px_hi = np.percentile(points[:, 0], [2, 98])
        py_hi = float(np.percentile(points[:, 1], 98))
        pz_lo, pz_hi = np.percentile(points[:, 2], [2, 98])
    else:
        px_lo, px_hi = float(np.min(cam_centers[:, 0])) - 1.5, float(np.max(cam_centers[:, 0])) + 1.5
        py_hi = eye_height + 1.3
        pz_lo, pz_hi = float(np.min(cam_centers[:, 2])) - 1.5, float(np.max(cam_centers[:, 2])) + 1.5

    cam_min_x, cam_max_x = float(np.min(cam_centers[:, 0])), float(np.max(cam_centers[:, 0]))
    cam_min_z, cam_max_z = float(np.min(cam_centers[:, 2])), float(np.max(cam_centers[:, 2]))

    min_x = min(float(px_lo) - 0.45, cam_min_x - 0.75)
    max_x = max(float(px_hi) + 0.45, cam_max_x + 0.75)
    min_z = min(float(pz_lo) - 0.45, cam_min_z - 0.75)
    max_z = max(float(pz_hi) + 0.45, cam_max_z + 0.75)
    min_y = -0.15
    max_y = float(np.clip(py_hi + 0.35, max(2.4, eye_height + 0.9), 4.0))

    room_bounds = {
        "min": [round(min_x, 2), round(min_y, 2), round(min_z, 2)],
        "max": [round(max_x, 2), round(max_y, 2), round(max_z, 2)],
    }

    # 2. 2D Walkable occupancy grid centered around camera trajectory
    grid_pad = 0.8
    orig_x = math.floor((cam_min_x - grid_pad) / cell_size) * cell_size
    orig_z = math.floor((cam_min_z - grid_pad) / cell_size) * cell_size
    end_x = math.ceil((cam_max_x + grid_pad) / cell_size) * cell_size
    end_z = math.ceil((cam_max_z + grid_pad) / cell_size) * cell_size

    cols = max(8, int(round((end_x - orig_x) / cell_size)))
    rows = max(8, int(round((end_z - orig_z) / cell_size)))

    def world_to_cell(x: float, z: float) -> tuple[int, int]:
        c = int(math.floor((x - orig_x) / cell_size))
        r = int(math.floor((z - orig_z) / cell_size))
        c = max(0, min(cols - 1, c))
        r = max(0, min(rows - 1, r))
        return r, c

    # Rasterize camera trajectory segments
    path_mask = np.zeros((rows, cols), dtype=bool)
    for i, cam in enumerate(cams):
        x0, z0 = float(cam["center"][0]), float(cam["center"][2])
        r0, c0 = world_to_cell(x0, z0)
        path_mask[r0, c0] = True
        if i > 0:
            px, pz = float(cams[i - 1]["center"][0]), float(cams[i - 1]["center"][2])
            seg_dist = math.hypot(x0 - px, z0 - pz)
            # Only interpolate consecutive frames within 1.5m so tracking gaps don't cut across beds
            if seg_dist <= 1.5:
                steps = max(2, int(math.ceil(seg_dist / (cell_size * 0.4))))
                for s_idx in range(1, steps):
                    alpha = s_idx / steps
                    rx, rz = px + alpha * (x0 - px), pz + alpha * (z0 - pz)
                    rr, cc = world_to_cell(rx, rz)
                    path_mask[rr, cc] = True

    # Dilate walkable ribbon by 1 cell (~0.2m radius) for smooth floor tapping
    disk_struct = np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], dtype=bool)
    walkable = binary_dilation(path_mask, structure=disk_struct, iterations=1)

    # Carve out dense furniture/wall obstacles (0.25m <= y <= 1.65m), never blocking actual walked path_mask
    if len(points) >= 50:
        obs_pts = points[(points[:, 1] >= 0.25) & (points[:, 1] <= 1.65)]
        obs_counts = np.zeros((rows, cols), dtype=np.int32)
        for pt in obs_pts:
            x, z = float(pt[0]), float(pt[2])
            if orig_x <= x < end_x and orig_z <= z < end_z:
                rr, cc = world_to_cell(x, z)
                obs_counts[rr, cc] += 1
        obstacle_mask = obs_counts >= 4
        walkable = (walkable & ~obstacle_mask) | path_mask

    # Keep only the connected component containing the entrance camera so A* never gets trapped
    start_r, start_c = world_to_cell(float(cams[0]["center"][0]), float(cams[0]["center"][2]))
    walkable[start_r, start_c] = True

    visited = np.zeros((rows, cols), dtype=bool)
    q: deque[tuple[int, int]] = deque([(start_r, start_c)])
    visited[start_r, start_c] = True
    while q:
        cr, cc = q.popleft()
        for dr in (-1, 0, 1):
            for dc in (-1, 0, 1):
                if dr == 0 and dc == 0:
                    continue
                nr, nc = cr + dr, cc + dc
                if 0 <= nr < rows and 0 <= nc < cols and walkable[nr, nc] and not visited[nr, nc]:
                    visited[nr, nc] = True
                    q.append((nr, nc))
    walkable = visited

    # 3. Compute Three.js YXZ yaw/pitch & subsampled waypoints
    def cam_yaw_pitch(cam: dict[str, Any]) -> tuple[float, float]:
        fwd = _normalize(cam["forward"])
        # Three.js default look is -Z; rotation.y = yaw -> forward (-sin(yaw), 0, -cos(yaw))
        yaw = math.atan2(-float(fwd[0]), -float(fwd[2]))
        pitch = math.asin(float(np.clip(fwd[1], -0.99, 0.99)))
        return yaw, pitch

    waypoints: list[dict[str, float]] = []
    min_wp_dist = 0.6
    for cam in cams:
        x, z = float(cam["center"][0]), float(cam["center"][2])
        r_c, c_c = world_to_cell(x, z)
        if not walkable[r_c, c_c]:
            continue
        if not waypoints or math.hypot(x - waypoints[-1]["x"], z - waypoints[-1]["z"]) >= min_wp_dist:
            yaw, _ = cam_yaw_pitch(cam)
            waypoints.append(
                {
                    "x": round(x, 3),
                    "y": round(eye_height, 3),
                    "z": round(z, 3),
                    "yaw": round(yaw, 4),
                }
            )

    if not waypoints:
        yaw0, _ = cam_yaw_pitch(cams[0])
        waypoints.append(
            {
                "x": round(float(cams[0]["center"][0]), 3),
                "y": round(eye_height, 3),
                "z": round(float(cams[0]["center"][2]), 3),
                "yaw": round(yaw0, 4),
            }
        )

    # 4. Default entrance pose (clamped pitch so opening view is level)
    yaw0, pitch0 = cam_yaw_pitch(cams[0])
    pitch0 = float(np.clip(pitch0, -0.35, 0.35))
    default_pose = {
        "pos": [
            round(float(cams[0]["center"][0]), 3),
            round(eye_height, 3),
            round(float(cams[0]["center"][2]), 3),
        ],
        "yaw": round(yaw0, 4),
        "pitch": round(pitch0, 4),
    }

    return {
        "slug": slug,
        "title": title,
        "floorY": 0,
        "eyeHeight": round(eye_height, 3),
        "origin": [round(orig_x, 3), round(orig_z, 3)],
        "cellSize": round(cell_size, 3),
        "cols": cols,
        "rows": rows,
        "grid": [int(v) for v in walkable.astype(np.uint8).ravel().tolist()],
        "waypoints": waypoints,
        "defaultPose": default_pose,
        "roomBounds": room_bounds,
    }


def stage_isolated_brush_input(
    recon: pycolmap.Reconstruction,
    images_src: Path,
    brush_dir: Path,
) -> int:
    """
    Populate an ISOLATED Brush input folder containing ONLY:
      <brush_dir>/images/*
      <brush_dir>/sparse/0/{cameras.bin, images.bin, points3D.bin}
    Avoids Brush v0.3.0 picking up unaligned cameras.bin from sibling folders.
    """
    if brush_dir.exists():
        shutil.rmtree(brush_dir)

    brush_images = brush_dir / "images"
    brush_sparse = brush_dir / "sparse" / "0"
    brush_images.mkdir(parents=True, exist_ok=True)
    brush_sparse.mkdir(parents=True, exist_ok=True)

    # Write aligned binary COLMAP model
    recon.write(str(brush_sparse))

    # Stage images via hardlink (zero extra disk on NTFS) with safe copy fallback
    count = 0
    for src in sorted(images_src.iterdir()):
        if not src.is_file():
            continue
        dst = brush_images / src.name
        try:
            os.link(src, dst)
        except OSError:
            shutil.copy2(src, dst)
        count += 1

    # Verify exactly one cameras.bin exists inside brush_dir
    cam_bins = list(brush_dir.rglob("cameras.bin"))
    if len(cam_bins) != 1:
        raise RuntimeError(
            f"Expected exactly 1 cameras.bin in isolated brush_input, found {len(cam_bins)}: {cam_bins}"
        )
    return count


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Align COLMAP SfM via pycolmap.Sim3d (Three.js Y-up, floor Y=0) and export brush_input/ + tour.json."
    )
    parser.add_argument("--images", required=True, help="Source images directory used by COLMAP")
    parser.add_argument("--sparse", required=True, help="Input unaligned COLMAP sparse model directory (e.g. work/sfm_raw/0)")
    parser.add_argument("--out-brush-dir", required=True, help="Isolated output directory for Brush v0.3.0")
    parser.add_argument("--out-tour", required=True, help="Output tour.json path")
    parser.add_argument("--slug", default=None, help="Tour slug (default: inferred from listing folder)")
    parser.add_argument("--title", default=None, help="Human-readable room title")
    parser.add_argument("--eye-height", type=float, default=1.35, help="Target metric camera height above floor in meters (default: 1.35)")
    parser.add_argument("--cell-size", type=float, default=0.2, help="Walkable grid cell size in meters (default: 0.2)")
    args = parser.parse_args()

    images_src = Path(args.images)
    sparse_src = Path(args.sparse)
    brush_dir = Path(args.out_brush_dir)
    out_tour = Path(args.out_tour)

    if not images_src.is_dir():
        print(f"[ERROR] Images directory not found: {images_src}", file=sys.stderr)
        return 1
    if not (sparse_src / "cameras.bin").is_file() and not (sparse_src / "cameras.txt").is_file():
        print(f"[ERROR] COLMAP sparse model not found in: {sparse_src}", file=sys.stderr)
        return 1

    slug = args.slug or out_tour.parent.parent.name or "pilot-room"
    title = args.title or slug.replace("-", " ").replace("_", " ").title()

    print(f"[Stage 2b] Loading COLMAP reconstruction from {sparse_src}...")
    recon = pycolmap.Reconstruction(str(sparse_src))

    raw_cams = extract_registered_cameras(recon)
    raw_pts = extract_points3d(recon)
    total_input_imgs = len([p for p in images_src.iterdir() if p.is_file()])
    reg_ratio = len(raw_cams) / max(1, total_input_imgs)

    print(
        f"           Registered cameras: {len(raw_cams)}/{total_input_imgs} ({reg_ratio:.0%}) | "
        f"Clean 3D points: {len(raw_pts)}"
    )
    if len(raw_cams) < 3:
        print("[ERROR] Too few registered cameras (<3) to align scene.", file=sys.stderr)
        return 1

    sim3d, align_info = compute_alignment_sim3d(raw_cams, raw_pts, target_eye_height=args.eye_height)
    print(
        f"           Aligning via pycolmap.Sim3d ({align_info['method']}) | "
        f"scale={align_info['scale']} | det(R)={align_info['det_R']}"
    )
    recon.transform(sim3d)

    aligned_cams = extract_registered_cameras(recon)
    aligned_pts = extract_points3d(recon)
    cam_y_vals = [float(c["center"][1]) for c in aligned_cams]
    print(
        f"           Aligned camera Y range: [{min(cam_y_vals):.2f}m, {max(cam_y_vals):.2f}m] "
        f"(median {float(np.median(cam_y_vals)):.2f}m, floorY=0.00m)"
    )

    staged_imgs = stage_isolated_brush_input(recon, images_src, brush_dir)
    print(f"           Staged isolated Brush input at {brush_dir} ({staged_imgs} images + sparse/0)")

    tour = build_walkable_grid_and_tour(
        cams=aligned_cams,
        points=aligned_pts,
        slug=slug,
        title=title,
        eye_height=args.eye_height,
        cell_size=args.cell_size,
    )
    out_tour.parent.mkdir(parents=True, exist_ok=True)
    out_tour.write_text(json.dumps(tour, indent=2), encoding="utf-8")

    walkable_cells = sum(tour["grid"])
    print(
        f"[Stage 2b] Wrote {out_tour} | grid={tour['cols']}x{tour['rows']} "
        f"({walkable_cells} walkable cells) | waypoints={len(tour['waypoints'])} | "
        f"roomBounds={tour['roomBounds']['min']} -> {tour['roomBounds']['max']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
