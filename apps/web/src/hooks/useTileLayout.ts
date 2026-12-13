import { useEffect, useState, type RefObject } from "react";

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

/** Tile size for `count` tiles in the element, kept up to date as the element is resized. */
export function useTileLayout(ref: RefObject<HTMLElement | null>, count: number, gap: number) {
  const [box, setBox] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setBox({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);

  return bestTileSize(count, box.width, box.height, gap);
}
