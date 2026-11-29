/**
 * Прогон клиентской очереди против API ARBook.
 * Лестница (4K / 720p / пороги канала) задана в генераторе сегментов и в selectPolicy.
 * Скрипт публикует измеренные байты и время и не подгоняет их под процент.
 *
 * Запуск: npm run stream:trial
 * API:    http://localhost:8080  (STREAM_BASE переопределяет)
 */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import {
  buildAdaptiveQueue,
  buildBaselineQueue,
  buildLowOnlyQueue,
  selectPolicy,
  segmentKey,
  tileIntersectsRoi,
  type PlanGrid,
  type PlannedSegment,
} from '../src/streaming/plan.ts'
import { deliverInOrder, type CacheEntry, type DeliveryReport } from '../src/streaming/deliver.ts'

const ANCHOR_ROI = { u0: 0.25, v0: 0.25, u1: 0.75, v1: 0.75 }
const base = (process.env.STREAM_BASE ?? 'http://localhost:8080').replace(/\/$/, '')
const contentId = 'stand-4k60'

interface SegmentInfo {
  timeIndex: number
  col: number
  row: number
  rep: string
  bytes: number
  url: string
}

interface Manifest {
  contentId: string
  frameWidth: number
  frameHeight: number
  fps: number
  cols: number
  rows: number
  segmentCount: number
  framesPerSegment: number
  segmentDurationMs: number
  channelBitsPerSecond: number
  highTileWidth: number
  highTileHeight: number
  highTargetBitsPerSecond: number
  lowTileWidth: number
  lowTileHeight: number
  lowTargetBitsPerSecond: number
  codec: string
  segments: SegmentInfo[]
}

function urlFor(segment: PlannedSegment): string {
  return `${base}/api/stream/${contentId}/segments/${segment.timeIndex}/${segment.col}/${segment.row}/${segment.rep}`
}

function sumListed(manifest: Manifest, queue: PlannedSegment[]): number {
  let total = 0
  for (const segment of queue) {
    const found = manifest.segments.find(
      (item) =>
        item.timeIndex === segment.timeIndex &&
        item.col === segment.col &&
        item.row === segment.row &&
        item.rep === segment.rep,
    )
    if (!found) {
      throw new Error(
        `В манифесте нет ${segment.timeIndex}:${segment.col}:${segment.row}:${segment.rep}`,
      )
    }
    total += found.bytes
  }
  return total
}

async function waitForManifest(): Promise<{ manifest: Manifest; stand: string | null }> {
  const url = `${base}/api/stream/${contentId}/manifest`
  const deadline = Date.now() + 180_000
  let lastError = 'нет ответа'
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok) {
        const manifest = (await response.json()) as Manifest
        return { manifest, stand: response.headers.get('x-stream-stand') }
      }
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  throw new Error(`Манифест ${url} недоступен: ${lastError}`)
}

function fmtMs(value: number | null): string {
  if (value === null) return '—'
  return value.toFixed(1).replace('.', ',')
}

function fmtPct(value: number): string {
  return (value * 100).toFixed(1).replace('.', ',')
}

function fmtMbps(bytes: number, durationSec: number): string {
  return ((bytes * 8) / durationSec / 1e6).toFixed(2).replace('.', ',')
}

function summarize(report: DeliveryReport) {
  return {
    networkBytes: report.networkBytes,
    requestCount: report.requestCount,
    cacheHits: report.cacheHits,
    allReadyMs: report.allReadyMs,
    roiReadyMs: report.roiReadyMs,
    firstRoiTransferMs: report.firstRoiTransferMs,
    order: report.samples.map((sample) => ({
      key: sample.key,
      rep: sample.rep,
      role: sample.role,
      bytes: sample.bytes,
      cacheHit: sample.cacheHit,
      queueWaitMs: sample.queueWaitMs,
      transferMs: sample.transferMs,
      finishedAtMs: sample.finishedAtMs,
    })),
  }
}

