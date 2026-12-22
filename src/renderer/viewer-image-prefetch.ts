/**
 * 查看器图片邻居预取（renderer 侧）。
 *
 * 切图慢的根因是每次切图都要重新走 requestPreview → 读原图 → 解码；
 * 这里在查看器打开/切换当前图后，后台预热前后各若干张静态原图：
 *   1. requestPreview 拿到只读原图 URL 后缓存 PreviewResolution，切图时模态框
 *      可同步拿到，不再等一次 IPC 往返；
 *   2. 用 new Image() + decode() 提前解码，并保留少量已解码图层（LRU），
 *      切图时直接命中已解码位图，不再先显示糊缩略图。
 *
 * 只处理静态 image 资产；带序列/精灵表/GIF 的资产走各自播放器，不在此预热。
 */
import type { AssetSummary } from "../shared/asset-types";
import type { PreviewResolution, SerpentLibraryApi } from "../shared/library-api";

const MAX_CACHED_ENTRIES = 24;
const MAX_DECODED_BYTES = 256 * 1024 * 1024;
const MAX_SINGLE_DECODED_BYTES = 128 * 1024 * 1024;
const MAX_CONCURRENT_LOADS = 3;

type PrefetchEntry = {
  resolution: PreviewResolution;
  image: HTMLImageElement | null;
  decodedBytes: number;
  lastUsed: number;
};

const entries = new Map<string, PrefetchEntry>();
const inFlight = new Map<string, Promise<void>>();
const recentAttempts = new Map<string, number>();
const queue: Array<() => Promise<void>> = [];
let activeLoads = 0;
let useClock = 0;

const RETRY_COOLDOWN_MS = 15_000;
const MAX_ATTEMPT_KEYS = 128;

function keyFor(
  libraryId: string,
  asset: Pick<AssetSummary, "assetId" | "currentRevisionId">,
): string {
  return `${libraryId}\u0000${asset.assetId}\u0000${asset.currentRevisionId}`;
}

export function isViewerImagePrefetchable(asset: AssetSummary): boolean {
  return (
    asset.mediaType === "image"
    && asset.availability === "available"
    && !asset.sequence
    && !asset.spriteSheet
    && !/\.gif$/i.test(asset.displayName)
  );
}

/** 同步读取已预热的预览解析结果（仅当资产/修订一致且为 ready 图片）。 */
export function peekViewerPrefetchedImageResolution(
  libraryId: string,
  asset: Pick<AssetSummary, "assetId" | "currentRevisionId">,
): PreviewResolution | null {
  const entry = entries.get(keyFor(libraryId, asset));
  if (!entry) return null;
  if (
    entry.resolution.mediaType !== "image"
    || entry.resolution.status !== "ready"
    || !entry.resolution.url
  ) {
    return null;
  }
  entry.lastUsed = ++useClock;
  return entry.resolution;
}

function releaseImage(image: HTMLImageElement): void {
  try {
    image.removeAttribute("src");
  } catch {
    // 释放失败不影响功能
  }
}

function trimEntries(protectedKey?: string): void {
  if (entries.size > MAX_CACHED_ENTRIES) {
    const byAge = [...entries.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [key, entry] of byAge) {
      if (entries.size <= MAX_CACHED_ENTRIES) break;
      if (key === protectedKey) continue;
      if (entry.image) releaseImage(entry.image);
      entries.delete(key);
    }
  }
  let totalDecoded = 0;
  for (const entry of entries.values()) totalDecoded += entry.decodedBytes;
  while (totalDecoded > MAX_DECODED_BYTES) {
    let victimKey: string | null = null;
    let victimAge = Number.POSITIVE_INFINITY;
    for (const [key, entry] of entries) {
      if (key === protectedKey || !entry.image) continue;
      if (entry.lastUsed < victimAge) {
        victimAge = entry.lastUsed;
        victimKey = key;
      }
    }
    if (!victimKey) break;
    const victim = entries.get(victimKey);
    if (!victim?.image) break;
    releaseImage(victim.image);
    victim.image = null;
    totalDecoded -= victim.decodedBytes;
    victim.decodedBytes = 0;
  }
}

function loadAndDecodeImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.decoding = "async";
    let settled = false;
    const finish = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    image.onerror = () => finish(null);
    image.src = url;
    const decoded = typeof image.decode === "function"
      ? image.decode()
      : new Promise<void>((res) => {
          image.onload = () => res();
        });
    void decoded
      .then(() => {
        if (image.naturalWidth > 0 && image.naturalHeight > 0) finish(image);
        else finish(null);
      })
      .catch(() => finish(null));
  });
}

function pumpPrefetchQueue(): void {
  while (activeLoads < MAX_CONCURRENT_LOADS && queue.length > 0) {
    const task = queue.shift();
    if (!task) return;
    activeLoads += 1;
    void task()
      .catch(() => undefined)
      .finally(() => {
        activeLoads -= 1;
        pumpPrefetchQueue();
      });
  }
}

function enqueuePrefetchTask(task: () => Promise<void>): void {
  queue.push(task);
  pumpPrefetchQueue();
}

async function runPrefetch(
  api: SerpentLibraryApi,
  libraryId: string,
  key: string,
  asset: AssetSummary,
): Promise<void> {
  let entry = entries.get(key);
  if (!entry) {
    const result = await api.requestPreview({
      libraryId,
      assetId: asset.assetId,
      mode: "client",
      intent: "viewer",
    });
    if (!result.ok) return;
    const resolution = result.value;
    if (
      resolution.mediaType !== "image"
      || resolution.status !== "ready"
      || !resolution.url
    ) {
      return;
    }
    entry = {
      resolution,
      image: null,
      decodedBytes: 0,
      lastUsed: ++useClock,
    };
    entries.set(key, entry);
    trimEntries(key);
  }
  const url = entry.resolution.url;
  if (!url || entry.image) return;
  const image = await loadAndDecodeImage(url);
  if (!image) return;
  const latest = entries.get(key);
  if (!latest || latest.resolution.url !== url) return;
  const bytes = image.naturalWidth * image.naturalHeight * 4;
  if (!Number.isFinite(bytes) || bytes <= 0 || bytes > MAX_SINGLE_DECODED_BYTES) return;
  if (latest.image) releaseImage(latest.image);
  latest.image = image;
  latest.decodedBytes = bytes;
  latest.lastUsed = ++useClock;
  trimEntries(key);
}

/**
 * 后台预热单张图片；同一资产/修订重复调用会命中缓存或进行中的任务。
 * 不阻塞调用方，错误静默忽略（真正打开时模态框仍会走正常错误流程）。
 */
export function prefetchViewerImage(
  api: SerpentLibraryApi,
  libraryId: string,
  asset: AssetSummary,
): void {
  if (typeof Image === "undefined") return;
  if (!isViewerImagePrefetchable(asset)) return;
  const key = keyFor(libraryId, asset);
  const existing = entries.get(key);
  if (existing) {
    existing.lastUsed = ++useClock;
    return;
  }
  if (inFlight.has(key)) return;
  const now = Date.now();
  const lastAttempt = recentAttempts.get(key);
  if (lastAttempt !== undefined && now - lastAttempt < RETRY_COOLDOWN_MS) return;
  recentAttempts.delete(key);
  recentAttempts.set(key, now);
  if (recentAttempts.size > MAX_ATTEMPT_KEYS) {
    const oldestKey = recentAttempts.keys().next().value;
    if (oldestKey !== undefined) recentAttempts.delete(oldestKey);
  }
  const task = new Promise<void>((resolve) => {
    enqueuePrefetchTask(async () => {
      try {
        await runPrefetch(api, libraryId, key, asset);
      } finally {
        resolve();
      }
    });
  });
  inFlight.set(key, task);
  void task.finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });
}
