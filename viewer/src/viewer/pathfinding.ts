import type { TourManifest } from "./types";

export interface GridCell {
  col: number;
  row: number;
}

export interface Point2D {
  x: number;
  z: number;
}

export interface WalkPathResult {
  target: Point2D;
  waypoints: Point2D[];
  snapped: boolean;
}

export function isCellInBounds(tour: TourManifest, col: number, row: number): boolean {
  return col >= 0 && col < tour.cols && row >= 0 && row < tour.rows;
}

export function isWalkable(tour: TourManifest, col: number, row: number): boolean {
  if (!isCellInBounds(tour, col, row)) return false;
  return tour.grid[row * tour.cols + col] === 1;
}

export function worldToCell(tour: TourManifest, x: number, z: number): GridCell {
  const col = Math.floor((x - tour.origin[0]) / tour.cellSize);
  const row = Math.floor((z - tour.origin[1]) / tour.cellSize);
  return { col, row };
}

export function cellToWorld(tour: TourManifest, col: number, row: number): Point2D {
  return {
    x: tour.origin[0] + (col + 0.5) * tour.cellSize,
    z: tour.origin[1] + (row + 0.5) * tour.cellSize,
  };
}

/**
 * Finds the nearest walkable grid cell in exact Euclidean world distance.
 * Fast O(cols * rows) scan — <0.02ms for typical 20x25 single-room grids.
 */
export function findNearestWalkableCell(
  tour: TourManifest,
  worldX: number,
  worldZ: number
): GridCell | null {
  let bestCell: GridCell | null = null;
  let bestDistSq = Infinity;

  for (let row = 0; row < tour.rows; row++) {
    const cz = tour.origin[1] + (row + 0.5) * tour.cellSize;
    const dz = cz - worldZ;
    for (let col = 0; col < tour.cols; col++) {
      if (tour.grid[row * tour.cols + col] !== 1) continue;
      const cx = tour.origin[0] + (col + 0.5) * tour.cellSize;
      const dx = cx - worldX;
      const distSq = dx * dx + dz * dz;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestCell = { col, row };
      }
    }
  }

  return bestCell;
}

const DIRS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [-1, -1, Math.SQRT2],
];

function octileHeuristic(aCol: number, aRow: number, bCol: number, bRow: number): number {
  const dx = Math.abs(aCol - bCol);
  const dy = Math.abs(aRow - bRow);
  const min = Math.min(dx, dy);
  const max = Math.max(dx, dy);
  return min * Math.SQRT2 + (max - min);
}

/**
 * Zero-dependency 8-directional 2D A* pathfinding on tour.grid.
 * Prevents diagonal corner-cutting across blocked cells.
 */
export function findPathCells(
  tour: TourManifest,
  start: GridCell,
  goal: GridCell
): GridCell[] | null {
  if (start.col === goal.col && start.row === goal.row) {
    return [start];
  }

  const total = tour.cols * tour.rows;
  const startIdx = start.row * tour.cols + start.col;
  const goalIdx = goal.row * tour.cols + goal.col;

  const gScore = new Float32Array(total);
  gScore.fill(Infinity);
  gScore[startIdx] = 0;

  const fScore = new Float32Array(total);
  fScore.fill(Infinity);
  fScore[startIdx] = octileHeuristic(start.col, start.row, goal.col, goal.row);

  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);

  const closed = new Uint8Array(total);
  const inOpen = new Uint8Array(total);
  const openList: number[] = [startIdx];
  inOpen[startIdx] = 1;

  while (openList.length > 0) {
    // Pick node with lowest fScore (openList stays tiny on room grids)
    let bestOpenPos = 0;
    let currentIdx = openList[0];
    let bestF = fScore[currentIdx];

    for (let i = 1; i < openList.length; i++) {
      const idx = openList[i];
      if (fScore[idx] < bestF) {
        bestF = fScore[idx];
        bestOpenPos = i;
        currentIdx = idx;
      }
    }

    if (currentIdx === goalIdx) {
      const path: GridCell[] = [];
      let trace = currentIdx;
      while (trace !== -1) {
        path.push({
          col: trace % tour.cols,
          row: Math.floor(trace / tour.cols),
        });
        trace = cameFrom[trace];
      }
      path.reverse();
      return path;
    }

    openList[bestOpenPos] = openList[openList.length - 1];
    openList.pop();
    inOpen[currentIdx] = 0;
    closed[currentIdx] = 1;

    const cCol = currentIdx % tour.cols;
    const cRow = Math.floor(currentIdx / tour.cols);
    const currentG = gScore[currentIdx];

    for (let d = 0; d < DIRS.length; d++) {
      const [dc, dr, stepCost] = DIRS[d];
      const nCol = cCol + dc;
      const nRow = cRow + dr;

      if (!isWalkable(tour, nCol, nRow)) continue;

      // Prevent diagonal corner cutting around blocked cells
      if (dc !== 0 && dr !== 0) {
        if (!isWalkable(tour, cCol + dc, cRow) || !isWalkable(tour, cCol, cRow + dr)) {
          continue;
        }
      }

      const nIdx = nRow * tour.cols + nCol;
      if (closed[nIdx]) continue;

      const tentativeG = currentG + stepCost;
      if (tentativeG < gScore[nIdx]) {
        cameFrom[nIdx] = currentIdx;
        gScore[nIdx] = tentativeG;
        fScore[nIdx] = tentativeG + octileHeuristic(nCol, nRow, goal.col, goal.row);
        if (!inOpen[nIdx]) {
          openList.push(nIdx);
          inOpen[nIdx] = 1;
        }
      }
    }
  }

  return null;
}

