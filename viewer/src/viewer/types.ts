export interface TourWaypoint {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

export interface TourPose {
  pos: [number, number, number];
  yaw: number;
  pitch: number;
}

export interface TourBounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface TourManifest {
  slug: string;
  title: string;
  floorY: number;
  eyeHeight: number;
  origin: [number, number];
  cellSize: number;
  cols: number;
  rows: number;
  grid: number[];
  waypoints: TourWaypoint[];
  defaultPose: TourPose;
  roomBounds: TourBounds;
}

export function getTourAssetUrls(slug: string) {
  const safeSlug = encodeURIComponent(slug);
  const base = `/tours/${safeSlug}`;
  return {
    manifestUrl: `${base}/tour.json`,
    splatUrl: `${base}/room.spz`,
    posterUrl: `${base}/poster.jpg`,
  };
}

export function createFallbackManifest(slug: string): TourManifest {
  const cols = 20;
  const rows = 20;
  const grid = new Array<number>(cols * rows).fill(0);
  for (let r = 2; r < rows - 2; r++) {
    for (let c = 2; c < cols - 2; c++) {
      grid[r * cols + c] = 1;
    }
  }
  return {
    slug,
    title: slug
      .split(/[-_]+/)
      .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ""))
      .join(" "),
    floorY: 0,
    eyeHeight: 1.35,
    origin: [-2.0, -2.0],
    cellSize: 0.2,
    cols,
    rows,
    grid,
    waypoints: [{ x: 0, y: 1.35, z: 1.4, yaw: 0 }],
    defaultPose: { pos: [0, 1.35, 1.5], yaw: 0, pitch: 0 },
    roomBounds: { min: [-2, -0.1, -2], max: [2, 2.8, 2] },
  };
}

export async function fetchTourManifest(slug: string): Promise<TourManifest> {
  const { manifestUrl } = getTourAssetUrls(slug);
  try {
    const res = await fetch(manifestUrl, { cache: "no-cache" });
    if (!res.ok) {
      return createFallbackManifest(slug);
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("json") && !contentType.includes("text/plain")) {
      return createFallbackManifest(slug);
    }
    const data = (await res.json()) as Partial<TourManifest>;
    const fallback = createFallbackManifest(slug);
    return {
      slug: typeof data.slug === "string" && data.slug ? data.slug : fallback.slug,
      title: typeof data.title === "string" && data.title ? data.title : fallback.title,
      floorY: typeof data.floorY === "number" ? data.floorY : fallback.floorY,
      eyeHeight: typeof data.eyeHeight === "number" ? data.eyeHeight : fallback.eyeHeight,
      origin:
        Array.isArray(data.origin) && data.origin.length === 2
          ? [Number(data.origin[0]), Number(data.origin[1])]
          : fallback.origin,
      cellSize: typeof data.cellSize === "number" && data.cellSize > 0 ? data.cellSize : fallback.cellSize,
      cols: typeof data.cols === "number" && data.cols > 0 ? Math.floor(data.cols) : fallback.cols,
      rows: typeof data.rows === "number" && data.rows > 0 ? Math.floor(data.rows) : fallback.rows,
      grid: Array.isArray(data.grid) && data.grid.length > 0 ? data.grid : fallback.grid,
      waypoints: Array.isArray(data.waypoints) ? data.waypoints : fallback.waypoints,
      defaultPose: data.defaultPose?.pos ? data.defaultPose : fallback.defaultPose,
      roomBounds:
        data.roomBounds?.min && data.roomBounds?.max ? data.roomBounds : fallback.roomBounds,
    };
  } catch {
    return createFallbackManifest(slug);
  }
}
