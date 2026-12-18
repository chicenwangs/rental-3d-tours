import * as THREE from "three";
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";
import { computeWalkPath } from "./pathfinding";
import { getTourAssetUrls, type TourManifest } from "./types";

export type ViewerLoadState =
  | { status: "loading"; message: string }
  | { status: "ready"; hasSplat: true }
  | { status: "placeholder"; hasSplat: false; reason: string }
  | { status: "context-lost"; message: string }
  | { status: "error"; message: string };

export interface RoomViewerOptions {
  container: HTMLElement;
  tour: TourManifest;
  interactive: boolean;
  onStatusChange?: (state: ViewerLoadState) => void;
  onFirstInteraction?: () => void;
}

interface GlideAnimation {
  curve: THREE.CatmullRomCurve3;
  startTime: number;
  durationMs: number;
}

interface ResetAnimation {
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startYaw: number;
  endYaw: number;
  startPitch: number;
  endPitch: number;
  startTime: number;
  durationMs: number;
}

const MIN_PITCH = -Math.PI * 0.41; // ~-74 deg
const MAX_PITCH = Math.PI * 0.41; // ~+74 deg
const TAP_MAX_MOVE_PX = 6;
const TAP_MAX_DURATION_MS = 300;
const LOOK_SENSITIVITY_RAD_PER_PX = 0.0046;
const MAX_RAY_HIT_DISTANCE = 18;

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function shortestAngleDelta(from: number, to: number): number {
  let diff = (to - from + Math.PI) % (Math.PI * 2);
  if (diff < 0) diff += Math.PI * 2;
  return diff - Math.PI;
}

/**
 * Mobile-first Three.js + Spark 2.4.0 3DGS room viewer engine.
 * - Identity SplatMesh rotation (0,0,0,1) matching Y-up floor=0 pipeline contract
 * - Analytical THREE.Plane floor raycasting (O(1)) + 2D A* + CatmullRomCurve3 glide
 * - Graceful architectural placeholder room when room.spz is not yet generated
 */
export class RoomViewerEngine {
  private readonly container: HTMLElement;
  private readonly tour: TourManifest;
  private readonly onStatusChange?: (state: ViewerLoadState) => void;
  private readonly onFirstInteraction?: () => void;

  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly spark: SparkRenderer;

  private splatMesh: SplatMesh | null = null;
  private placeholderGroup: THREE.Group | null = null;

  // Ground tap reticle
  private readonly reticleGroup: THREE.Group;
  private readonly reticleOuterRing: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  private readonly reticleInnerDot: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;
  private reticleActiveUntil = 0;
  private reticlePulseStart = 0;

  // Floor plane & raycaster
  private readonly floorPlane: THREE.Plane;
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private readonly hitPoint = new THREE.Vector3();

  // Camera orientation (YXZ Euler, eye-level locked)
  private yaw: number;
  private pitch: number;
  private readonly eyeY: number;

  // Animations
  private glideAnim: GlideAnimation | null = null;
  private resetAnim: ResetAnimation | null = null;
  private swayStartTime: number | null = null;
  private swayBaseYaw = 0;
  private swayDone = false;

  // Scroll-to-3D preview state (when interactive = false)
  private scrollProgress = 0;
  private interactive: boolean;
  private hasUserInteracted = false;

  // Single-thumb pointer tracking
  private activePointerId: number | null = null;
  private pointerDownX = 0;
  private pointerDownY = 0;
  private pointerLastX = 0;
  private pointerLastY = 0;
  private pointerDownTime = 0;
  private pointerMoved = false;

  private contextLost = false;
  private disposed = false;
  private resizeObserver: ResizeObserver;

  constructor(options: RoomViewerOptions) {
    this.container = options.container;
    this.tour = options.tour;
    this.interactive = options.interactive;
    this.onStatusChange = options.onStatusChange;
    this.onFirstInteraction = options.onFirstInteraction;

    this.eyeY = this.tour.floorY + this.tour.eyeHeight;
    this.floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -this.tour.floorY);

