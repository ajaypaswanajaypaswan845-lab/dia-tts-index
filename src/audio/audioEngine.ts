import type { AudioItem, PlaybackTelemetry } from '../types/audio';
import { fetchAudioBytes, getWasmOpusDecoder } from '../data/audioStore';
import { VOICE_CLUSTERS } from '../data/mockGenerator';
import { encodeAudioBufferToWav } from './wavExporter';

interface ActiveVoice {
  id: number;
  source: AudioBufferSourceNode;
  gain: GainNode;
  startTime: number;
  duration: number;
}

class SingletonAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private freqData: Uint8Array | null = null;
  private lru = new Map<number, AudioBuffer>();
  private readonly maxCache = 50;
  private current: ActiveVoice | null = null;
  private volume = 0.75;
  private rafId: number | null = null;
  private listeners = new Set<(t: PlaybackTelemetry) => void>();
  private datasetMode: 'mock' | 'production' = 'mock';

  setDatasetMode(mode: 'mock' | 'production'): void {
    this.datasetMode = mode;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AC();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 128;
      this.analyser.smoothingTimeConstant = 0.72;
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
      this.masterGain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  setVolume(val: number): void {
    this.volume = Math.max(0, Math.min(1, val));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015);
    }
  }

  private getCached(id: number): AudioBuffer | null {
    const buf = this.lru.get(id);
    if (!buf) return null;
    this.lru.delete(id);
    this.lru.set(id, buf);
    return buf;
  }

  private putCached(id: number, buf: AudioBuffer): void {
    if (this.lru.has(id)) this.lru.delete(id);
    this.lru.set(id, buf);
    if (this.lru.size > this.maxCache) {
      const oldest = this.lru.keys().next().value;
      if (oldest !== undefined) this.lru.delete(oldest);
    }
  }

  private synthesizeFallback(item: AudioItem): AudioBuffer {
    const ctx = this.ensureContext();
    const sr = ctx.sampleRate;
    const durSec = Math.min(3.4, Math.max(1.5, (item.duration_ms / 1000) * 0.44));
    const len = Math.floor(sr * durSec);
    const buf = ctx.createBuffer(1, len, sr);
    const ch = buf.getChannelData(0);
    const vc = VOICE_CLUSTERS[item.voiceClusterId % VOICE_CLUSTERS.length];
    let seed = (item.id * 9973 + 17) >>> 0;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

    const syllables = 5 + Math.floor(rand() * 5);
    const sylDur = durSec / syllables;
    const baseF0 = vc.pitch * (0.93 + rand() * 0.14);
    let p1 = 0, p2 = 0, p3 = 0;

    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const sylIdx = Math.floor(t / sylDur);
      const localT = (t - sylIdx * sylDur) / sylDur;
      const env = localT > 0.84 ? 0 : Math.pow(Math.max(0, Math.sin((localT / 0.84) * Math.PI)), 0.72);
      const tone = (item.id + sylIdx * 3) % 4;
      const toneMult = tone === 0 ? 1.06 : tone === 1 ? 0.92 + 0.24 * localT : tone === 2 ? 0.96 - 0.16 * Math.sin(localT * Math.PI) : 1.16 - 0.28 * localT;
      const f0 = baseF0 * toneMult * (1 + 0.008 * Math.sin(2 * Math.PI * 5.5 * t));
      p1 += (2 * Math.PI * f0) / sr;
      p2 += (2 * Math.PI * vc.f1) / sr;
      p3 += (2 * Math.PI * vc.f2) / sr;
      const glottal = Math.sin(p1) + 0.45 * Math.sin(2 * p1) + 0.22 * Math.sin(3 * p1);
      const formant = 0.55 * Math.sin(p2) + 0.28 * Math.sin(p3);
      const edge = Math.min(1, i / (sr * 0.01), (len - 1 - i) / (sr * 0.01));
      ch[i] = (glottal * 0.48 + formant * 0.34) * env * 0.36 * edge;
    }
    return buf;
  }

  async getOrDecodeBuffer(item: AudioItem): Promise<AudioBuffer> {
    const cached = this.getCached(item.id);
    if (cached) return cached;

    const ctx = this.ensureContext();
    let decoded: AudioBuffer;
    if (this.datasetMode === 'production') {
      try {
        const bytes = await fetchAudioBytes(item);
        try {
          decoded = await ctx.decodeAudioData(bytes.slice(0));
        } catch (nativeErr) {
          const wasm = getWasmOpusDecoder();
          if (wasm) decoded = await wasm(bytes, ctx);
          else throw nativeErr;
        }
      } catch {
        decoded = this.synthesizeFallback(item);
      }
    } else {
      decoded = this.synthesizeFallback(item);
    }

    this.putCached(item.id, decoded);
    return decoded;
  }

  stop(): void {
    if (!this.current || !this.ctx) return;
    const prev = this.current;
    this.current = null;
    const now = this.ctx.currentTime;
    try {
      prev.gain.gain.cancelScheduledValues(now);
      prev.gain.gain.setValueAtTime(Math.max(0.0001, prev.gain.gain.value), now);
      prev.gain.gain.linearRampToValueAtTime(0.0001, now + 0.02);
      prev.source.stop(now + 0.024);
    } catch { /* noop */ }
    this.stopMeter();
    this.emit({ playingId: null, progress: 0, level: 0, bins: null, cacheSize: this.lru.size });
  }

  async play(item: AudioItem): Promise<void> {
    const ctx = this.ensureContext();
    if (this.current) {
      const prev = this.current;
      this.current = null;
      const now = ctx.currentTime;
      try {
        prev.gain.gain.cancelScheduledValues(now);
        prev.gain.gain.setValueAtTime(Math.max(0.0001, prev.gain.gain.value), now);
        prev.gain.gain.linearRampToValueAtTime(0.0001, now + 0.02);
        prev.source.stop(now + 0.024);
      } catch { /* noop */ }
    }

    const buf = await this.getOrDecodeBuffer(item);
    const now = ctx.currentTime;
    const source = ctx.createBufferSource();
    source.buffer = buf;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(1.0, now + 0.012);
    source.connect(gain);
    gain.connect(this.masterGain!);
    source.start(now);

    const active: ActiveVoice = { id: item.id, source, gain, startTime: now, duration: buf.duration };
    this.current = active;
    source.onended = () => {
      if (this.current === active) {
        this.current = null;
        this.stopMeter();
        this.emit({ playingId: null, progress: 0, level: 0, bins: null, cacheSize: this.lru.size });
      }
    };

    this.startMeter();
    this.emit({ playingId: item.id, progress: 0, level: 0.25, bins: this.freqData, cacheSize: this.lru.size });
  }

  async exportWav(item: AudioItem, sampleRate: 24000 | 48000 = 24000): Promise<Blob> {
    return encodeAudioBufferToWav(await this.getOrDecodeBuffer(item), sampleRate);
  }

  subscribe(fn: (t: PlaybackTelemetry) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(t: PlaybackTelemetry): void {
    this.listeners.forEach((fn) => fn(t));
  }

  private startMeter(): void {
    if (this.rafId !== null) return;
    const tick = () => {
      if (!this.current || !this.ctx || !this.analyser || !this.freqData) {
        this.rafId = null;
        return;
      }
      const progress = Math.min(1, Math.max(0, (this.ctx.currentTime - this.current.startTime) / this.current.duration));
      this.analyser.getByteFrequencyData(this.freqData);
      let sum = 0;
      for (let i = 0; i < 24; i++) sum += this.freqData[i];
      const level = Math.min(1, (sum / (24 * 255)) * 1.8);
      this.emit({ playingId: this.current.id, progress, level, bins: this.freqData, cacheSize: this.lru.size });
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopMeter(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}

export const audioEngine = new SingletonAudioEngine();
