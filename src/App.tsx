import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AudioDataset, AudioItem, ClusterDimension, FilterState, InteractionMode, PlaybackTelemetry } from './types/audio';
import { loadAudioDataset, syncStarToBackend } from './data/audioStore';
import { SOURCE_ENTITIES } from './data/mockGenerator';
import { audioEngine } from './audio/audioEngine';
import { triggerBlobDownload } from './audio/wavExporter';
import { useVirtualGrid } from './hooks/useVirtualGrid';

const RING_OFFSETS: ReadonlyArray<[number, number]> = [
  [-1, -1], [0, -1], [1, -1],
  [1, 0],            [-1, 0],
  [-1, 1],  [0, 1],  [1, 1],
  [0, -2], [2, 0], [0, 2], [-2, 0],
  [-1, -2], [1, -2], [2, -1], [-2, 1]
];

const PlayIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><polygon points="4,2 14,8 4,14" /></svg>
);
const StopIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><rect x="3.5" y="3.5" width="9" height="9" /></svg>
);
const StarIcon = ({ filled }: { filled: boolean }) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={filled ? '1' : '1.35'}>
    <polygon points="8,1.6 10,5.7 14.5,6.3 11.2,9.4 12,13.9 8,11.7 4,13.9 4.8,9.4 1.5,6.3 6,5.7" />
  </svg>
);

