export type ClusterDimension = 'topic' | 'voice' | 'source';

export type InteractionMode = 'IDLE' | 'CLUSTERED' | 'LOCKED_DETAIL';

export type LicenseTier = 'CC0' | 'CC-BY' | 'CC-BY-SA' | 'RESEARCH' | 'FAIR-USE';

export interface PackRangeSpec {
  pack_url: string;
  byte_start: number;
  byte_end: number;
}

export interface AudioCatalogRecord {
  id: number;
  title: string;
  duration_ms: number;
  dnsmos: number;
  prompt_text: string;
  tags: string[];
  year: number;
  platform: string;
  license_tier: LicenseTier;
  audio_url: string;
  pack_range?: PackRangeSpec;
  emotion?: string;
  topic_name?: string;
  voice_name?: string;
  voice_cluster_id?: number;
  source_category?: string;
  source_entity?: string;
  ip_binding?: 'unbundled_trial' | 'creator_ip' | 'team_reserved';
}

export interface AudioItem extends AudioCatalogRecord {
  code: string;
  duration_str: string;
  emotion: string;
  topicName: string;
  voiceName: string;
  voiceClusterId: number;
  sourceCategory: string;
  sourceEntity: string;
  sourceEntityId: number;
  ipMode: string;
  isUnboundTrial: boolean;
  isCC: boolean;
  bars: number[];
  searchBlob: string;
}

export interface AudioDataset {
  items: AudioItem[];
  topicNeighbors: Uint16Array;
  voiceNeighbors: Uint16Array;
  sourceNeighbors: Uint16Array;
  kNeighbors: number;
  mode: 'mock' | 'production';
}

export interface FilterState {
  search: string;
  dimension: ClusterDimension;
  sourceType: string;
  creator: string;
  emotion: string;
  year: string;
  unboundOnly: boolean;
  ccOnly: boolean;
}

export interface PlaybackTelemetry {
  playingId: number | null;
  progress: number;
  level: number;
  bins: Uint8Array | null;
  cacheSize: number;
}