    // Scene
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0e1015);

    // Camera (portrait-friendly vertical FOV)
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(64, width / height, 0.05, 100);
    this.camera.rotation.order = "YXZ";

    this.yaw = this.tour.defaultPose.yaw;
    this.pitch = clamp(this.tour.defaultPose.pitch, MIN_PITCH, MAX_PITCH);
    this.camera.position.set(
      this.tour.defaultPose.pos[0],
      this.eyeY,
      this.tour.defaultPose.pos[2]
    );
    this.applyCameraRotation();

    // WebGL2 renderer (antialias: false recommended by Spark for mobile GPU performance)
    this.renderer = new THREE.WebGLRenderer({
      antialias: false,
      alpha: false,
      powerPreference: "high-performance",
      stencil: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.container.appendChild(this.renderer.domElement);

    // Spark 2.4.0 Gaussian Splatting renderer
    this.spark = new SparkRenderer({ renderer: this.renderer });
    this.scene.add(this.spark);

    // Ground reticle (subtle Street View floor ring)
    this.reticleGroup = new THREE.Group();
    this.reticleGroup.visible = false;

    const ringGeo = new THREE.RingGeometry(0.11, 0.16, 36);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.reticleOuterRing = new THREE.Mesh(ringGeo, ringMat);
    this.reticleOuterRing.rotation.x = -Math.PI / 2;

    const dotGeo = new THREE.CircleGeometry(0.045, 24);
    const dotMat = new THREE.MeshBasicMaterial({
      color: 0x34d399,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.reticleInnerDot = new THREE.Mesh(dotGeo, dotMat);
    this.reticleInnerDot.rotation.x = -Math.PI / 2;
    this.reticleInnerDot.position.y = 0.002;

    this.reticleGroup.add(this.reticleOuterRing, this.reticleInnerDot);
    this.scene.add(this.reticleGroup);

    // Bind WebGL context loss/restore handlers (crucial in WhatsApp/FB mobile WebViews)
    this.renderer.domElement.addEventListener("webglcontextlost", this.handleContextLost, false);
    this.renderer.domElement.addEventListener(
      "webglcontextrestored",
      this.handleContextRestored,
      false
    );

    // Pointer events for one-thumb look & tap-to-walk
    this.renderer.domElement.addEventListener("pointerdown", this.handlePointerDown);
    window.addEventListener("pointermove", this.handlePointerMove);
    window.addEventListener("pointerup", this.handlePointerUp);
    window.addEventListener("pointercancel", this.handlePointerCancel);

    // Resize handling
    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.container);
    window.addEventListener("resize", this.handleResize, { passive: true });

    // Start render loop
    this.renderer.setAnimationLoop(this.renderFrame);

    // Kick off async splat preload right away
    void this.loadSplatAsset();
  }

  public setInteractive(enabled: boolean): void {
    if (this.interactive === enabled) return;
    this.interactive = enabled;
    this.activePointerId = null;

    if (enabled) {
      // Snap cleanly to current scroll-driven pose at eye level and trigger gentle opening sway
      this.camera.position.y = this.eyeY;
      this.triggerOpeningSway();
    } else {
      this.glideAnim = null;
      this.resetAnim = null;
      this.reticleGroup.visible = false;
    }
  }

  public setScrollProgress(progress: number): void {
    this.scrollProgress = clamp(progress, 0, 1);
  }

  public triggerOpeningSway(): void {
    if (this.swayDone || this.hasUserInteracted) return;
    this.swayStartTime = performance.now();
    this.swayBaseYaw = this.yaw;
  }

  public resetView(): void {
    this.glideAnim = null;
    this.swayStartTime = null;
    this.reticleGroup.visible = false;

    this.resetAnim = {
      startPos: this.camera.position.clone(),
      endPos: new THREE.Vector3(
        this.tour.defaultPose.pos[0],
        this.eyeY,
        this.tour.defaultPose.pos[2]
      ),
      startYaw: this.yaw,
      endYaw: this.tour.defaultPose.yaw,
      startPitch: this.pitch,
      endPitch: clamp(this.tour.defaultPose.pitch, MIN_PITCH, MAX_PITCH),
      startTime: performance.now(),
      durationMs: 650,
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.renderer.setAnimationLoop(null);
    this.resizeObserver.disconnect();
    window.removeEventListener("resize", this.handleResize);
    window.removeEventListener("pointermove", this.handlePointerMove);
    window.removeEventListener("pointerup", this.handlePointerUp);
    window.removeEventListener("pointercancel", this.handlePointerCancel);

    const canvas = this.renderer.domElement;
    canvas.removeEventListener("pointerdown", this.handlePointerDown);
    canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    canvas.removeEventListener("webglcontextrestored", this.handleContextRestored);

    if (this.splatMesh) {
      this.scene.remove(this.splatMesh);
      this.splatMesh.dispose();
      this.splatMesh = null;
    }

    this.disposePlaceholderRoom();

    this.reticleOuterRing.geometry.dispose();
    this.reticleOuterRing.material.dispose();
    this.reticleInnerDot.geometry.dispose();
    this.reticleInnerDot.material.dispose();

    this.spark.dispose();
    this.renderer.dispose();
    canvas.remove();
  }

  private async loadSplatAsset(): Promise<void> {
    const { splatUrl } = getTourAssetUrls(this.tour.slug);
    this.onStatusChange?.({ status: "loading", message: "Loading 3D room walkthrough…" });

    try {
      const response = await fetch(splatUrl);
      if (this.disposed) return;

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!response.ok || contentType.includes("text/html")) {
        this.enablePlaceholderRoom("Drop your pilot video & run pipeline to load room.spz");
        return;
      }

      const buffer = await response.arrayBuffer();
      if (this.disposed) return;

      // Guard against SPA HTML fallback served with unexpected MIME type
      if (buffer.byteLength < 32 || this.looksLikeHtml(buffer)) {
        this.enablePlaceholderRoom("Drop your pilot video & run pipeline to load room.spz");
        return;
      }

      const fileBytes = new Uint8Array(buffer);
      const splatMesh = new SplatMesh({
        fileBytes,
        fileName: "room.spz",
        raycastable: false,
      });

      // Coordinate system contract: room.spz is ALREADY aligned to Three.js Y-up
      // (+Y up, floor Y=0, metric scale). Keep strict identity rotation (0, 0, 0, 1).
      splatMesh.quaternion.set(0, 0, 0, 1);
      splatMesh.position.set(0, 0, 0);

      await splatMesh.initialized;
      if (this.disposed) {
        splatMesh.dispose();
        return;
      }

      this.disposePlaceholderRoom();
      this.splatMesh = splatMesh;
      this.scene.add(splatMesh);
      this.onStatusChange?.({ status: "ready", hasSplat: true });

      if (this.interactive) {
        this.triggerOpeningSway();
      }
    } catch {
      if (this.disposed) return;
      this.enablePlaceholderRoom("Drop your pilot video & run pipeline to load room.spz");
    }
  }

  private looksLikeHtml(buffer: ArrayBuffer): boolean {
    const head = new TextDecoder("utf-8", { fatal: false })
      .decode(new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength)))
      .trimStart()
      .toLowerCase();
    return head.startsWith("<!doctype") || head.startsWith("<html");
  }

  /**
   * Builds a clean interactive architectural room shell from tour.json bounds & grid
   * so local dev & navigation testing work seamlessly before room.spz is generated.
   */
  private enablePlaceholderRoom(reason: string): void {
    if (this.placeholderGroup) return;

    const group = new THREE.Group();
    const { min, max } = this.tour.roomBounds;
    const width = Math.max(2.4, max[0] - min[0]);
    const height = Math.max(2.4, max[1] - this.tour.floorY);
    const depth = Math.max(2.4, max[2] - min[2]);
    const cx = (min[0] + max[0]) * 0.5;
    const cz = (min[2] + max[2]) * 0.5;

    // Warm interior lighting
    const hemi = new THREE.HemisphereLight(0xf6f8ff, 0x3a4052, 1.35);
    const key = new THREE.DirectionalLight(0xfff1dc, 1.1);
    key.position.set(cx + 1.5, this.tour.floorY + height - 0.3, cz + 1.2);
    group.add(hemi, key);

    // Room enclosure (BackSide so camera sits inside)
    const roomGeo = new THREE.BoxGeometry(width, height, depth);
    const wallMat = new THREE.MeshStandardMaterial({
      color: 0xd9dde6,
      roughness: 0.92,
      metalness: 0.02,
      side: THREE.BackSide,
    });
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x7c6855,
      roughness: 0.85,
      metalness: 0.05,
      side: THREE.BackSide,
    });
    const ceilMat = new THREE.MeshStandardMaterial({
      color: 0xedf0f5,
      roughness: 0.95,
      side: THREE.BackSide,
    });
    const roomBox = new THREE.Mesh(roomGeo, [
      wallMat,
      wallMat,
      ceilMat,
      floorMat,
      wallMat,
      wallMat,
    ]);
    roomBox.position.set(cx, this.tour.floorY + height * 0.5, cz);
    group.add(roomBox);

    // Subtle floor grid so tap-to-walk motion & depth feel unmistakable
    const gridHelper = new THREE.GridHelper(
      Math.max(width, depth),
      Math.round(Math.max(width, depth) / 0.4),
      0xffffff,
      0x9aa3b5
    );
    gridHelper.position.set(cx, this.tour.floorY + 0.004, cz);
    const gridMats = Array.isArray(gridHelper.material)
      ? gridHelper.material
      : [gridHelper.material];
    for (const m of gridMats) {
      m.transparent = true;
      m.opacity = 0.22;
    }
    group.add(gridHelper);

    // Minimalist bed & desk silhouettes aligned with blocked zone in pilot-room tour.json
    const bedBase = new THREE.Mesh(
      new THREE.BoxGeometry(1.45, 0.48, 1.85),
      new THREE.MeshStandardMaterial({ color: 0x3b4861, roughness: 0.85 })
    );
    bedBase.position.set(min[0] + 0.95, this.tour.floorY + 0.24, min[2] + 1.15);
    group.add(bedBase);

    const pillow = new THREE.Mesh(
      new THREE.BoxGeometry(1.1, 0.16, 0.36),
      new THREE.MeshStandardMaterial({ color: 0xf4f6fa, roughness: 0.9 })
    );
    pillow.position.set(min[0] + 0.95, this.tour.floorY + 0.56, min[2] + 0.45);
    group.add(pillow);

    // Window frame accent on back wall
    const windowGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(1.3, 1.15),
      new THREE.MeshBasicMaterial({ color: 0xe6f2ff })
    );
    windowGlow.position.set(cx + 0.55, this.tour.floorY + 1.55, min[2] + 0.02);
    group.add(windowGlow);

    this.placeholderGroup = group;
    this.scene.add(group);
    this.onStatusChange?.({ status: "placeholder", hasSplat: false, reason });

    if (this.interactive) {
      this.triggerOpeningSway();
    }
  }

  private disposePlaceholderRoom(): void {
    if (!this.placeholderGroup) return;
    this.scene.remove(this.placeholderGroup);
    this.placeholderGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) {
          obj.material.forEach((m) => m.dispose());
        } else {
          obj.material.dispose();
        }
      }
    });
    this.placeholderGroup = null;
  }

  private applyCameraRotation(): void {
    this.camera.rotation.set(this.pitch, this.yaw, 0, "YXZ");
  }

  private handleResize = (): void => {
    if (this.disposed) return;
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
  };

  private handleContextLost = (e: Event): void => {
    e.preventDefault();
    this.contextLost = true;
    this.renderer.setAnimationLoop(null);
    this.onStatusChange?.({
      status: "context-lost",
      message: "Graphics paused by browser — restoring…",
    });
  };

  private handleContextRestored = (): void => {
    this.contextLost = false;
    this.renderer.setAnimationLoop(this.renderFrame);
    if (this.splatMesh) {
      this.onStatusChange?.({ status: "ready", hasSplat: true });
    } else if (this.placeholderGroup) {
      this.onStatusChange?.({
        status: "placeholder",
        hasSplat: false,
        reason: "Drop your pilot video & run pipeline to load room.spz",
      });
    }
  };

  private markInteracted(): void {
    if (!this.hasUserInteracted) {
      this.hasUserInteracted = true;
      this.swayDone = true;
      this.swayStartTime = null;
      this.onFirstInteraction?.();
    }
  }

  private handlePointerDown = (e: PointerEvent): void => {
    if (!this.interactive || this.contextLost) return;
    if (this.activePointerId !== null) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;

    this.activePointerId = e.pointerId;
    this.pointerDownX = e.clientX;
    this.pointerDownY = e.clientY;
    this.pointerLastX = e.clientX;
    this.pointerLastY = e.clientY;
    this.pointerDownTime = performance.now();
    this.pointerMoved = false;

    // Cancel any active glide, reset, or opening sway immediately on touch
    this.glideAnim = null;
    this.resetAnim = null;
    this.swayStartTime = null;
    this.markInteracted();
  };

  private handlePointerMove = (e: PointerEvent): void => {
    if (!this.interactive || this.activePointerId !== e.pointerId) return;

    const dx = e.clientX - this.pointerLastX;
    const dy = e.clientY - this.pointerLastY;
    this.pointerLastX = e.clientX;
    this.pointerLastY = e.clientY;

    const totalDist = Math.hypot(e.clientX - this.pointerDownX, e.clientY - this.pointerDownY);
    if (totalDist >= TAP_MAX_MOVE_PX) {
      this.pointerMoved = true;
    }

    if (this.pointerMoved) {
      // One-thumb Google Street View look drag
      this.yaw += dx * LOOK_SENSITIVITY_RAD_PER_PX;
      this.pitch = clamp(this.pitch + dy * LOOK_SENSITIVITY_RAD_PER_PX, MIN_PITCH, MAX_PITCH);
      this.applyCameraRotation();
    }
  };

  private handlePointerUp = (e: PointerEvent): void => {
    if (!this.interactive || this.activePointerId !== e.pointerId) return;

    const elapsed = performance.now() - this.pointerDownTime;
    const totalDist = Math.hypot(e.clientX - this.pointerDownX, e.clientY - this.pointerDownY);
    const isFloorTap = !this.pointerMoved && totalDist < TAP_MAX_MOVE_PX && elapsed < TAP_MAX_DURATION_MS;

    this.activePointerId = null;

    if (isFloorTap) {
      this.handleFloorTap(e.clientX, e.clientY);
    }
  };

  private handlePointerCancel = (e: PointerEvent): void => {
    if (this.activePointerId === e.pointerId) {
      this.activePointerId = null;
    }
  };

  private handleFloorTap(clientX: number, clientY: number): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    this.ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );

    this.raycaster.setFromCamera(this.ndc, this.camera);
    const hit = this.raycaster.ray.intersectPlane(this.floorPlane, this.hitPoint);
    if (!hit) return;

    // Ignore taps aimed at the ceiling or extremely far horizon rays
    const distFromCamera = Math.hypot(
      hit.x - this.camera.position.x,
      hit.z - this.camera.position.z
    );
    if (distFromCamera > MAX_RAY_HIT_DISTANCE || distFromCamera < 0.08) return;

    const pathResult = computeWalkPath(
      this.tour,
      this.camera.position.x,
      this.camera.position.z,
      hit.x,
      hit.z
    );
    if (!pathResult) return;

    // Show subtle animated ground ring reticle at snapped floor destination
    const now = performance.now();
    this.reticleGroup.position.set(pathResult.target.x, this.tour.floorY + 0.02, pathResult.target.z);
    this.reticleGroup.visible = true;
    this.reticlePulseStart = now;

    // Lift waypoints to eye level and build CatmullRomCurve3
    const points3D = pathResult.waypoints.map(
      (pt) => new THREE.Vector3(pt.x, this.eyeY, pt.z)
    );

    if (points3D.length === 2) {
      // Insert midpoint so CatmullRomCurve3 smoothly interpolates 2-point straight glides
      const mid = points3D[0].clone().lerp(points3D[1], 0.5);
      points3D.splice(1, 0, mid);
    }

    const curve = new THREE.CatmullRomCurve3(points3D, false, "centripetal", 0.5);
    const pathLen = curve.getLength();
    if (pathLen < 0.05) {
      this.reticleActiveUntil = now + 500;
      return;
    }

    const durationMs = clamp(pathLen * 350, 550, 1200);
    this.reticleActiveUntil = now + durationMs + 350;
    this.glideAnim = {
      curve,
      startTime: now,
      durationMs,
    };
  }

  private renderFrame = (now: number): void => {
    if (this.disposed || this.contextLost) return;

    if (!this.interactive) {
      // Mid-scroll push-in camera choreography for Landlord Scroll-to-3D Pitch Page
      const p = easeInOutCubic(this.scrollProgress);
      const baseX = this.tour.defaultPose.pos[0];
      const baseZ = this.tour.defaultPose.pos[2];

      // Start slightly pulled back near doorway/threshold and push smoothly into room at eye level
      this.camera.position.set(
        baseX + Math.sin(p * Math.PI) * 0.22,
        this.eyeY,
        baseZ + (1 - p) * 0.72 - p * 0.18
      );
      this.yaw = this.tour.defaultPose.yaw + (p - 0.5) * 0.34;
      this.pitch = clamp(this.tour.defaultPose.pitch - (1 - p) * 0.05, MIN_PITCH, MAX_PITCH);
      this.applyCameraRotation();
    } else {
      // Opening 1-second gentle horizontal sway (signals interactivity before first touch)
      if (this.swayStartTime !== null && !this.hasUserInteracted) {
        const t = (now - this.swayStartTime) / 1000;
        if (t >= 1) {
          this.yaw = this.swayBaseYaw;
          this.swayStartTime = null;
          this.swayDone = true;
        } else {
          this.yaw = this.swayBaseYaw + Math.sin(t * Math.PI * 2) * 0.085 * (1 - t * 0.35);
        }
        this.applyCameraRotation();
      }

      // Smooth eye-level CatmullRomCurve3 glide
      if (this.glideAnim) {
        const t = clamp((now - this.glideAnim.startTime) / this.glideAnim.durationMs, 0, 1);
        const eased = easeInOutCubic(t);
        const pos = this.glideAnim.curve.getPoint(eased);
        this.camera.position.set(pos.x, this.eyeY, pos.z);
        if (t >= 1) {
          this.glideAnim = null;
        }
      }

      // Smooth Reset View interpolation
      if (this.resetAnim) {
        const t = clamp((now - this.resetAnim.startTime) / this.resetAnim.durationMs, 0, 1);
        const eased = easeInOutCubic(t);
        this.camera.position.lerpVectors(this.resetAnim.startPos, this.resetAnim.endPos, eased);
        this.camera.position.y = this.eyeY;
        this.yaw =
          this.resetAnim.startYaw +
          shortestAngleDelta(this.resetAnim.startYaw, this.resetAnim.endYaw) * eased;
        this.pitch =
          this.resetAnim.startPitch +
          (this.resetAnim.endPitch - this.resetAnim.startPitch) * eased;
        this.applyCameraRotation();
        if (t >= 1) {
          this.resetAnim = null;
        }
      }
    }

    // Animate floor reticle ripple & fade
    if (this.reticleGroup.visible) {
      if (now >= this.reticleActiveUntil) {
        this.reticleGroup.visible = false;
      } else {
        const elapsed = (now - this.reticlePulseStart) / 1000;
        const pulse = 1 + Math.sin(elapsed * 7) * 0.14;
        this.reticleOuterRing.scale.set(pulse, pulse, 1);
        const remaining = (this.reticleActiveUntil - now) / 350;
        const fade = clamp(remaining, 0, 1);
        this.reticleOuterRing.material.opacity = 0.85 * fade;
        this.reticleInnerDot.material.opacity = 0.95 * fade;
      }
    }

    this.renderer.render(this.scene, this.camera);
  };
}
