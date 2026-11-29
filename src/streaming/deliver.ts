import {
  segmentKey,
  type PlannedSegment,
  type Representation,
  type SegmentRole,
} from './plan'

export interface DeliverySample {
  key: string
  timeIndex: number
  col: number
  row: number
  rep: Representation
  role: SegmentRole
  bytes: number
  cacheHit: boolean
  /** От старта очереди до начала этого запроса. */
  queueWaitMs: number
  /** От начала запроса до последнего байта тела. */
  transferMs: number
  /** От старта очереди до последнего байта. */
  finishedAtMs: number
}

export interface DeliveryReport {
  networkBytes: number
  requestCount: number
  cacheHits: number
  allReadyMs: number
  /** Момент, когда все тайлы якоря текущего сегмента уже приняты. */
  roiReadyMs: number | null
  /** Время приёма первого такого тайла, без ожидания остальных. */
  firstRoiTransferMs: number | null
  samples: DeliverySample[]
}

export interface CacheEntry {
  etag: string
  body: Uint8Array
}

export interface DeliverOptions {
  /** Полный URL фрагмента без учёта кэша. */
  urlFor: (segment: PlannedSegment) => string
  cache: Map<string, CacheEntry>
  /** Ключи тайлов текущего сегмента, которые пересекают проекцию якоря. */
  roiNowKeys: Set<string>
  fetchImpl?: typeof fetch
  now?: () => number
}

/**
 * Один канал: фрагменты запрашиваются строго в порядке очереди.
 * Повторный URL с тем же ETag получает 304, тело в трафик не входит.
 */
export async function deliverInOrder(
  queue: PlannedSegment[],
  options: DeliverOptions,
): Promise<DeliveryReport> {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? (() => performance.now())
  const t0 = now()
  const samples: DeliverySample[] = []
  let networkBytes = 0
  let cacheHits = 0
  let roiReadyMs: number | null = null
  let firstRoiTransferMs: number | null = null
  let roiPending = 0
  for (const segment of queue) {
    if (options.roiNowKeys.has(segmentKey(segment.timeIndex, segment.col, segment.row))) {
      roiPending += 1
    }
  }

  for (const segment of queue) {
    const key = segmentKey(segment.timeIndex, segment.col, segment.row)
    const url = options.urlFor(segment)
    const cached = options.cache.get(url)
    const headers = new Headers()
    if (cached) headers.set('If-None-Match', cached.etag)

    const requestStart = now()
    const response = await fetchImpl(url, { headers, cache: 'no-store' })
    if (response.status !== 200 && response.status !== 304) {
      throw new Error(`Фрагмент ${url} ответил ${response.status}`)
    }

    let bytes = 0
    let cacheHit = false
    if (response.status === 304) {
      cacheHit = true
      cacheHits += 1
      await response.arrayBuffer()
    } else {
      const etag = response.headers.get('etag')
      if (!etag) throw new Error(`Фрагмент ${url} без ETag`)
      const body = new Uint8Array(await response.arrayBuffer())
      bytes = body.byteLength
      networkBytes += bytes
      options.cache.set(url, { etag, body })
    }

    const finished = now()
    const sample: DeliverySample = {
      key,
      timeIndex: segment.timeIndex,
      col: segment.col,
      row: segment.row,
      rep: segment.rep,
      role: segment.role,
      bytes,
      cacheHit,
      queueWaitMs: requestStart - t0,
      transferMs: finished - requestStart,
      finishedAtMs: finished - t0,
    }
    samples.push(sample)

    if (options.roiNowKeys.has(key)) {
      if (firstRoiTransferMs === null) firstRoiTransferMs = sample.transferMs
      roiPending -= 1
      if (roiPending === 0) roiReadyMs = sample.finishedAtMs
    }
  }

  const last = samples[samples.length - 1]
  return {
    networkBytes,
    requestCount: samples.length,
    cacheHits,
    allReadyMs: last ? last.finishedAtMs : 0,
    roiReadyMs,
    firstRoiTransferMs,
    samples,
  }
}