/**
 * Conservative supercover grid line-of-sight check so string-pulling never clips corners.
 */
function hasLineOfSight(tour: TourManifest, a: GridCell, b: GridCell): boolean {
  const dc = b.col - a.col;
  const dr = b.row - a.row;
  const steps = Math.max(Math.abs(dc), Math.abs(dr)) * 2;
  if (steps === 0) return isWalkable(tour, a.col, a.row);

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const fx = a.col + 0.5 + dc * t;
    const fy = a.row + 0.5 + dr * t;
    const col = Math.floor(fx);
    const row = Math.floor(fy);

    if (!isWalkable(tour, col, row)) return false;

    // Slight orthogonal margin checks to prevent skimming obstacle corners
    const eps = 0.12;
    if (!isWalkable(tour, Math.floor(fx + eps), Math.floor(fy + eps))) return false;
    if (!isWalkable(tour, Math.floor(fx - eps), Math.floor(fy - eps))) return false;
    if (!isWalkable(tour, Math.floor(fx + eps), Math.floor(fy - eps))) return false;
    if (!isWalkable(tour, Math.floor(fx - eps), Math.floor(fy + eps))) return false;
  }

  return true;
}

/**
 * Line-of-sight string-pulling to collapse zig-zag A* steps into clean waypoints.
 */
export function stringPullCells(tour: TourManifest, cells: GridCell[]): GridCell[] {
  if (cells.length <= 2) return cells;

  const smoothed: GridCell[] = [cells[0]];
  let anchor = 0;

  while (anchor < cells.length - 1) {
    let farthest = anchor + 1;
    for (let test = cells.length - 1; test > anchor + 1; test--) {
      if (hasLineOfSight(tour, cells[anchor], cells[test])) {
        farthest = test;
        break;
      }
    }
    smoothed.push(cells[farthest]);
    anchor = farthest;
  }

  return smoothed;
}

/**
 * Computes a walkable, smoothed world-space path from start (x, z) to target (x, z).
 * Always snaps out-of-bounds/blocked taps to the nearest walkable cell.
 */
export function computeWalkPath(
  tour: TourManifest,
  startX: number,
  startZ: number,
  targetX: number,
  targetZ: number
): WalkPathResult | null {
  const rawGoal = worldToCell(tour, targetX, targetZ);
  let goalCell: GridCell | null = rawGoal;
  let snapped = false;

  if (!isWalkable(tour, rawGoal.col, rawGoal.row)) {
    goalCell = findNearestWalkableCell(tour, targetX, targetZ);
    snapped = true;
  }
  if (!goalCell) return null;

  const rawStart = worldToCell(tour, startX, startZ);
  let startCell: GridCell | null = rawStart;
  if (!isWalkable(tour, rawStart.col, rawStart.row)) {
    startCell = findNearestWalkableCell(tour, startX, startZ);
  }
  if (!startCell) return null;

  const exactGoalWorld = snapped
    ? cellToWorld(tour, goalCell.col, goalCell.row)
    : { x: targetX, z: targetZ };

  const rawPath = findPathCells(tour, startCell, goalCell);

  // If disconnected walkable island exists, fall back to direct move to snapped target
  if (!rawPath || rawPath.length <= 1) {
    return {
      target: exactGoalWorld,
      waypoints: [{ x: startX, z: startZ }, exactGoalWorld],
      snapped,
    };
  }

  const pulled = stringPullCells(tour, rawPath);
  const waypoints: Point2D[] = [{ x: startX, z: startZ }];

  for (let i = 1; i < pulled.length - 1; i++) {
    waypoints.push(cellToWorld(tour, pulled[i].col, pulled[i].row));
  }
  waypoints.push(exactGoalWorld);

  return {
    target: exactGoalWorld,
    waypoints,
    snapped,
  };
}
