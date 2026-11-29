/** Нормализованный прямоугольник на кадре: 0 — левый/верхний край, 1 — правый/нижний. */
export interface NormRect {
  u0: number
  v0: number
  u1: number
  v1: number
}

export type Representation = 'high' | 'low'

/** Роль фрагмента в очереди одного решения планировщика. */
export type SegmentRole = 'roi-now' | 'roi-preload' | 'context-now' | 'context-later'

export interface PlannedSegment {
  timeIndex: number
  col: number
  row: number
  rep: Representation
  /** Меньше — раньше в очереди. */
  priority: number
  role: SegmentRole
}

export interface PlanGrid {
  cols: number
  rows: number
  segmentCount: number
  /** Индекс сегмента, который нужен к показу сейчас. */
  nowIndex: number
  /** Проекция якоря на кадр. */
  roi: NormRect
}

export function segmentKey(timeIndex: number, col: number, row: number): string {
  return `${timeIndex}:${col}:${row}`
}

export function tileRect(col: number, row: number, cols: number, rows: number): NormRect {
  return {
    u0: col / cols,
    v0: row / rows,
    u1: (col + 1) / cols,
    v1: (row + 1) / rows,
  }
}

/** Пересечение по площади. Общая только граница не считается. */
export function rectsIntersect(a: NormRect, b: NormRect): boolean {
  return a.u0 < b.u1 && a.u1 > b.u0 && a.v0 < b.v1 && a.v1 > b.v0
}

export function tileIntersectsRoi(
  col: number,
  row: number,
  cols: number,
  rows: number,
  roi: NormRect,
): boolean {
  return rectsIntersect(tileRect(col, row, cols, rows), roi)
}

function byQueueOrder(a: PlannedSegment, b: PlannedSegment): number {
  return (
    a.priority - b.priority ||
    a.timeIndex - b.timeIndex ||
    a.row - b.row ||
    a.col - b.col
  )
}

/**
 * Сплошная отдача: каждый тайл каждого сегмента в высоком качестве,
 * порядок — время, затем строки и столбцы. Приоритета якоря нет.
 */
export function buildBaselineQueue(grid: PlanGrid): PlannedSegment[] {
  const queue: PlannedSegment[] = []
  for (let timeIndex = 0; timeIndex < grid.segmentCount; timeIndex += 1) {
    for (let row = 0; row < grid.rows; row += 1) {
      for (let col = 0; col < grid.cols; col += 1) {
        const inRoi =
          timeIndex === grid.nowIndex &&
          tileIntersectsRoi(col, row, grid.cols, grid.rows, grid.roi)
        queue.push({
          timeIndex,
          col,
          row,
          rep: 'high',
          priority: timeIndex,
          role: inRoi ? 'roi-now' : 'context-now',
        })
      }
    }
  }
  return queue
}

export type DeviceClass = 'low' | 'mid'
export type StreamPolicy = 'baseline' | 'adaptive' | 'low-only'

/** Сплошной 4K из заявки, нижняя граница сравнения с аналогом. */
export const FULL_FRAME_4K_BITS = 25_000_000
/** Нижняя граница рабочего канала 8–12 Мбит/с. Ниже неё остаётся только 720p. */
export const PRODUCT_CHANNEL_MIN_BITS = 8_000_000

/**
 * Выбор лестницы по каналу и классу устройства.
 * Слабое устройство или канал ниже 8 Мбит/с — все тайлы 720p.
 * Канал от 8 Мбит/с и до сплошного 4K — 4K в проекции якоря и 720p вне её.
 * Канал от 25 Мбит/с — весь кадр тайлами 4K.
 */
export function selectPolicy(channelBitsPerSecond: number, device: DeviceClass): StreamPolicy {
  if (device === 'low') return 'low-only'
  if (channelBitsPerSecond >= FULL_FRAME_4K_BITS) return 'baseline'
  if (channelBitsPerSecond >= PRODUCT_CHANNEL_MIN_BITS) return 'adaptive'
  return 'low-only'
}

/** Устройство не тянет тайлы 4K: весь кадр в представлении 720p, без приоритета якоря. */
export function buildLowOnlyQueue(grid: PlanGrid): PlannedSegment[] {
  return buildBaselineQueue(grid).map((segment) => ({ ...segment, rep: 'low' as const }))
}

/**
 * Адаптивная очередь.
 * Сейчас и в ближайшем сегменте тайл, пересекающий проекцию якоря, берётся в высоком качестве и ставится вперёд.
 * Остальной кадр берётся в низком качестве и идёт после зоны интереса.
 * Сегмент now+1 для якоря — предзагрузка.
 */
export function buildAdaptiveQueue(grid: PlanGrid): PlannedSegment[] {
  const queue: PlannedSegment[] = []
  for (let timeIndex = 0; timeIndex < grid.segmentCount; timeIndex += 1) {
    for (let row = 0; row < grid.rows; row += 1) {
      for (let col = 0; col < grid.cols; col += 1) {
        const inRoi = tileIntersectsRoi(col, row, grid.cols, grid.rows, grid.roi)
        const dt = timeIndex - grid.nowIndex
        let priority: number
        let rep: Representation
        let role: SegmentRole
        if (inRoi && dt === 0) {
          priority = 0
          rep = 'high'
          role = 'roi-now'
        } else if (inRoi && dt === 1) {
          priority = 1
          rep = 'high'
          role = 'roi-preload'
        } else if (inRoi) {
          priority = 2
          rep = 'high'
          role = 'roi-preload'
        } else if (dt === 0) {
          priority = 3
          rep = 'low'
          role = 'context-now'
        } else {
          priority = 4
          rep = 'low'
          role = 'context-later'
        }
        queue.push({ timeIndex, col, row, rep, priority, role })
      }
    }
  }
  queue.sort(byQueueOrder)
  return queue
}
