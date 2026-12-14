import { useEffect, useState } from "react";

const ASPECT = 16 / 9;

/**
 * The largest 16:9 tile size that fits `count` tiles into a box of `width` × `height` with `gap`
 * between them: tries every number of columns and keeps the one giving the widest tiles.
 */
export function bestTileSize(count: number, boxWidth: number, boxHeight: number, gap: number) {
  // The box's real size can be a fraction of a pixel below what was measured: a row that fills it
  // exactly would then wrap. Keep a pixel spare.
  const width = boxWidth - 1;
  const height = boxHeight - 1;
  let best = { width: 0, height: 0 };
  for (let cols = 1; cols <= Math.max(count, 1); cols++) {
    const rows = Math.ceil(count / cols);
    const w = Math.min((width - gap * (cols - 1)) / cols, ((height - gap * (rows - 1)) / rows) * ASPECT);
    if (w > best.width) best = { width: Math.floor(w), height: Math.floor(w / ASPECT) };
  }
  return best;
}

/**
 * Tile size for `count` tiles in an element, kept up to date as it is resized. Put the returned ref on
 * the element; it may change (the grid becomes a strip beside a presentation) and is followed.
 */
export function useTileLayout(count: number, gap: number) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });

  useEffect(() => {
    if (!element) return;
    const measure = () => setBox({ width: element.clientWidth, height: element.clientHeight });
    const observer = new ResizeObserver(measure);
    // Its first callback measures it too.
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  return [setElement, bestTileSize(count, box.width, box.height, gap)] as const;
}
