/**
 * Session-debounced view counter backed by Cloudflare Worker + D1 (/api/view/:slug).
 * Degrades silently in local dev or offline environments without throwing.
 */

interface ViewApiPayload {
  slug?: string;
  views?: number | null;
}

export async function recordTourView(slug: string): Promise<number | null> {
  const storageKey = `r3dt_viewed_${slug}`;
  const countKey = `r3dt_views_${slug}`;

  let alreadyCounted = false;
  try {
    alreadyCounted = window.sessionStorage.getItem(storageKey) === "1";
  } catch {
    // sessionStorage may be blocked in strict private WebViews
  }

  const url = `/api/view/${encodeURIComponent(slug)}`;

  try {
    const res = await fetch(url, {
      method: alreadyCounted ? "GET" : "POST",
      headers: { Accept: "application/json" },
    });

    if (!res.ok) {
      return readCachedCount(countKey);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      // Local Vite dev server serves index.html for unknown routes
      return readCachedCount(countKey);
    }

    const payload = (await res.json()) as ViewApiPayload;
    if (typeof payload.views === "number" && Number.isFinite(payload.views)) {
      try {
        window.sessionStorage.setItem(storageKey, "1");
        window.sessionStorage.setItem(countKey, String(payload.views));
      } catch {
        // ignore storage errors
      }
      return payload.views;
    }
  } catch {
    // Network / offline fallback
  }

  return readCachedCount(countKey);
}

function readCachedCount(key: string): number | null {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export function formatViewCount(views: number): string {
  if (views === 1) return "1 view";
  if (views >= 1000) {
    return `${(views / 1000).toFixed(views >= 10000 ? 0 : 1)}k views`;
  }
  return `${views.toLocaleString()} views`;
}
