# DIA / TTS INDEX 10K (v2 — 扁平音频条 + 点击聚类 + 零 GC 虚拟池)

## 两种运行方式

1. **零构建直接打开**：双击 `standalone/dia_tts_index.html` 即可在浏览器中实测 10,000 条音频的零 GC DOM 复用池滚动、首屏大播放按钮即时试听、点击弹簧聚类与 24kHz WAV 导出。
2. **React + TypeScript + Vite 工程开发**：
   ```bash
   npm install
   npm run dev
   ```

## 性能优化清单
- **零 GC DOM 节点复用池（`standalone/dia_tts_index.html`）**：滚出视口的节点自动回收到 `nodePool` 并仅通过 `textContent` 更新缓存子引用，滚动全程零 `createElement` / `innerHTML` 解析，DOM 节点恒定 `< 160` 个。
- **CSS `contain: strict`**：将每个固定尺寸扁平音频条的布局、样式与绘制彻底隔离，消除滚动与播放态切换时的全页 Reflow。
- **按需驱动 `rAF`**：弹簧物理引擎与 FFT 实时声谱仅在运动/播放期间运行，静止时自动停帧，闲置 CPU 占用 `0%`。
- **Web Audio 单例 + 50 条 LRU 缓存 + 20ms 防爆音淡出**。

## 接入真实音频库

将采集管线产物放入 `public/data/`：
```text
public/data/
├── catalog.json          # 10,000 条元数据（含 source_category / source_entity / ip_binding）
├── topic_neighbors.bin   # Uint16Array (10000 × 16 × 2B = 320 KB)
├── voice_neighbors.bin   # Uint16Array (320 KB)
├── source_neighbors.bin  # Uint16Array (按博主/影视纪录片聚类，320 KB)
└── audio/*.webm          # Opus 64kbps 直链或 Range Pack
```

创建 `.env.local`：
```bash
VITE_USE_PROD_DATA=true
VITE_DATA_BASE_URL=http://localhost:8080
```
启动静态服务（支持 HTTP `Range` 与 CORS）：
```bash
npx serve -l 8080 --cors ./public/data
```

## 小星星收藏后端对接（`POST /api/stars`）

在 `.env.local` 中配置：
```bash
VITE_STAR_API_URL=http://localhost:8080/api/stars
```
每次点击音频条右侧小星星，前端会即时本地持久化并自动发送 JSON：
```json
{ "id": 12, "code": "0013", "starred": true, "timestamp": 1765192000000 }
```
在单文件 `standalone/dia_tts_index.html` 中，也可直接挂载 `window.__DIA_STAR_ENDPOINT__ = '/api/stars'` 或 `window.onDiaStarChange = (payload) => { ... }`，或在 `[ Filter ]` 中一键导出 `starred_tts_*.json`。

## 多客户端实时同步（`src/sync/starSyncClient.ts` + `server/star_sync_example.mjs`）

- **数据模型**：采用 `user_id + audio_id` 复合主键（各自独立标星，互不覆盖）+ 聚合热度 `star_count`。
- **同步链路**：乐观更新 + 250ms 节流合并 + 离线重试队列 + SSE 实时广播（`/api/stars/stream`）+ 断线/切回前台增量补偿（`/api/stars/delta?since_seq=...`，游标过期返回 `410` 自动降级全量快照 `/api/stars/snapshot`）+ 同浏览器多标签页 `BroadcastChannel` 瞬时同步。
- **本地联调命令**：
  ```bash
  node server/star_sync_example.mjs
  ```
