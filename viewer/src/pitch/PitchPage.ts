import { buildWhatsAppUrl, DEMO_LISTING, OFFER_COPY } from "../config";
import { RoomViewerEngine, type ViewerLoadState } from "../viewer/RoomViewerEngine";
import { fetchTourManifest, getTourAssetUrls } from "../viewer/types";
import { formatViewCount, recordTourView } from "../viewer/viewCounter";
import { createScrollLock } from "../viewer/viewport";

const WHATSAPP_ICON_SVG = `
<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
  <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2 22l5.25-1.38a9.87 9.87 0 0 0 4.79 1.22h.01c5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.85 9.85 0 0 0 12.04 2Zm5.78 14.01c-.24.68-1.41 1.3-1.95 1.38-.5.08-1.13.11-1.82-.11-.42-.13-.96-.31-1.65-.61-2.9-1.25-4.79-4.18-4.94-4.37-.14-.2-1.18-1.57-1.18-2.99 0-1.42.74-2.12 1.01-2.41.26-.29.58-.36.77-.36.19 0 .39 0 .56.01.18.01.42-.07.66.5.24.58.82 2.01.89 2.16.07.14.12.31.02.5-.1.19-.14.31-.29.48-.14.17-.31.38-.44.51-.14.14-.3.3-.13.59.17.29.75 1.24 1.61 2 1.11.99 2.04 1.3 2.33 1.44.29.14.46.12.63-.07.17-.19.72-.84.91-1.13.19-.29.39-.24.65-.14.26.1 1.68.79 1.97.94.29.14.48.22.55.34.07.12.07.7-.17 1.38Z" />
</svg>
`;

const CLOSE_ICON_SVG = `
<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M18 6 6 18" />
  <path d="m6 6 12 12" />
</svg>
`;

const RESET_ICON_SVG = `
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
  <path d="M3 3v5h5" />
</svg>
`;

const CHEVRON_DOWN_SVG = `
<svg class="scroll-cue-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="m6 9 6 6 6-6" />
</svg>
`;

