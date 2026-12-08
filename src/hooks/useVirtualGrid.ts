import { useEffect, useMemo, useState } from 'react';

export const GRID_GUTTER = 4;
export const TILE_HEIGHT = 56;

export interface VirtualGridMetrics {
  cols: number;
  tileW: number;
  tileH: number;
  totalHeight: number;
  visibleSlices: Array<{ index: number; x: number; y: number }>;
}

export function resolveColumns(width: number): number {
  if (width >= 1520) return 7;
  if (width >= 1200) return 6;
  if (width >= 960) return 5;
  if (width >= 720) return 4;
  if (width >= 480) return 3;
  return 2;
}

export function useVirtualGrid(
  viewportRef: React.RefObject<HTMLDivElement | null>,
  itemCount: number,
  drawerOpen: boolean,
  overscanRows = 2
): VirtualGridMetrics {
  const [box, setBox] = useState({ width: 1280, height: 800 });
  const [scrollTop, setScrollTop] = useState(0);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => setBox({ width: el.clientWidth - GRID_GUTTER * 2, height: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);

    let rafId: number | null = null;
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        setScrollTop(el.scrollTop);
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', onScroll);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [viewportRef, drawerOpen]);

  return useMemo(() => {
    const cols = resolveColumns(box.width);
    const tileW = Math.max(130, Math.floor((box.width - GRID_GUTTER * (cols - 1)) / cols));
    const strideX = tileW + GRID_GUTTER;
    const strideY = TILE_HEIGHT + GRID_GUTTER;
    const totalRows = Math.ceil(itemCount / cols);
    const totalHeight = totalRows * strideY;
    const startRow = Math.max(0, Math.floor(scrollTop / strideY) - overscanRows);
    const endRow = Math.min(totalRows - 1, Math.ceil((scrollTop + box.height) / strideY) + overscanRows);

    const visibleSlices: VirtualGridMetrics['visibleSlices'] = [];
    if (itemCount > 0 && endRow >= startRow) {
      const startIndex = startRow * cols;
      const endIndex = Math.min(itemCount - 1, (endRow + 1) * cols - 1);
      for (let index = startIndex; index <= endIndex; index++) {
        visibleSlices.push({
          index,
          x: (index % cols) * strideX,
          y: Math.floor(index / cols) * strideY
        });
      }
    }
    return { cols, tileW, tileH: TILE_HEIGHT, totalHeight, visibleSlices };
  }, [box.width, box.height, scrollTop, itemCount, overscanRows]);
}
