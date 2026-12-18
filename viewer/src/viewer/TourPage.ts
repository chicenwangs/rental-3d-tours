import { RoomViewerEngine, type ViewerLoadState } from "./RoomViewerEngine";
import { fetchTourManifest } from "./types";
import { formatViewCount, recordTourView } from "./viewCounter";

const RESET_ICON_SVG = `
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
  <path d="M3 3v5h5" />
</svg>
`;

const DRAG_ICON_SVG = `
<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2" />
  <path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v6" />
  <path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8" />
  <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
</svg>
`;

export async function mountTourPage(root: HTMLElement, slug: string): Promise<() => void> {
  root.innerHTML = `
    <main class="tour-page">
      <div class="viewer-stage">
        <div class="viewer-canvas-wrap" data-role="canvas"></div>

        <header class="tour-hud-top">
          <div class="tour-title-chip" data-role="title">Loading room…</div>
          <button
            type="button"
            class="hud-icon-btn"
            data-role="reset"
            aria-label="Reset camera view"
            title="Reset view"
          >
            ${RESET_ICON_SVG}
          </button>
        </header>

        <div class="viewer-status-overlay" data-role="status">
          <div class="viewer-status-card">
            <div class="spinner-ring" aria-hidden="true"></div>
            <p class="viewer-status-title">Opening 3D Room</p>
            <p class="viewer-status-body">Preparing walkthrough…</p>
          </div>
        </div>

        <div class="drag-hint-pill" data-role="hint" aria-live="polite">
          ${DRAG_ICON_SVG}
          <span>Drag to look • Tap floor to move</span>
        </div>

        <div class="view-counter-badge" data-role="views" aria-label="Tour views"></div>
      </div>
    </main>
  `;

  const canvasWrap = root.querySelector<HTMLElement>('[data-role="canvas"]')!;
  const titleEl = root.querySelector<HTMLElement>('[data-role="title"]')!;
  const resetBtn = root.querySelector<HTMLButtonElement>('[data-role="reset"]')!;
  const statusEl = root.querySelector<HTMLElement>('[data-role="status"]')!;
  const hintEl = root.querySelector<HTMLElement>('[data-role="hint"]')!;
  const viewsEl = root.querySelector<HTMLElement>('[data-role="views"]')!;

  let disposed = false;
  let engine: RoomViewerEngine | null = null;
  let hintTimer: number | null = null;

  // Prevent iOS WKWebView rubber-band scroll on the full-screen tour canvas
  const preventTouchMove = (e: TouchEvent) => e.preventDefault();
  canvasWrap.addEventListener("touchmove", preventTouchMove, { passive: false });

  const hideHintPermanently = () => {
    hintEl.classList.add("is-hidden");
    if (hintTimer !== null) {
      window.clearTimeout(hintTimer);
      hintTimer = null;
    }
  };

  // Auto-fade hint gently after 4.5s even if user hasn't touched yet
  hintTimer = window.setTimeout(hideHintPermanently, 4500);

  const renderStatus = (state: ViewerLoadState) => {
    if (state.status === "ready") {
      statusEl.classList.add("is-hidden");
      statusEl.innerHTML = "";
      return;
    }

    statusEl.classList.remove("is-hidden");

    if (state.status === "loading") {
      statusEl.innerHTML = `
        <div class="viewer-status-card">
          <div class="spinner-ring" aria-hidden="true"></div>
          <p class="viewer-status-title">Opening 3D Room</p>
          <p class="viewer-status-body">${state.message}</p>
        </div>
      `;
      return;
    }

    if (state.status === "placeholder") {
      statusEl.innerHTML = `
        <div class="viewer-status-card is-compact">
          <div class="viewer-status-badge">Demo Preview Ready</div>
          <p class="viewer-status-body">${state.reason}</p>
          <span class="viewer-status-code">/tours/${slug}/room.spz</span>
        </div>
      `;
      return;
    }

    statusEl.innerHTML = `
      <div class="viewer-status-card">
        <p class="viewer-status-title">3D View Paused</p>
        <p class="viewer-status-body">${state.message}</p>
      </div>
    `;
  };

  // Fetch tour.json manifest and view count in parallel
  const [tour] = await Promise.all([
    fetchTourManifest(slug),
    recordTourView(slug).then((count) => {
      if (!disposed && count !== null) {
        viewsEl.textContent = formatViewCount(count);
      }
    }),
  ]);

  if (disposed) {
    canvasWrap.removeEventListener("touchmove", preventTouchMove);
    return () => {};
  }

  titleEl.textContent = tour.title;
  document.title = `${tour.title} — 3D Walkthrough`;

  engine = new RoomViewerEngine({
    container: canvasWrap,
    tour,
    interactive: true,
    onStatusChange: renderStatus,
    onFirstInteraction: hideHintPermanently,
  });

  const handleReset = () => {
    hideHintPermanently();
    engine?.resetView();
  };
  resetBtn.addEventListener("click", handleReset);

  return () => {
    disposed = true;
    if (hintTimer !== null) {
      window.clearTimeout(hintTimer);
    }
    resetBtn.removeEventListener("click", handleReset);
    canvasWrap.removeEventListener("touchmove", preventTouchMove);
    engine?.dispose();
    engine = null;
  };
}
