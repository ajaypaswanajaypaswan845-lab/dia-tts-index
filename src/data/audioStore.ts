import type { AudioCatalogRecord, AudioDataset, AudioItem } from '../types/audio';
import { generateMockDataset, K_NEIGHBORS } from './mockGenerator';

export interface DataSourceConfig {
  useProductionData: boolean;
  dataBaseUrl: string;
}

export const DEFAULT_DATA_CONFIG: DataSourceConfig = {
  useProductionData: import.meta.env.VITE_USE_PROD_DATA === 'true',
  dataBaseUrl: import.meta.env.VITE_DATA_BASE_URL || '/data'
};

export type WasmOpusDecoderHook = (webmBytes: ArrayBuffer, ctx: AudioContext) => Promise<AudioBuffer>;

let registeredWasmDecoder: WasmOpusDecoderHook | null = null;
export function registerWasmOpusDecoder(decoder: WasmOpusDecoderHook): void {
  registeredWasmDecoder = decoder;
}
export function getWasmOpusDecoder(): WasmOpusDecoderHook | null {
  return registeredWasmDecoder;
}

function hydrateRecord(rec: AudioCatalogRecord): AudioItem {
  const idStr = String(rec.id + 1).padStart(4, '0');
  const emotion = rec.emotion || rec.tags[2] || rec.tags[0] || '中性';
  const topicName = rec.topic_name || rec.tags[0] || '综合题材';
  const voiceName = rec.voice_name || rec.tags[1] || '标准声线';
  const sourceCategory = rec.source_category || '影视剧';
  const sourceEntity = rec.source_entity || rec.platform;
  const isUnboundTrial = rec.ip_binding !== 'creator_ip' && rec.ip_binding !== 'team_reserved';
  const isCC = rec.license_tier === 'CC0' || rec.license_tier === 'CC-BY' || rec.license_tier === 'CC-BY-SA';

  return {
    ...rec,
    code: idStr,
    duration_str: `${(rec.duration_ms / 1000).toFixed(1)}s`,
    emotion,
    topicName,
    voiceName,
    voiceClusterId: rec.voice_cluster_id ?? (rec.id % 16),
    sourceCategory,
    sourceEntity,
    sourceEntityId: rec.id % 20,
    ipMode: isUnboundTrial ? '试水公域' : '博主声源',
    isUnboundTrial,
    isCC,
    bars: Array.from({ length: 12 }, (_, idx) => 24 + ((rec.id * 17 + idx * 31) % 68)),
    searchBlob: `${idStr} ${rec.title} ${rec.prompt_text} ${topicName} ${voiceName} ${sourceEntity} ${sourceCategory} ${rec.tags.join(' ')} ${rec.platform} ${rec.year}`.toLowerCase()
  };
}

export async function loadAudioDataset(config: DataSourceConfig = DEFAULT_DATA_CONFIG): Promise<AudioDataset> {
  if (!config.useProductionData) return generateMockDataset();

  try {
    const base = config.dataBaseUrl.replace(/\/$/, '');
    const [catalogRes, topicRes, voiceRes, sourceRes] = await Promise.all([
      fetch(`${base}/catalog.json`),
      fetch(`${base}/topic_neighbors.bin`),
      fetch(`${base}/voice_neighbors.bin`),
      fetch(`${base}/source_neighbors.bin`).catch(() => null)
    ]);

    if (!catalogRes.ok || !topicRes.ok || !voiceRes.ok) {
      throw new Error(`HTTP ${catalogRes.status}/${topicRes.status}/${voiceRes.status}`);
    }

    const [rawRecords, topicBuf, voiceBuf, sourceBuf] = await Promise.all([
      catalogRes.json() as Promise<AudioCatalogRecord[]>,
      topicRes.arrayBuffer(),
      voiceRes.arrayBuffer(),
      sourceRes && sourceRes.ok ? sourceRes.arrayBuffer() : Promise.resolve(null)
    ]);

    const topicNeighbors = new Uint16Array(topicBuf);
    return {
      items: rawRecords.map(hydrateRecord),
      topicNeighbors,
      voiceNeighbors: new Uint16Array(voiceBuf),
      sourceNeighbors: sourceBuf ? new Uint16Array(sourceBuf) : topicNeighbors,
      kNeighbors: K_NEIGHBORS,
      mode: 'production'
    };
  } catch (err) {
    console.warn('[audioStore] Falling back to 10K mock dataset:', err);
    return generateMockDataset();
  }
}

export async function fetchAudioBytes(item: AudioItem): Promise<ArrayBuffer> {
  if (item.pack_range) {
    const { pack_url, byte_start, byte_end } = item.pack_range;
    const res = await fetch(pack_url, { headers: { Range: `bytes=${byte_start}-${byte_end}` } });
    if (!res.ok && res.status !== 206) throw new Error(`Range HTTP ${res.status}`);
    return res.arrayBuffer();
  }
  const res = await fetch(item.audio_url);
  if (!res.ok) throw new Error(`Audio HTTP ${res.status}`);
  return res.arrayBuffer();
}

export interface StarEventPayload {
  id: number;
  code: string;
  starred: boolean;
  timestamp: number;
}

/**
 * Persist star/unstar event to your backend API (configure VITE_STAR_API_URL in .env.local).
 */
export async function syncStarToBackend(payload: StarEventPayload): Promise<void> {
  const endpoint = import.meta.env.VITE_STAR_API_URL;
  if (!endpoint) return;
  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    console.warn('[audioStore] Star sync failed (kept locally in localStorage):', err);
  }
}