const EXPLORE_ICON_SVG = `
<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <circle cx="12" cy="12" r="9" />
  <path d="m10 8 6 4-6 4V8Z" fill="currentColor" stroke="none" />
</svg>
`;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export async function mountPitchPage(root: HTMLElement, slug: string): Promise<() => void> {
  const { posterUrl } = getTourAssetUrls(slug);
  const waUrl = buildWhatsAppUrl();
  const directTourHref = `/tour/${encodeURIComponent(slug)}`;

  root.innerHTML = `
    <div class="pitch-root" data-role="pitch-root">
      <!-- Fixed full-viewport 3D canvas backdrop -->
      <div class="pitch-bg-stage">
        <div class="pitch-canvas-wrap" data-role="canvas"></div>
        <div class="pitch-bg-scrim" aria-hidden="true"></div>
      </div>

      <!-- Scrollable Landlord Pitch Story -->
      <main class="pitch-scroll-track" data-role="scroll-track">
        <!-- Stage 1 (Scroll 0%): Realistic FB Marketplace / Mudah.my room listing card -->
        <section class="pitch-section-top">
          <div class="pitch-top-eyebrow">
            <span class="pitch-eyebrow-pill">
              <span class="pitch-eyebrow-dot" aria-hidden="true"></span>
              3D Room Tour Demo
            </span>
            <span>No app needed</span>
          </div>

          <article class="listing-card" data-role="listing-card">
            <div class="listing-card-header">
              <span class="listing-platform-badge">Marketplace • Rooms</span>
              <span>${DEMO_LISTING.platformTag}</span>
            </div>

            <div class="listing-photo-frame">
              <img
                class="listing-photo-img"
                data-role="poster-img"
                src="${posterUrl}"
                alt="${DEMO_LISTING.title}"
              />
              <div class="listing-photo-fallback" data-role="poster-fallback" hidden>
                <strong style="font-size: 16px; margin-bottom: 4px;">${DEMO_LISTING.title}</strong>
                <span style="font-size: 12.5px; opacity: 0.78;">Typical flat listing photo — scroll down to step inside in 3D</span>
              </div>
              <span class="listing-photo-tag">Flat Photo Preview</span>
              <span class="listing-photo-count">1 / 6</span>
            </div>

            <div class="listing-card-body">
              <p class="listing-price">${DEMO_LISTING.price}</p>
              <h1 class="listing-title" data-role="listing-title">${DEMO_LISTING.title}</h1>
              <p class="listing-location">${DEMO_LISTING.location}</p>
              <ul class="listing-bullets">
                ${DEMO_LISTING.highlights.map((item) => `<li>${item}</li>`).join("")}
              </ul>
            </div>
          </article>

          <div class="scroll-cue">
            <span>Scroll to step inside this room in 3D</span>
            ${CHEVRON_DOWN_SVG}
          </div>
        </section>

        <!-- Stage 2 (Mid-scroll 20%–70%): Live 3D push-in + concise RM50 value lines -->
        <section class="pitch-section-mid">
          <div class="pitch-value-card">
            <p class="pitch-value-kicker">Stop Wasting Viewings</p>
            <h2 class="pitch-value-heading">Flat photos don't show real room size.</h2>
            <p class="pitch-value-copy">
              Let tenants walk every corner on their phone first — only serious renters book an in-person viewing.
            </p>
          </div>

          <div class="pitch-value-card">
            <p class="pitch-value-kicker">Send 1 Video via WhatsApp</p>
            <h2 class="pitch-value-heading">RM50 flat. Live in 24 hours.</h2>
            <p class="pitch-value-copy">
              Film a 60-second walkthrough on your phone and send it as a WhatsApp Document. Opens straight in WhatsApp &amp; Messenger — zero app install.
            </p>
          </div>
        </section>

        <!-- Stage 3 (Bottom 80%–100%): Prominent Tap to Explore CTA -->
        <section class="pitch-section-bottom">
          <div class="explore-card">
            <h2>Try walking the room yourself</h2>
            <p>
              Drag anywhere to look 360° and tap the floor to glide around — just like Google Street View.
            </p>
            <button type="button" class="btn-explore" data-role="tap-explore">
              ${EXPLORE_ICON_SVG}
              <span>Tap to Explore</span>
            </button>
            <a class="pitch-direct-link" href="${directTourHref}">
              Open full-screen renter link →
            </a>
          </div>
        </section>
      </main>

      <!-- Explore-Mode HUD (shown only while scroll-locked) -->
      <div class="explore-hud" data-role="explore-hud" aria-hidden="true">
        <div class="explore-hud-top">
          <div class="tour-title-chip" data-role="explore-title">${DEMO_LISTING.title}</div>
          <div class="explore-hud-actions">
            <button
              type="button"
              class="hud-icon-btn"
              data-role="explore-reset"
              aria-label="Reset camera view"
              title="Reset view"
            >
              ${RESET_ICON_SVG}
            </button>
            <button
              type="button"
              class="btn-close-explore"
              data-role="explore-close"
              aria-label="Close 3D explore mode"
              title="Close"
            >
              ${CLOSE_ICON_SVG}
            </button>
          </div>
        </div>

        <div class="viewer-status-overlay is-hidden" data-role="status"></div>

        <div class="drag-hint-pill is-hidden" data-role="hint">
          <span>Drag to look • Tap floor to move</span>
        </div>

        <div class="view-counter-badge" data-role="views"></div>
      </div>

      <!-- Sticky Footer CTA -->
      <footer class="pitch-sticky-footer">
        <div class="pitch-footer-inner">
          <div class="pitch-footer-copy">
            <p class="pitch-footer-price">${OFFER_COPY.priceLine}</p>
            <p class="pitch-footer-sub">${OFFER_COPY.turnaround}</p>
          </div>
          <a
            class="btn-whatsapp"
            href="${waUrl}"
            target="_blank"
            rel="noopener noreferrer"
          >
            ${WHATSAPP_ICON_SVG}
            <span>${OFFER_COPY.ctaLabel}</span>
          </a>
        </div>
      </footer>
    </div>
  `;

  const pitchRoot = root.querySelector<HTMLElement>('[data-role="pitch-root"]')!;
  const canvasWrap = root.querySelector<HTMLElement>('[data-role="canvas"]')!;
  const listingCard = root.querySelector<HTMLElement>('[data-role="listing-card"]')!;
  const listingTitleEl = root.querySelector<HTMLElement>('[data-role="listing-title"]')!;
  const posterImg = root.querySelector<HTMLImageElement>('[data-role="poster-img"]')!;
  const posterFallback = root.querySelector<HTMLElement>('[data-role="poster-fallback"]')!;
  const exploreBtn = root.querySelector<HTMLButtonElement>('[data-role="tap-explore"]')!;
  const exploreHud = root.querySelector<HTMLElement>('[data-role="explore-hud"]')!;
  const exploreTitleEl = root.querySelector<HTMLElement>('[data-role="explore-title"]')!;
  const exploreResetBtn = root.querySelector<HTMLButtonElement>('[data-role="explore-reset"]')!;
  const exploreCloseBtn = root.querySelector<HTMLButtonElement>('[data-role="explore-close"]')!;
  const statusEl = root.querySelector<HTMLElement>('[data-role="status"]')!;
  const hintEl = root.querySelector<HTMLElement>('[data-role="hint"]')!;
  const viewsEl = root.querySelector<HTMLElement>('[data-role="views"]')!;

  // Graceful fallback if poster.jpg hasn't been generated yet
  posterImg.addEventListener("error", () => {
    posterImg.hidden = true;
    posterFallback.hidden = false;
  });

  const scrollLock = createScrollLock(canvasWrap);
  let disposed = false;
  let engine: RoomViewerEngine | null = null;
  let hintDismissed = false;
  let hintTimer: number | null = null;
  let latestStatus: ViewerLoadState = { status: "loading", message: "Preloading 3D room…" };

  const hideHintPermanently = () => {
    hintDismissed = true;
    hintEl.classList.add("is-hidden");
    if (hintTimer !== null) {
      window.clearTimeout(hintTimer);
      hintTimer = null;
    }
  };

  const renderStatus = (state: ViewerLoadState) => {
    latestStatus = state;
    if (state.status === "ready") {
      statusEl.classList.add("is-hidden");
      statusEl.innerHTML = "";
      return;
    }

    if (!scrollLock.isLocked()) {
      // Keep status overlay unobtrusive until user enters explore mode
      statusEl.classList.add("is-hidden");
      return;
    }

    statusEl.classList.remove("is-hidden");
    if (state.status === "loading") {
      statusEl.innerHTML = `
        <div class="viewer-status-card is-compact">
          <div class="spinner-ring" aria-hidden="true"></div>
          <p class="viewer-status-body">${state.message}</p>
        </div>
      `;
    } else if (state.status === "placeholder") {
      statusEl.innerHTML = `
        <div class="viewer-status-card is-compact">
          <div class="viewer-status-badge">Demo Preview Ready</div>
          <p class="viewer-status-body">${state.reason}</p>
        </div>
      `;
    } else {
      statusEl.innerHTML = `
        <div class="viewer-status-card is-compact">
          <p class="viewer-status-body">${state.message}</p>
        </div>
      `;
    }
  };

  // Drive cross-fade (20%–70%) and 3D push-in from scroll position
  const updateScrollChoreography = () => {
    if (scrollLock.isLocked()) return;

    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const ratio = clamp(window.scrollY / maxScroll, 0, 1);

    // Cross-fade 3D room in smoothly from 10% -> 50% scroll
    const canvasOpacity = clamp((ratio - 0.08) / 0.36, 0, 1);
    canvasWrap.style.opacity = canvasOpacity.toFixed(3);

    // Gently fade top flat listing card as 3D takes over (18% -> 46%)
    const cardFade = 1 - clamp((ratio - 0.14) / 0.3, 0, 0.85);
    listingCard.style.opacity = cardFade.toFixed(3);

    // Drive eye-level camera push-in over 20% -> 85% scroll
    const flyProgress = clamp((ratio - 0.18) / 0.68, 0, 1);
    engine?.setScrollProgress(flyProgress);
  };

  const enterExploreMode = () => {
    scrollLock.lock();
    pitchRoot.classList.add("is-exploring");
    exploreHud.setAttribute("aria-hidden", "false");
    canvasWrap.style.opacity = "1";
    engine?.setInteractive(true);
    renderStatus(latestStatus);

    if (!hintDismissed) {
      hintEl.classList.remove("is-hidden");
      if (hintTimer !== null) window.clearTimeout(hintTimer);
      hintTimer = window.setTimeout(() => {
        hintEl.classList.add("is-hidden");
      }, 4000);
    }
  };

  const exitExploreMode = () => {
    engine?.setInteractive(false);
    pitchRoot.classList.remove("is-exploring");
    exploreHud.setAttribute("aria-hidden", "true");
    hintEl.classList.add("is-hidden");
    statusEl.classList.add("is-hidden");
    scrollLock.unlock();
    updateScrollChoreography();
  };

  const handleReset = () => {
    hideHintPermanently();
    engine?.resetView();
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && scrollLock.isLocked()) {
      exitExploreMode();
    }
  };

  exploreBtn.addEventListener("click", enterExploreMode);
  exploreCloseBtn.addEventListener("click", exitExploreMode);
  exploreResetBtn.addEventListener("click", handleReset);
  window.addEventListener("scroll", updateScrollChoreography, { passive: true });
  window.addEventListener("resize", updateScrollChoreography, { passive: true });
  window.addEventListener("keydown", handleKeyDown);

  document.title = "3D Room Walkthrough Tour — RM50 Flat for Landlords";

  // Preload tour manifest + splat silently in background while user views top listing card
  const [tour] = await Promise.all([
    fetchTourManifest(slug),
    recordTourView(slug).then((count) => {
      if (!disposed && count !== null) {
        viewsEl.textContent = formatViewCount(count);
      }
    }),
  ]);

  if (disposed) {
    return () => {};
  }

  if (tour.title) {
    listingTitleEl.textContent = tour.title;
    exploreTitleEl.textContent = tour.title;
  }

  engine = new RoomViewerEngine({
    container: canvasWrap,
    tour,
    interactive: false,
    onStatusChange: renderStatus,
    onFirstInteraction: hideHintPermanently,
  });

  updateScrollChoreography();

  return () => {
    disposed = true;
    if (hintTimer !== null) {
      window.clearTimeout(hintTimer);
    }
    exploreBtn.removeEventListener("click", enterExploreMode);
    exploreCloseBtn.removeEventListener("click", exitExploreMode);
    exploreResetBtn.removeEventListener("click", handleReset);
    window.removeEventListener("scroll", updateScrollChoreography);
    window.removeEventListener("resize", updateScrollChoreography);
    window.removeEventListener("keydown", handleKeyDown);
    scrollLock.dispose();
    engine?.dispose();
    engine = null;
  };
}
