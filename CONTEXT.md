# Rental 3D Tours — Project Context

> **Purpose:** Master context file for AI agents and the project owner. Read this first before making changes or running any pipeline step.

---

## 1. Business Overview
- **Concept:** Remote 3D room tour service for individual landlords and property agents advertising on **Facebook Marketplace** and **Mudah.my**.
- **Goal:** Low-pressure side hustle targeting **RM200–RM400/month** (4–8 clients/month). Not intended to scale infinitely.
- **Pricing & Policy:**
  - **RM50 flat rate** per room/listing (regardless of size) — includes **6 months** of live hosting.
  - **+RM20 (RM70 total)** to extend hosting to **1 year**.
  - Listings auto-expire/get removed after 6 months to keep hosting clean.
- **Turnaround:**
  - Single rooms: **48–72 hours promised** (aiming for ~24h delivery) or up to **1 week max** (deliver day 5, 2 days for feedback).
  - Larger houses/projects: **2–3 weeks**, gauged manually.
- **Value Proposition:** Pitch faster rentals and fewer wasted physical viewings (not "3D tech").
- **Targeting & Validation (Focus: Land Client #1 First):**
  - Target listings sitting unsold for **7–21 days** (after initial inquiry spikes fade) and **price-dropped listings** on FB Marketplace & Mudah.my.
  - Pre-build validation: **15-minute stagnation audit** + **10–15 DM "Borrowed Demo" smoke test** before investing in full automation.

---

## 2. Core UX Constraint: Mobile-First (Both Sides)
Most landlords and renters use **Facebook Marketplace** and **Mudah.my** exclusively on their phones, so every touchpoint must be mobile-first:
- **For Landlords (Zero-Friction Submission & Delivery):**
  - Film a 45–90s walkthrough directly on their phone and send via WhatsApp as a **Document/File** (prevents WhatsApp compression from destroying detail).
  - **Filming guidance (helpful tips, not rigid hardware gates):**
    - Use **0.5x ultrawide** *if available* (recommended for better overlap in tight bedrooms, though standard 1x cameras also work cleanly with `SIMPLE_RADIAL` calibration).
    - Keep phone orientation locked (no mid-video portrait/landscape flips).
    - Turn on all room lights (diffuse harsh window glare) and walk slowly along the room perimeter ("hug the walls") rather than spinning in one spot.
    - Angle away from large mirrors where possible.
  - Review and approve the finished tour link on their phone.
  - Receive a ready-to-upload listing cover badge + QR code image directly in WhatsApp and pay via DuitNow QR.
- **For Renters (Instant Mobile Playback):**
  - Must load fast on **4G/5G mobile data** (target compressed **`.spz` v4** size **~3–8 MB**, well under Cloudflare's 25 MiB limit; `.sog` available as optional fallback).
  - Must work cleanly inside **in-app mobile browsers** (Facebook, Messenger, WhatsApp WebView on iOS WKWebView & Android WebView) with **no app download** and **no `SharedArrayBuffer` / COOP-COEP** requirement.
  - **Portrait-only, one-thumb navigation — Google Street View UX benchmark (no landscape rotation, no virtual joystick):**
    - **North-star feel:** Mimic **Google Street View** on mobile—familiar, zero-tutorial, instant mental model for non-tech renters and landlords.
    - **Drag anywhere:** Look around 360° at eye level (with a subtle 1-second opening sway + fading *"Drag to look"* hint that disappears on first touch—no tutorial popups).
    - **Single-tap anywhere on the floor + Auto Pathfinding:** Raycasts analytically onto the floor plane (`Y = 0`) and uses lightweight **2D A* pathfinding** along a collision-free walkable grid **auto-extracted from COLMAP's aligned camera trajectory** (`tour.json`)—so renters smoothly glide *around* beds, desks, and furniture while staying inside the sharpest part of the splat.
    - **Reset icon:** Minimal icon to smoothly return to the entrance viewpoint (`defaultPose`) anytime.
    - **Subtle view counter:** Unobtrusive muted gray text at the bottom (e.g., `20 views`), powered by free **Cloudflare Workers + D1** (100,000 writes/day free tier)—proves ROI to the landlord and adds subtle social proof for renters.
- **Marketplace / Mudah Link-Safety Rule:**
  - Never put raw URLs in Facebook Marketplace descriptions (not clickable and triggers shadowbanning/suppression).
  - Deliver a listing photo badge (*"3D Walkthrough Available — PM for Link"* + optional **QR code**), and have landlords share the clickable link in Messenger/WhatsApp once a renter messages.
  - For cold outreach, send a brief human opener first and drop the pitch link only after they reply.
- **Landlord Sales Pitch Page (Single-Page Scroll-to-3D Demo Link — No Redirects):**
  - One mobile-first landing page link sent in cold DMs (keeps the entire demo on a single page to avoid redirect friction):
    1. **Top:** Looks like a regular flat FB Marketplace / Mudah listing using `poster.jpg` (preloads `room.spz` silently in the background).
    2. **Mid-scroll:** Flat photo seamlessly transitions into the live 3D room; the 3D canvas stays inert (`pointer-events: none`) during normal scrolling so swiping up/down stays buttery smooth.
    3. **Bottom — "Tap to Explore" & Scroll Lock:** Tapping **"Tap to Explore"** captures full touch control and **locks page scrolling** (iOS WKWebView-safe `position: fixed` + `overflow: hidden` + `touch-action: none`) so swiping up/down looks around the 3D room without accidentally scrolling the page back up.
    4. **Exit ("X" Close Button):** A visible `>= 44×44px` **`X`** button in the corner exits 3D explore mode and unlocks page scrolling, restoring scroll position cleanly.
    5. **Sticky Footer CTA:** Displays **`RM50 flat • 6 months live`** (+RM20 for 1 year) + direct **WhatsApp CTA**.

---

## 3. Division of Responsibilities
- **Owner (Human):** Customer acquisition, communicating with landlords, collecting walkthrough videos/photos (and optional layout details), reviewing finished tours, approving, delivering link + badge/QR to client, and collecting payment (DuitNow).
- **AI Agent:** Setting up the environment/tools, running the end-to-end processing CLI pipeline, building/updating the reusable web viewer, iterating on feedback, and deploying the tour + generating the listing badge/QR code.

---

## 4. Technical Stack (100% Open-Source, CLI-First, Zero Blender)
- **Workstation Hardware:** Windows 11/10 (PowerShell 5.1), **NVIDIA GeForce GTX 1650 (4 GB VRAM)**, AMD Ryzen 7 5800HS, 16 GB RAM, Python 3.10, Node.js v22, Git.
- **Compute Strategy:** **100% local** on GTX 1650 (`$0` marginal cost; close browsers/GPU apps before Brush runs). Modal (24 GB L4 GPU) is the documented emergency cloud rescue fallback if a tricky room ever exceeds 4 GB VRAM.

| Stage | Tool | Notes |
| :--- | :--- | :--- |
| 0. Automated QA Gate | `ffprobe` + Python/OpenCV (`scripts/qa_and_extract.py`) | Checks duration, resolution, bitrate, orientation consistency, blur & 50Hz flicker jumps; outputs JSON report (`--force` override for pilot footage). |
| 1. Frame Extraction | `ffmpeg` + OpenCV (`scripts/qa_and_extract.py`) | Decodes at 4 fps (`<=1024px`), splits into **80 temporal buckets**, picks the sharpest frame (Tenengrad + Laplacian) per bucket, and exports entrance `poster.jpg`. |
| 2. Camera Tracking (SfM) | **COLMAP `4.2.1`** (Windows CUDA) | `feature_extractor` (`--FeatureExtraction.use_gpu 1`, `SIMPLE_RADIAL`, `peak_threshold 0.004`) → `exhaustive_matcher` (`--FeatureMatching.use_gpu 1`) → `view_graph_calibrator` (`--database_path` only) → `global_mapper` (automatic fallback to `mapper` if `<85%` frames register). |
| 2b. Alignment & Walkable Path | **`pycolmap` (`Sim3d`)** (`scripts/align_and_path.py`) | Aligns reconstruction to Three.js **Y-up** (`+Y` up, floor `Y=0`, right-handed `det(R)=+1`, ~1.35m metric camera height), writes an **isolated** `work/brush_input/` (`images/` + aligned `sparse/0/`), and exports `tour.json` (2D occupancy grid, waypoints, `defaultPose`, `roomBounds`). |
| 3. Splat Training | **Brush `v0.3.0`** (`brush_app.exe`, Apache 2.0) | Headless WebGPU CLI on GTX 1650: `--total-steps 15000 --export-every 15000 --max-splats 400000 --sh-degree 1 --max-resolution 1024`. |
| 4. Cleanup & Compression | **`@playcanvas/splat-transform@3.13.1`** (MIT) | `-w --filter-nan -B <roomBounds> --filter-floaters 0.05,0.1,0.004 -V opacity,gt,0.08 --filter-harmonics 1` → **`room.spz` (v4, ~3–8 MB)** primary; optional `.sog` fallback generated directly from `room_raw.ply`. |
| 5. QR & Listing Badge | `qrcode` + `sharp` + `@napi-rs/canvas` (`scripts/generate_badge.mjs`) | Generates `qr.png` and FB Marketplace / Mudah cover `listing-badge.png` (*"3D Walkthrough Available — PM for Link"*). |
| 6. Web Viewer & Hosting | **`Three.js@0.180.0` + `@sparkjsdev/spark@2.4.0`** on **Cloudflare Workers Static Assets + D1** | WebGL2-first (no `SharedArrayBuffer`), `SplatMesh` at identity rotation `(0,0,0,1)`, 2D A* + `CatmullRomCurve3` glide, Scroll-to-3D pitch page, `$0` egress (25 MiB/file), D1 view counter (100k writes/day free). |

---

## 5. Folder Structure
```text
rental-3d-tours/
├── CONTEXT.md                     # Master project context (overview, decisions, verified stack)
├── .gitignore                     # Excludes .venv, raw videos, listings/*/work/, .ply, .db, node_modules, dist, .wrangler
├── .venv/                         # Python 3.10 virtual environment (opencv-python, numpy, scipy, pycolmap)
├── listings/                      # One subfolder per room/client
│   └── pilot-room/
│       ├── input/                 # Drop landlord raw.mp4 video here
│       ├── work/                  # Gitignored intermediates (images/, sfm_raw/, brush_input/, raw/room_raw.ply)
│       └── output/                # Final outputs: room.spz, tour.json, poster.jpg, qr.png, listing-badge.png
├── scripts/                       # Automated CLI pipeline scripts
│   ├── requirements.txt           # Python pipeline dependencies
│   ├── package.json               # Node pipeline deps (splat-transform, qrcode, sharp, @napi-rs/canvas)
│   ├── qa_and_extract.py          # Stage 0 QA gate + Stage 1 80-bucket sharpness extractor + poster.jpg
│   ├── align_and_path.py          # Stage 2b pycolmap.Sim3d alignment + isolated brush_input/ + tour.json
│   ├── generate_badge.mjs         # Stage 5 QR PNG + FB Marketplace/Mudah cover badge generator
│   └── run_pipeline.ps1           # One-command Windows PowerShell 5.1 pipeline orchestrator
├── viewer/                        # Reusable Three.js + Spark eye-level viewer & Scroll-to-3D pitch page
│   ├── package.json               # three@0.180.0, @sparkjsdev/spark@2.4.0, vite@8.3.0, wrangler@4.176.0
│   ├── wrangler.jsonc             # Cloudflare Workers Static Assets + D1 binding
│   ├── src/                       # worker.ts, viewer/, pitch/
│   └── public/tours/<slug>/       # Deployed tour bundles (room.spz, tour.json, poster.jpg)
└── docs/                          # Filming guide card, DM templates, deployment notes
```

---

## 6. Coordinate Frame & `tour.json` Contract
- **Coordinate System:** Aligned to **Three.js Y-up** (`+Y` up, floor plane at `Y = 0`, right-handed `det(R) = +1`, metric scale calibrated to `~1.35 m` camera eye height above floor) **before** Brush training. `SplatMesh` renders at **identity rotation `(0, 0, 0, 1)`** (no X-flip).
- **`tour.json` Schema:**
  ```json
  {
    "slug": "pilot-room",
    "title": "Pilot Room",
    "floorY": 0,
    "eyeHeight": 1.35,
    "origin": [-2.0, -2.0],
    "cellSize": 0.2,
    "cols": 20,
    "rows": 20,
    "grid": [0, 1],
    "waypoints": [{ "x": 0.0, "y": 1.35, "z": 0.0, "yaw": 0.0 }],
    "defaultPose": { "pos": [0.0, 1.35, 1.5], "yaw": 0.0, "pitch": 0.0 },
    "roomBounds": { "min": [-2.5, -0.1, -2.5], "max": [2.5, 2.8, 2.5] }
  }
  ```

---

## 7. Quick-Start Pipeline Command
Drop a test video at `listings/pilot-room/input/raw.mp4`, close GPU-heavy browser tabs, and run:
```powershell
.\scripts\run_pipeline.ps1 -Listing pilot-room -DeployToViewer
```
Useful flags: `-DryRun`, `-Steps 15000`, `-MaxSplats 400000`, `-ForceQA`, `-Sog`, `-Title "Master Room — Subang Jaya"`, `-TourUrl "https://tours.example.com/tour/pilot-room"`.
