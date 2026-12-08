/**
 * Multi-Client Star Synchronization Engine
 * - Per-user idempotent mutations (avoids overwrite conflicts between users)
 * - Optimistic UI + 250ms per-item click coalescing + offline retry queue
 * - Server-Sent Events (SSE) live push with monotonic `seq`
 * - Delta catch-up (`GET /api/stars/delta?since_seq=...`) on reconnect / tab resume
 * - BroadcastChannel instant cross-tab sync
 */

export interface StarSyncEvent {
  seq: number;
  audio_id: number;
  user_id: string;
  starred: boolean;
  star_count: number;
}

export interface StarSnapshotResponse {
  seq: number;
  my_starred_ids: number[];
  star_counts: Record<string, number>;
}

interface PendingMutation {
  mutation_id: string;
  audio_id: number;
  starred: boolean;
  ts: number;
}

export interface StarSyncListener {
  (state: { myStarred: Set<number>; starCounts: Uint16Array; seq: number; connected: boolean }): void;
}

export class MultiClientStarSync {
  private readonly apiBase: string;
  private readonly userId: string;
  private readonly totalItems: number;
  private myStarred = new Set<number>();
  private starCounts: Uint16Array;
  private seq = 0;
  private connected = false;
  private sse: EventSource | null = null;
  private bc: BroadcastChannel | null = null;
  private pendingQueue = new Map<number, PendingMutation>();
  private flushTimers = new Map<number, number>();
  private listeners = new Set<StarSyncListener>();

  constructor(options: { apiBase?: string; userId: string; totalItems?: number }) {
    this.apiBase = (options.apiBase || '').replace(/\/$/, '');
    this.userId = options.userId;
    this.totalItems = options.totalItems ?? 10000;
    this.starCounts = new Uint16Array(this.totalItems);
    this.restoreLocal();
  }

  private restoreLocal(): void {
    try {
      const raw = localStorage.getItem('dia_tts_starred_ids');
      if (raw) {
        for (const id of JSON.parse(raw) as number[]) {
          this.myStarred.add(id);
          if (id < this.totalItems) this.starCounts[id] = Math.max(1, this.starCounts[id]);
        }
      }
      const qRaw = localStorage.getItem('dia_tts_pending_star_queue');
      if (qRaw) {
        for (const m of JSON.parse(qRaw) as PendingMutation[]) {
          this.pendingQueue.set(m.audio_id, m);
        }
      }
    } catch { /* ignore storage errors */ }
  }

  private persistLocal(): void {
    try {
      localStorage.setItem('dia_tts_starred_ids', JSON.stringify(Array.from(this.myStarred)));
      localStorage.setItem('dia_tts_pending_star_queue', JSON.stringify(Array.from(this.pendingQueue.values())));
    } catch { /* ignore */ }
  }

  subscribe(fn: StarSyncListener): () => void {
    this.listeners.add(fn);
    fn({ myStarred: this.myStarred, starCounts: this.starCounts, seq: this.seq, connected: this.connected });
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    const payload = { myStarred: this.myStarred, starCounts: this.starCounts, seq: this.seq, connected: this.connected };
    this.listeners.forEach((fn) => fn(payload));
  }

  async start(): Promise<void> {
    if (typeof BroadcastChannel !== 'undefined') {
      this.bc = new BroadcastChannel('dia_tts_stars_v1');
      this.bc.onmessage = (ev) => {
        const msg = ev.data as { type: string; event: StarSyncEvent };
        if (msg?.type === 'EVENT') this.applyEvent(msg.event, false);
      };
    }

    if (!this.apiBase) return;

    // 1. Initial snapshot load
    await this.fetchSnapshot();

    // 2. Flush any queued offline mutations
    void this.flushAllPending();

    // 3. Connect SSE live push stream
    this.connectSse();

    // 4. Catch up missed deltas when tab wakes up
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    window.addEventListener('online', this.onOnline);
  }

  stop(): void {
    this.sse?.close();
    this.sse = null;
    this.bc?.close();
    this.bc = null;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('online', this.onOnline);
  }

