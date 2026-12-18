import "./styles.css";
import { DEFAULT_TOUR_SLUG } from "./config";
import { mountPitchPage } from "./pitch/PitchPage";
import { mountTourPage } from "./viewer/TourPage";
import { initDynamicViewportHeight } from "./viewer/viewport";

interface ResolvedRoute {
  mode: "pitch" | "tour";
  slug: string;
}

function sanitizeSlug(raw: string | null | undefined): string {
  const cleaned = (raw ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
  return cleaned || DEFAULT_TOUR_SLUG;
}

function resolveRoute(loc: Location): ResolvedRoute {
  const path = loc.pathname.replace(/\/+$/, "") || "/";
  const params = new URLSearchParams(loc.search);
  const queryTour = params.get("tour");
  const queryDemo = params.get("demo");
  const queryMode = params.get("mode");

  // Direct portrait renter viewer: /tour/<slug> or /t/<slug>
  const directMatch = path.match(/^\/(?:tour|t)\/([^/]+)$/);
  if (directMatch) {
    return {
      mode: "tour",
      slug: sanitizeSlug(decodeURIComponent(directMatch[1])),
    };
  }

  // /tour?tour=<slug> or /t?tour=<slug>
  if (path === "/tour" || path === "/t") {
    return {
      mode: "tour",
      slug: sanitizeSlug(queryTour),
    };
  }

  // Root /:
  // - /?tour=<slug> (without mode=pitch) opens Direct Portrait Renter Viewer
  // - /?mode=pitch&tour=<slug> or /?demo=<slug> or / opens Landlord Scroll-to-3D Pitch Page
  if (queryTour && queryMode !== "pitch") {
    return {
      mode: "tour",
      slug: sanitizeSlug(queryTour),
    };
  }

  return {
    mode: "pitch",
    slug: sanitizeSlug(queryDemo ?? queryTour ?? DEFAULT_TOUR_SLUG),
  };
}

const appRoot = document.getElementById("app");
if (!appRoot) {
  throw new Error("Missing #app mount root");
}

initDynamicViewportHeight();

let cleanupCurrentPage: (() => void) | null = null;
let mountSeq = 0;

async function renderCurrentRoute(): Promise<void> {
  const seq = ++mountSeq;
  cleanupCurrentPage?.();
  cleanupCurrentPage = null;

  const route = resolveRoute(window.location);
  const cleanup =
    route.mode === "tour"
      ? await mountTourPage(appRoot!, route.slug)
      : await mountPitchPage(appRoot!, route.slug);

  if (seq !== mountSeq) {
    cleanup();
    return;
  }
  cleanupCurrentPage = cleanup;
}

window.addEventListener("popstate", () => {
  void renderCurrentRoute();
});

void renderCurrentRoute();