const decisions = {
  midAtStand: selectPolicy(12_000_000, 'mid'),
  midAtFull4k: selectPolicy(25_000_000, 'mid'),
  midBelowProductBand: selectPolicy(7_000_000, 'mid'),
  lowDeviceAtStand: selectPolicy(12_000_000, 'low'),
}
if (decisions.midAtStand !== 'adaptive') {
  throw new Error(`На 12 Мбит/с клиент выбрал ${decisions.midAtStand}`)
}
if (decisions.midAtFull4k !== 'baseline' || decisions.midBelowProductBand !== 'low-only') {
  throw new Error(`Пороги канала разошлись с заявкой: ${JSON.stringify(decisions)}`)
}
if (decisions.lowDeviceAtStand !== 'low-only') {
  throw new Error(`Слабое устройство выбрало ${decisions.lowDeviceAtStand}`)
}

const { manifest, stand } = await waitForManifest()
if (stand !== 'arbook-api') {
  throw new Error(`Ожидался заголовок X-Stream-Stand=arbook-api, получено ${stand ?? 'пусто'}`)
}
if (selectPolicy(manifest.channelBitsPerSecond, 'mid') !== 'adaptive') {
  throw new Error(
    `Канал стенда ${manifest.channelBitsPerSecond} бит/с не попадает в рабочий диапазон 8–12 Мбит/с`,
  )
}

const grid: PlanGrid = {
  cols: manifest.cols,
  rows: manifest.rows,
  segmentCount: manifest.segmentCount,
  nowIndex: 0,
  roi: ANCHOR_ROI,
}

const roiNowKeys = new Set<string>()
for (let row = 0; row < grid.rows; row += 1) {
  for (let col = 0; col < grid.cols; col += 1) {
    if (tileIntersectsRoi(col, row, grid.cols, grid.rows, ANCHOR_ROI)) {
      roiNowKeys.add(segmentKey(0, col, row))
    }
  }
}

const baselineQueue = buildBaselineQueue(grid)
const adaptiveQueue = buildAdaptiveQueue(grid)
const lowOnlyQueue = buildLowOnlyQueue(grid)
const baselineListed = sumListed(manifest, baselineQueue)
const adaptiveListed = sumListed(manifest, adaptiveQueue)
const lowOnlyListed = sumListed(manifest, lowOnlyQueue)

const baseline = await deliverInOrder(baselineQueue, {
  urlFor,
  cache: new Map<string, CacheEntry>(),
  roiNowKeys,
})
if (baseline.networkBytes !== baselineListed) {
  throw new Error(`Сплошной 4K: по сети ${baseline.networkBytes} байт, в манифесте ${baselineListed}`)
}

const adaptiveCache = new Map<string, CacheEntry>()
const adaptive = await deliverInOrder(adaptiveQueue, {
  urlFor,
  cache: adaptiveCache,
  roiNowKeys,
})
if (adaptive.networkBytes !== adaptiveListed) {
  throw new Error(`Очередь якоря: по сети ${adaptive.networkBytes} байт, в манифесте ${adaptiveListed}`)
}

const lowOnly = await deliverInOrder(lowOnlyQueue, {
  urlFor,
  cache: new Map<string, CacheEntry>(),
  roiNowKeys,
})
if (lowOnly.networkBytes !== lowOnlyListed) {
  throw new Error(`Только 720p: по сети ${lowOnly.networkBytes} байт, в манифесте ${lowOnlyListed}`)
}

const cached = await deliverInOrder(adaptiveQueue, {
  urlFor,
  cache: adaptiveCache,
  roiNowKeys,
})
if (cached.networkBytes !== 0 || cached.cacheHits !== adaptiveQueue.length) {
  throw new Error(
    `Повтор с ETag: тело ${cached.networkBytes} байт, попаданий ${cached.cacheHits} из ${adaptiveQueue.length}`,
  )
}

