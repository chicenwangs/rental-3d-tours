import type { D1Database, Fetcher } from "@cloudflare/workers-types";

export interface Env {
  ASSETS: Fetcher;
  DB?: D1Database;
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/view/")) {
      const slug = decodeURIComponent(url.pathname.slice("/api/view/".length)).replace(/\/+$/, "");

      if (!slug || !SLUG_PATTERN.test(slug)) {
        return jsonResponse({ error: "Invalid tour slug" }, 400);
      }

      if (!env.DB) {
        return jsonResponse({ slug, views: null, unavailable: true }, 503);
      }

      try {
        if (request.method === "POST") {
          const row = await env.DB.prepare(
            "INSERT INTO tours (slug, views) VALUES (?, 1) ON CONFLICT(slug) DO UPDATE SET views = views + 1 RETURNING views;"
          )
            .bind(slug)
            .first<{ views: number }>();

          return jsonResponse({ slug, views: Number(row?.views ?? 1) }, 200);
        }

        if (request.method === "GET") {
          const row = await env.DB.prepare("SELECT views FROM tours WHERE slug = ?;")
            .bind(slug)
            .first<{ views: number }>();

          return jsonResponse({ slug, views: Number(row?.views ?? 0) }, 200);
        }

        return jsonResponse({ error: "Method not allowed" }, 405);
      } catch {
        return jsonResponse({ slug, views: null, unavailable: true }, 503);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    // Cast bridges standard DOM Request/Response and @cloudflare/workers-types Fetcher
    return (await env.ASSETS.fetch(
      request as unknown as Parameters<Fetcher["fetch"]>[0]
    )) as unknown as Response;
  },
};
