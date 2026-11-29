import { getApiUrl } from '@/api/utils/baseUrl'
import { deliverInOrder, type CacheEntry } from '@/streaming/deliver'
import {
  buildAdaptiveQueue,
  buildBaselineQueue,
  buildLowOnlyQueue,
  selectPolicy,
  type DeviceClass,
  type NormRect,
  type PlanGrid,
  type PlannedSegment,
  type StreamPolicy,
} from '@/streaming/plan'

const CONTENT_ID = 'stand-4k60'

interface SegmentInfo {
  timeIndex: number
  col: number
  row: number
  rep: string
  bytes: number
}

interface Manifest {
  cols: number
  rows: number
  segmentCount: number
  framesPerSegment: number
  fps: number
  segmentDurationMs: number
  segments: SegmentInfo[]
}

export interface StreamPass {
  policy: StreamPolicy
  bytes: number
  high: number
  low: number
  roiReadyMs: number | null
  segment: number
  cols: number
  rows: number
  tiles: { col: number; row: number; rep: string }[]
}

let manifestPromise: Promise<Manifest> | null = null
const cache = new Map<string, CacheEntry>()

export function channelBitsPerSecond(): number {
  const connection = (navigator as Navigator & { connection?: { downlink?: number } }).connection
  const mbps = connection?.downlink
  if (!mbps || mbps <= 0) return 12_000_000
  return Math.round(mbps * 1_000_000)
}

export function deviceClass(): DeviceClass {
  const cores = navigator.hardwareConcurrency ?? 8
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  if (mobile && cores <= 4) return 'low'
  return 'mid'
}

export function policyLabel(policy: StreamPolicy): string {
  if (policy === 'baseline') return 'сплошной 4K'
  if (policy === 'low-only') return 'только 720p'
  return '4K в зоне якоря, 720p вне её'
}

function loadManifest(): Promise<Manifest> {
  if (!manifestPromise) {
    manifestPromise = fetch(getApiUrl(`stream/${CONTENT_ID}/manifest`), { cache: 'no-store' }).then(
      async (response) => {
        if (!response.ok) throw new Error(`Манифест потока ответил ${response.status}`)
        return (await response.json()) as Manifest
      },
    )
  }
  return manifestPromise
}

function urlFor(segment: PlannedSegment): string {
  return getApiUrl(
    `stream/${CONTENT_ID}/segments/${segment.timeIndex}/${segment.col}/${segment.row}/${segment.rep}`,
  )
}

/** Один сегмент ролика: очередь по проекции якоря, тела сегментов забираются с API. */
export async function fetchAnchorSegment(roi: NormRect, nowIndex: number): Promise<StreamPass> {
  const manifest = await loadManifest()
  const segment = ((nowIndex % manifest.segmentCount) + manifest.segmentCount) % manifest.segmentCount
  const grid: PlanGrid = {
    cols: manifest.cols,
    rows: manifest.rows,
    segmentCount: manifest.segmentCount,
    nowIndex: segment,
    roi,
  }
  const policy = selectPolicy(channelBitsPerSecond(), deviceClass())
  const full =
    policy === 'baseline'
      ? buildBaselineQueue(grid)
      : policy === 'low-only'
        ? buildLowOnlyQueue(grid)
        : buildAdaptiveQueue(grid)
  const queue = full.filter((item) => item.timeIndex === segment)
  const roiNowKeys = new Set(
    queue.filter((item) => item.role === 'roi-now').map((item) => `${item.timeIndex}:${item.col}:${item.row}`),
  )
  const report = await deliverInOrder(queue, { urlFor, cache, roiNowKeys })
  let high = 0
  let low = 0
  for (const sample of report.samples) {
    if (sample.rep === 'high') high += 1
    else low += 1
  }
  return {
    policy,
    bytes: report.networkBytes,
    high,
    low,
    roiReadyMs: report.roiReadyMs,
    segment,
    cols: manifest.cols,
    rows: manifest.rows,
    tiles: report.samples.map((sample) => ({ col: sample.col, row: sample.row, rep: sample.rep })),
  }
}

export function segmentIndex(startedAt: number, manifestFps = 60, framesPerSegment = 2, segmentCount = 30): number {
  const durationMs = (framesPerSegment / manifestFps) * 1000
  return Math.floor((performance.now() - startedAt) / durationMs) % segmentCount
}

/** Сетка кадра: яркая клетка — тайл 4K, тёмная — 720p. */
export function paintTileGrid(
  canvas: HTMLCanvasElement,
  cols: number,
  rows: number,
  samples: { col: number; row: number; rep: string }[],
): void {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const width = canvas.width
  const height = canvas.height
  ctx.fillStyle = '#101416'
  ctx.fillRect(0, 0, width, height)
  const cellW = width / cols
  const cellH = height / rows
  for (const sample of samples) {
    ctx.fillStyle = sample.rep === 'high' ? '#1d6b63' : '#3a4650'
    ctx.fillRect(sample.col * cellW + 1, sample.row * cellH + 1, cellW - 2, cellH - 2)
    ctx.fillStyle = '#f4f7f8'
    ctx.font = '12px sans-serif'
    ctx.fillText(sample.rep === 'high' ? '4K' : '720', sample.col * cellW + 6, sample.row * cellH + 16)
  }
}