const durationSec = (manifest.segmentCount * manifest.framesPerSegment) / manifest.fps
const trafficReduction = (baseline.networkBytes - adaptive.networkBytes) / baseline.networkBytes
const record = {
  measuredAt: new Date().toISOString(),
  client: {
    platform: os.platform(),
    release: os.release(),
    node: process.version,
  },
  decisions,
  server: {
    base,
    stand,
    contentId: manifest.contentId,
    frame: `${manifest.frameWidth}x${manifest.frameHeight}`,
    fps: manifest.fps,
    codec: manifest.codec,
    grid: `${manifest.cols}x${manifest.rows}`,
    highTile: `${manifest.highTileWidth}x${manifest.highTileHeight}`,
    lowTile: `${manifest.lowTileWidth}x${manifest.lowTileHeight}`,
    highTargetBitsPerSecond: manifest.highTargetBitsPerSecond,
    lowTargetBitsPerSecond: manifest.lowTargetBitsPerSecond,
    segmentCount: manifest.segmentCount,
    framesPerSegment: manifest.framesPerSegment,
    segmentDurationMs: manifest.segmentDurationMs,
    durationSec,
    channelBitsPerSecond: manifest.channelBitsPerSecond,
    anchorRoi: ANCHOR_ROI,
    roiTilesNow: [...roiNowKeys],
  },
  baseline: summarize(baseline),
  adaptive: summarize(adaptive),
  lowOnly: summarize(lowOnly),
  cached: summarize(cached),
  trafficReduction,
  measuredBitsPerSecond: {
    baseline: (baseline.networkBytes * 8) / durationSec,
    adaptive: (adaptive.networkBytes * 8) / durationSec,
    lowOnly: (lowOnly.networkBytes * 8) / durationSec,
  },
}

const docsDir = fileURLToPath(new URL('../docs/', import.meta.url))
writeFileSync(`${docsDir}streaming-trial-protocol.json`, JSON.stringify(record, null, 2), 'utf8')

const adaptiveHead = adaptive.samples
  .slice(0, 12)
  .map((sample) => `${sample.role} ${sample.rep} t${sample.timeIndex} c${sample.col} r${sample.row}`)
  .join('\n')