export default function App() {
  const [dataset, setDataset] = useState<AudioDataset | null>(null);
  const [filters, setFilters] = useState<FilterState>({
    search: '', dimension: 'topic', sourceType: '', creator: '', emotion: '', year: '', unboundOnly: false, ccOnly: false
  });
  const [subbarOpen, setSubbarOpen] = useState(false);
  const [starredOnly, setStarredOnly] = useState(false);
  const [starredIds, setStarredIds] = useState<Set<number>>(() => {
    try {
      const raw = localStorage.getItem('dia_tts_starred_ids');
      return raw ? new Set<number>(JSON.parse(raw)) : new Set<number>();
    } catch { return new Set<number>(); }
  });
  const [mode, setMode] = useState<InteractionMode>('IDLE');
  const [clusterAnchor, setClusterAnchor] = useState<{ id: number; left: number; top: number } | null>(null);
  const [clusterExpanded, setClusterExpanded] = useState(false);
  const [lockedId, setLockedId] = useState<number | null>(null);
  const [telemetry, setTelemetry] = useState<PlaybackTelemetry>({ playingId: null, progress: 0, level: 0, bins: null, cacheSize: 0 });
  const [volume, setVolume] = useState(0.75);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const hoverPlayTimerRef = useRef<number | null>(null);
  const [hoverPlayEnabled, setHoverPlayEnabled] = useState(true);

  const playSourceRef = useRef<'click' | 'hover' | null>(null);
  const hoverPreviewedIdRef = useRef<number | null>(null);

  const cancelHoverPlay = () => {
    if (hoverPlayTimerRef.current !== null) {
      window.clearTimeout(hoverPlayTimerRef.current);
      hoverPlayTimerRef.current = null;
    }
  };
  const stopIfHoverPlaying = () => {
    if (playSourceRef.current === 'hover') {
      playSourceRef.current = null;
      audioEngine.stop();
    }
  };
  const scheduleHoverPlay = (item: AudioItem) => {
    if (!hoverPlayEnabled) return;
    if (playSourceRef.current === 'click' && telemetry.playingId !== null) return;
    if (telemetry.playingId === item.id || hoverPreviewedIdRef.current === item.id) return;
    cancelHoverPlay();
    hoverPlayTimerRef.current = window.setTimeout(() => {
      hoverPlayTimerRef.current = null;
      hoverPreviewedIdRef.current = item.id;
      playSourceRef.current = 'hover';
      void audioEngine.play(item);
    }, 450);
  };

  useEffect(() => {
    void loadAudioDataset().then((ds) => {
      audioEngine.setDatasetMode(ds.mode);
      setDataset(ds);
    });
    return audioEngine.subscribe(setTelemetry);
  }, []);

  const filteredIds = useMemo(() => {
    if (!dataset) return [];
    const q = filters.search.trim().toLowerCase();
    const yr = filters.year ? Number(filters.year) : 0;
    const out: number[] = [];
    for (let i = 0; i < dataset.items.length; i++) {
      const it = dataset.items[i];
      if (starredOnly && !starredIds.has(i)) continue;
      if (filters.ccOnly && !it.isCC) continue;
      if (filters.unboundOnly && !it.isUnboundTrial) continue;
      if (filters.sourceType && it.sourceCategory !== filters.sourceType) continue;
      if (filters.creator && it.sourceEntity !== filters.creator) continue;
      if (filters.emotion && it.emotion !== filters.emotion) continue;
      if (yr && it.year !== yr) continue;
      if (q && !it.searchBlob.includes(q)) continue;
      out.push(i);
    }
    return out;
  }, [dataset, filters, starredOnly, starredIds]);

  const emotions = useMemo(() => (dataset ? Array.from(new Set(dataset.items.map((x) => x.emotion))) : []), [dataset]);
  const grid = useVirtualGrid(viewportRef, filteredIds.length, mode === 'LOCKED_DETAIL');

  const getNeighbors = (id: number, dim: ClusterDimension = filters.dimension): number[] => {
    if (!dataset) return [];
    const tbl = dim === 'topic' ? dataset.topicNeighbors : dim === 'voice' ? dataset.voiceNeighbors : dataset.sourceNeighbors;
    const off = id * dataset.kNeighbors;
    return Array.from({ length: dataset.kNeighbors }, (_, i) => tbl[off + i]);
  };

  const toggleStar = (item: AudioItem, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setStarredIds((prev) => {
      const next = new Set(prev);
      const starred = !next.has(item.id);
      if (starred) next.add(item.id);
      else next.delete(item.id);
      try { localStorage.setItem('dia_tts_starred_ids', JSON.stringify(Array.from(next))); } catch { /* noop */ }
      void syncStarToBackend({ id: item.id, code: item.code, starred, timestamp: Date.now() });
      return next;
    });
  };

  const togglePlay = (item: AudioItem, e?: React.MouseEvent) => {
    e?.stopPropagation();
    cancelHoverPlay();
    if (telemetry.playingId === item.id && playSourceRef.current === 'click') {
      playSourceRef.current = null;
      audioEngine.stop();
    } else {
      playSourceRef.current = 'click';
      void audioEngine.play(item);
    }
  };

  const openCluster = (id: number, rect: DOMRect) => {
    setClusterAnchor({ id, left: rect.left, top: rect.top });
    setClusterExpanded(false);
    setMode('CLUSTERED');
    requestAnimationFrame(() => setClusterExpanded(true));
  };

  const openDetail = (id: number) => {
    setClusterAnchor(null);
    setLockedId(id);
    setMode('LOCKED_DETAIL');
  };

  if (!dataset) return <div style={{ padding: 24, fontFamily: 'var(--font-mono)' }}>LOADING...</div>;

  const vpRect = viewportRef.current?.getBoundingClientRect();
  const cW = Math.min(grid.tileW, 196);
  const cH = grid.tileH;
  const stepX = cW + 4;
  const stepY = cH + 4;
  const cx = clusterAnchor && vpRect
    ? Math.max(vpRect.left + stepX * 2 + 12, Math.min(vpRect.right - stepX * 2 - cW - 12, clusterAnchor.left))
    : 0;
  const cy = clusterAnchor && vpRect
    ? Math.max(vpRect.top + stepY * 2 + 12, Math.min(vpRect.bottom - stepY * 2 - cH - 12, clusterAnchor.top))
    : 0;

  return (
    <>
      <header className="topbar">
        <div className="nav-left">
          <div className="brand" onClick={() => { setMode('IDLE'); setLockedId(null); setClusterAnchor(null); setFilters({ search: '', dimension: 'topic', sourceType: '', creator: '', emotion: '', year: '', unboundOnly: false, ccOnly: false }); }}>
            DIA<span>/ TTS INDEX</span>
          </div>
          {(['topic', 'voice', 'source'] as ClusterDimension[]).map((dim) => (
            <button key={dim} className={`dia-link ${filters.dimension === dim ? 'active' : ''}`} type="button" onClick={() => setFilters((f) => ({ ...f, dimension: dim }))}>
              {dim === 'topic' ? '题材' : dim === 'voice' ? '声线' : '博主/来源'}
            </button>
          ))}
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--ink-faint)' }}>{filteredIds.length.toLocaleString()}</span>
        </div>

        <div className="nav-right">
          {telemetry.playingId !== null && (
            <button className="dia-bracket" type="button" onClick={() => audioEngine.stop()}>
              {dataset.items[telemetry.playingId].code} [ 停止 ]
            </button>
          )}
          <button className={`dia-bracket ${starredOnly ? 'active' : ''}`} type="button" onClick={() => setStarredOnly((v) => !v)}>★ {starredIds.size}</button>
          <button className="dia-bracket" type="button" onClick={() => setSubbarOpen((o) => !o)}>[ Filter ]</button>
          <button className="dia-bracket" type="button" onClick={() => { const el = document.documentElement; el.setAttribute('data-theme', el.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'); }}>[ Theme ]</button>
        </div>
      </header>

      {subbarOpen && (
        <div className="subbar">
          <div className="subbar-group">
            <input className="dia-input" value={filters.search} onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))} placeholder="搜索名称 / 博主 / 影视纪录片 / 台词..." />
          </div>
          <div className="subbar-group">
            <select className="dia-select" value={filters.sourceType} onChange={(e) => setFilters((f) => ({ ...f, sourceType: e.target.value }))}>
              <option value="">全部来源</option>
              {['影视剧', '纪录片', '自媒体博主', '播客/电台', '译制/二次元'].map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <select className="dia-select" value={filters.creator} onChange={(e) => setFilters((f) => ({ ...f, creator: e.target.value }))}>
              <option value="">全部博主/出处</option>
              {SOURCE_ENTITIES.map((se) => <option key={se.id} value={se.name}>{se.name}</option>)}
            </select>
            <select className="dia-select" value={filters.emotion} onChange={(e) => setFilters((f) => ({ ...f, emotion: e.target.value }))}>
              <option value="">全部情绪</option>
              {emotions.map((em) => <option key={em} value={em}>{em}</option>)}
            </select>
            <button className={`dia-link ${filters.unboundOnly ? 'active' : ''}`} type="button" onClick={() => setFilters((f) => ({ ...f, unboundOnly: !f.unboundOnly }))}>非绑定试水池</button>
            <button className={`dia-link ${filters.ccOnly ? 'active' : ''}`} type="button" onClick={() => setFilters((f) => ({ ...f, ccOnly: !f.ccOnly }))}>CC合规集</button>
            <button className={`dia-link ${hoverPlayEnabled ? 'active' : ''}`} type="button" onClick={() => { cancelHoverPlay(); setHoverPlayEnabled((v) => !v); }}>悬停试听</button>
            <input type="range" min={0} max={1} step={0.02} value={volume} onChange={(e) => { const v = Number(e.target.value); setVolume(v); audioEngine.setVolume(v); }} />
          </div>
        </div>
      )}

      <main ref={viewportRef} className={`viewport ${subbarOpen ? 'subbar-open' : ''} ${mode === 'LOCKED_DETAIL' ? 'drawer-open' : ''}`}>
        <div className={`grid-canvas ${mode === 'CLUSTERED' ? 'is-dimmed' : ''}`} style={{ height: grid.totalHeight }}>
          {grid.visibleSlices.map(({ index, x, y }) => {
            const id = filteredIds[index];
            const item = dataset.items[id];
            const isPlaying = telemetry.playingId === id;
            const sub = filters.dimension === 'voice' ? item.voiceName : item.sourceEntity;
            return (
              <div
                key={id}
                className={`tile ${isPlaying ? 'is-playing' : ''}`}
                style={{ width: grid.tileW, height: grid.tileH, transform: `translate3d(${x}px, ${y}px, 0)` }}
                onMouseEnter={() => scheduleHoverPlay(item)}
                onMouseLeave={() => { cancelHoverPlay(); stopIfHoverPlaying(); hoverPreviewedIdRef.current = null; }}
                onClick={(e) => {
                  cancelHoverPlay();
                  const r = e.currentTarget.getBoundingClientRect();
                  if (mode === 'LOCKED_DETAIL') openDetail(id);
                  else openCluster(id, r);
                }}
              >
                <button className="tile-play-btn" type="button" onClick={(e) => togglePlay(item, e)}>
                  {isPlaying ? <StopIcon /> : <PlayIcon />}
                </button>
                <div className="tile-body">
                  <div className="tile-title">{item.title}</div>
                  <div className="tile-foot">
                    <span className="tile-src">{item.code} · {sub}</span>
                    <span>{item.duration_str}</span>
                  </div>
                </div>
                <button className={`tile-star-btn ${starredIds.has(id) ? 'is-starred' : ''}`} type="button" onClick={(e) => toggleStar(item, e)}>
                  <StarIcon filled={starredIds.has(id)} />
                </button>
                {isPlaying && <div className="tile-progress" style={{ width: `${(telemetry.progress * 100).toFixed(1)}%` }} />}
              </div>
            );
          })}
        </div>
      </main>

      {mode === 'CLUSTERED' && clusterAnchor && (
        <div className="cluster-overlay">
          <div className="cluster-backdrop" onClick={() => { setClusterAnchor(null); setMode('IDLE'); }} />
          {[clusterAnchor.id, ...getNeighbors(clusterAnchor.id)].map((cid, idx) => {
            const item = dataset.items[cid];
            const isAnchor = idx === 0;
            const isPlaying = telemetry.playingId === cid;
            const [dx, dy] = isAnchor ? [0, 0] : RING_OFFSETS[idx - 1];
            const tx = Math.round(cx + dx * stepX);
            const ty = Math.round(cy + dy * stepY);
            const sub = filters.dimension === 'topic' ? item.topicName : filters.dimension === 'voice' ? item.voiceName : item.sourceEntity;
            return (
              <div
                key={`${cid}-${idx}`}
                className={`cluster-tile ${isAnchor ? 'is-anchor' : ''} ${isPlaying ? 'is-playing' : ''}`}
                style={{
                  width: cW,
                  height: cH,
                  transform: clusterExpanded ? `translate3d(${tx}px, ${ty}px, 0)` : `translate3d(${Math.round(clusterAnchor.left)}px, ${Math.round(clusterAnchor.top)}px, 0) scale(0.8)`,
                  opacity: clusterExpanded ? 1 : 0
                }}
                onMouseEnter={() => scheduleHoverPlay(item)}
                onMouseLeave={() => { cancelHoverPlay(); stopIfHoverPlaying(); hoverPreviewedIdRef.current = null; }}
                onClick={() => { cancelHoverPlay(); openDetail(cid); }}
              >
                <button className="tile-play-btn" type="button" onClick={(e) => togglePlay(item, e)}>
                  {isPlaying ? <StopIcon /> : <PlayIcon />}
                </button>
                <div className="tile-body">
                  <div className="tile-title">{item.title}</div>
                  <div className="tile-foot">
                    <span className="tile-src">{item.code} · {sub}</span>
                    <span>{isAnchor ? '[ 详情 ]' : item.duration_str}</span>
                  </div>
                </div>
                <button className={`tile-star-btn ${starredIds.has(cid) ? 'is-starred' : ''}`} type="button" onClick={(e) => toggleStar(item, e)}>
                  <StarIcon filled={starredIds.has(cid)} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {mode === 'LOCKED_DETAIL' && lockedId !== null && (
        <aside className={`drawer ${subbarOpen ? 'subbar-open' : ''}`}>
          <div className="drawer-stage">
            <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: 'var(--font-mono)', fontSize: 10.5 }}>
              <span>{filters.dimension.toUpperCase()} / TOP-16</span>
              <button className="d-btn" type="button" onClick={() => { setLockedId(null); setMode('IDLE'); }}>[ Close ]</button>
            </div>
            <div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{dataset.items[lockedId].code} {dataset.items[lockedId].title}</div>
              <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10, opacity: 0.72, marginTop: 4 }}>
                {dataset.items[lockedId].sourceEntity} · {dataset.items[lockedId].sourceCategory} · DNSMOS {dataset.items[lockedId].dnsmos}
              </div>
            </div>
          </div>
          <div className="drawer-list">
            {[lockedId, ...getNeighbors(lockedId)].map((id, idx) => {
              const item = dataset.items[id];
              const isPlaying = telemetry.playingId === id;
              return (
                <div key={`${id}-${idx}`} className={`d-item ${idx === 0 ? 'is-anchor' : ''} ${isPlaying ? 'is-playing' : ''}`}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                    <span>{item.title}</span>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10, opacity: 0.6 }}>{item.code} · {item.duration_str}</span>
                  </div>
                  <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10, opacity: 0.68 }}>
                    {item.sourceEntity} · {item.voiceName} · DNSMOS {item.dnsmos}
                  </div>
                  <div style={{ fontSize: 12, lineHeight: 1.55 }}>{item.prompt_text}</div>
                  <div className="d-actions">
                    <button className="d-btn" type="button" onClick={() => togglePlay(item)}>{isPlaying ? '[ 停止 ]' : '[ 试听 ]'}</button>
                    <button className="d-btn" type="button" onClick={() => toggleStar(item)}>{starredIds.has(id) ? '[ ★ 已标星 ]' : '[ ☆ 贴星 ]'}</button>
                    <button className="d-btn" type="button" onClick={() => void navigator.clipboard.writeText(item.prompt_text)}>[ 复制文本 ]</button>
                    <button className="d-btn" type="button" onClick={async () => triggerBlobDownload(await audioEngine.exportWav(item, 24000), `${item.code}_24k.wav`)}>[ 24k WAV ]</button>
                    <a className="d-btn" href={item.audio_url} download style={{ textDecoration: 'none' }}>[ .webm ]</a>
                  </div>
                </div>
              );
            })}
          </div>
        </aside>
      )}
    </>
  );
}