  private onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      void this.catchUpDelta();
    }
  };

  private onOnline = () => {
    void this.flushAllPending();
    void this.catchUpDelta();
  };

  private async fetchSnapshot(): Promise<void> {
    try {
      const res = await fetch(`${this.apiBase}/api/stars/snapshot?user_id=${encodeURIComponent(this.userId)}`);
      if (!res.ok) return;
      const snap = (await res.json()) as StarSnapshotResponse;
      this.seq = snap.seq;
      this.myStarred = new Set(snap.my_starred_ids);
      this.starCounts.fill(0);
      for (const [k, v] of Object.entries(snap.star_counts)) {
        const idx = Number(k);
        if (idx >= 0 && idx < this.totalItems) this.starCounts[idx] = v;
      }
      // Re-apply unconfirmed local optimistic mutations on top
      for (const m of this.pendingQueue.values()) {
        if (m.starred) this.myStarred.add(m.audio_id);
        else this.myStarred.delete(m.audio_id);
      }
      this.persistLocal();
      this.emit();
    } catch { /* offline fallback */ }
  }

  private async catchUpDelta(): Promise<void> {
    if (!this.apiBase) return;
    try {
      const res = await fetch(`${this.apiBase}/api/stars/delta?since_seq=${this.seq}`);
      if (res.status === 410) {
        // Cursor too old -> full snapshot resync
        await this.fetchSnapshot();
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as { events: StarSyncEvent[] };
      for (const ev of data.events) this.applyEvent(ev, false);
    } catch { /* retry next wake */ }
  }

  private connectSse(): void {
    if (!this.apiBase || typeof EventSource === 'undefined') return;
    this.sse?.close();
    const url = `${this.apiBase}/api/stars/stream?since_seq=${this.seq}`;
    const es = new EventSource(url);
    this.sse = es;

    es.onopen = () => {
      this.connected = true;
      this.emit();
    };
    es.onmessage = (e) => {
      try {
        const ev = JSON.parse(e.data) as StarSyncEvent;
        this.applyEvent(ev, true);
      } catch { /* ignore heartbeat */ }
    };
    es.onerror = () => {
      this.connected = false;
      this.emit();
    };
  }

  private applyEvent(ev: StarSyncEvent, broadcastToTabs: boolean): void {
    if (ev.seq <= this.seq && ev.seq !== 0) return;
    if (ev.seq > this.seq) this.seq = ev.seq;

    if (ev.audio_id >= 0 && ev.audio_id < this.totalItems) {
      this.starCounts[ev.audio_id] = ev.star_count;
    }
    // Only overwrite myStarred if event belongs to current user and no newer local pending mutation exists
    if (ev.user_id === this.userId && !this.pendingQueue.has(ev.audio_id)) {
      if (ev.starred) this.myStarred.add(ev.audio_id);
      else this.myStarred.delete(ev.audio_id);
    }
    this.persistLocal();
    this.emit();
    if (broadcastToTabs && this.bc) {
      this.bc.postMessage({ type: 'EVENT', event: ev });
    }
  }

  /** Optimistic 1-click toggle with 250ms per-item coalescing */
  toggle(audioId: number): boolean {
    const nextStarred = !this.myStarred.has(audioId);
    if (nextStarred) {
      this.myStarred.add(audioId);
      if (audioId < this.totalItems) this.starCounts[audioId] += 1;
    } else {
      this.myStarred.delete(audioId);
      if (audioId < this.totalItems) this.starCounts[audioId] = Math.max(0, this.starCounts[audioId] - 1);
    }

    const mutation: PendingMutation = {
      mutation_id: `${this.userId}_${Date.now()}_${audioId}`,
      audio_id: audioId,
      starred: nextStarred,
      ts: Date.now()
    };
    this.pendingQueue.set(audioId, mutation);
    this.persistLocal();
    this.emit();

    if (this.bc) {
      this.bc.postMessage({
        type: 'EVENT',
        event: { seq: 0, audio_id: audioId, user_id: this.userId, starred: nextStarred, star_count: this.starCounts[audioId] }
      });
    }

    if (this.apiBase) {
      const prevTimer = this.flushTimers.get(audioId);
      if (prevTimer) window.clearTimeout(prevTimer);
      const t = window.setTimeout(() => {
        this.flushTimers.delete(audioId);
        void this.flushOne(audioId);
      }, 250);
      this.flushTimers.set(audioId, t);
    }

    return nextStarred;
  }

  private async flushOne(audioId: number): Promise<void> {
    const m = this.pendingQueue.get(audioId);
    if (!m || !this.apiBase) return;
    try {
      const res = await fetch(`${this.apiBase}/api/stars/mutate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...m, user_id: this.userId })
      });
      if (!res.ok) return;
      const ack = (await res.json()) as StarSyncEvent;
      // Remove only if no newer click replaced it while in-flight
      if (this.pendingQueue.get(audioId)?.mutation_id === m.mutation_id) {
        this.pendingQueue.delete(audioId);
        this.persistLocal();
      }
      this.applyEvent(ack, true);
    } catch {
      // Keep in pendingQueue for automatic retry on online / next flush
    }
  }

  private async flushAllPending(): Promise<void> {
    for (const audioId of Array.from(this.pendingQueue.keys())) {
      await this.flushOne(audioId);
    }
  }
}