const markdown = `# Протокол стенда: 4K в проекции якоря, 720p вне её

Измерено ${record.measuredAt}. Повтор: \`npm run stream:trial\` при запущенном API (\`STREAM_BASE\`, по умолчанию \`http://localhost:8080\`).

## Что измерялось

Источник — ${manifest.frameWidth}×${manifest.frameHeight}, ${manifest.fps} кадр/с, кодек ${manifest.codec}. Кадр разрезан на сетку ${manifest.cols}×${manifest.rows}. Высокое представление тайла — ${manifest.highTileWidth}×${manifest.highTileHeight} (фрагмент кадра 4K). Низкое — ${manifest.lowTileWidth}×${manifest.lowTileHeight}; четыре таких тайла по каждой стороне дают кадр 1280×720. Сегмент — ${manifest.framesPerSegment} кадра, около ${manifest.segmentDurationMs} мс. Длительность ролика на стенде — ${durationSec.toFixed(3).replace('.', ',')} с, сегментов по времени — ${manifest.segmentCount}.

Цели кодера, заданные до прогона: ${manifest.highTargetBitsPerSecond} бит/с на тайл 4K и ${manifest.lowTargetBitsPerSecond} бит/с на тайл 720p. Шестнадцать тайлов 4K дают ориентир сплошного кадра 25 Мбит/с. Четыре тайла 4K и двенадцать тайлов 720p дают рабочую точку около 10 Мбит/с.

Клиент на канале стенда ${manifest.channelBitsPerSecond} бит/с и устройстве среднего класса выбирает очередь якоря. На 25 Мбит/с тот же клиент выбирает сплошной 4K. Ниже 8 Мбит/с и на слабом устройстве он оставляет только 720p.

Сплошной 4K качает каждый тайл в высоком представлении. Очередь якоря ставит вперёд тайлы проекции (u ${ANCHOR_ROI.u0}–${ANCHOR_ROI.u1}, v ${ANCHOR_ROI.v0}–${ANCHOR_ROI.v1}) в представлении 4K, предзагружает их следующий сегмент и остальной кадр берёт как 720p. Повтор очереди шлёт \`If-None-Match\`. В трафик входит только тело ответа.

Проекция текущего сегмента: ${[...roiNowKeys].join(', ')}.

## Стенд

| Параметр | Значение |
| --- | --- |
| Сервер | API ARBook, \`X-Stream-Stand: ${stand}\`, ${base} |
| Клиент | Node ${process.version}, ${os.platform()} ${os.release()} |
| Канал | ${manifest.channelBitsPerSecond} бит/с, начальный запас ведра 1500 байт, куски по 16 КиБ, один запрос за раз |
| Кэш | ETag и \`Cache-Control: public, max-age=31536000, immutable\` |

Клиент и сервер на одной машине через 127.0.0.1. Канал режется ведром жетонов в процессе API. Отдельной сети CDN на стенде нет: заголовок только разрешает такой кэш.

Готовность зоны интереса — время от старта очереди до последнего байта тайлов якоря в сегменте 0. Передача первого тайла — только его собственный запрос.

## Результаты

| Политика | Тело, байт | Поток, Мбит/с | Готовность зоны, мс | Первый тайл зоны, мс | Весь ролик, мс | Ответы 304 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Сплошной 4K | ${baseline.networkBytes} | ${fmtMbps(baseline.networkBytes, durationSec)} | ${fmtMs(baseline.roiReadyMs)} | ${fmtMs(baseline.firstRoiTransferMs)} | ${fmtMs(baseline.allReadyMs)} | ${baseline.cacheHits} |
| 4K в зоне якоря, 720p вне её | ${adaptive.networkBytes} | ${fmtMbps(adaptive.networkBytes, durationSec)} | ${fmtMs(adaptive.roiReadyMs)} | ${fmtMs(adaptive.firstRoiTransferMs)} | ${fmtMs(adaptive.allReadyMs)} | ${adaptive.cacheHits} |
| Только 720p | ${lowOnly.networkBytes} | ${fmtMbps(lowOnly.networkBytes, durationSec)} | ${fmtMs(lowOnly.roiReadyMs)} | ${fmtMs(lowOnly.firstRoiTransferMs)} | ${fmtMs(lowOnly.allReadyMs)} | ${lowOnly.cacheHits} |
| Очередь якоря, повтор с ETag | ${cached.networkBytes} | 0 | ${fmtMs(cached.roiReadyMs)} | ${fmtMs(cached.firstRoiTransferMs)} | ${fmtMs(cached.allReadyMs)} | ${cached.cacheHits} |

Снижение объёма тела относительно сплошного 4K: **${fmtPct(trafficReduction)} %** (${baseline.networkBytes} → ${adaptive.networkBytes} байт).

Начало очереди якоря:

\`\`\`
${adaptiveHead}
\`\`\`

Сырые отметки: \`docs/streaming-trial-protocol.json\`.
`

writeFileSync(`${docsDir}streaming-trial-protocol.md`, markdown, 'utf8')

console.log(
  `Сплошной 4K ${fmtMbps(baseline.networkBytes, durationSec)} Мбит/с, очередь якоря ${fmtMbps(adaptive.networkBytes, durationSec)} Мбит/с, снижение ${fmtPct(trafficReduction)} %.`,
)
console.log(
  `Зона интереса: сплошной ${fmtMs(baseline.roiReadyMs)} мс, очередь ${fmtMs(adaptive.roiReadyMs)} мс, первый тайл ${fmtMs(adaptive.firstRoiTransferMs)} мс.`,
)
console.log(`Только 720p ${lowOnly.networkBytes} байт. Повтор с ETag: тело ${cached.networkBytes} байт.`)
