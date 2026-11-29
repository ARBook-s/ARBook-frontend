import { onBeforeUnmount, ref } from 'vue'
import {
  createSession,
  fetchSnapshot,
  joinSession,
  leaveSession,
  pushOperation,
  type SessionJoin,
} from '@/session/api'

export interface CollabBridge {
  getMarkerCount: () => number
  getYaw: (index: number) => number
  setYaw: (index: number, yaw: number) => void
}

/**
 * Комната сцены. Раз в 400 мс клиент отдаёт изменившийся поворот и забирает снимок.
 * Гость записывает операцию только на текущую версию. Ведущий перекрывает устаревшую.
 */
export function useCollabSession(bridge: CollabBridge) {
  const sessionId = ref('')
  const role = ref('')
  const version = ref(0)
  const participantCount = ref(0)
  const error = ref('')
  const joined = ref(false)

  let timer = 0
  let participantId = ''
  let busy = false
  const sentYaw = new Map<number, number>()

  function stop() {
    if (timer) window.clearInterval(timer)
    timer = 0
  }

  function markerIndex(id: string): number | null {
    const match = /^marker-(\d+)$/.exec(id)
    return match ? Number(match[1]) : null
  }

  async function pushLocal() {
    const count = bridge.getMarkerCount()
    for (let index = 0; index < count; index += 1) {
      const yaw = bridge.getYaw(index)
      const prev = sentYaw.get(index)
      if (prev !== undefined && Math.abs(prev - yaw) < 0.01) continue
      const result = await pushOperation(sessionId.value, {
        participantId,
        baseVersion: version.value,
        type: 'anchor.transform',
        objectId: `marker-${index}`,
        pose: { x: 0, y: 0, z: 0, yaw },
      })
      version.value = result.version
      if (result.accepted) sentYaw.set(index, yaw)
    }
  }

  async function pullRemote() {
    const snapshot = await fetchSnapshot(sessionId.value)
    version.value = snapshot.version
    participantCount.value = snapshot.participants.length
    const count = bridge.getMarkerCount()
    for (const object of snapshot.objects) {
      const index = markerIndex(object.objectId)
      if (index === null || index >= count) continue
      const local = bridge.getYaw(index)
      const pending = sentYaw.get(index)
      if (pending === undefined || Math.abs(pending - local) < 0.01) {
        if (Math.abs(local - object.pose.yaw) >= 0.01) {
          bridge.setYaw(index, object.pose.yaw)
        }
        sentYaw.set(index, object.pose.yaw)
      }
    }
  }

  async function tick() {
    if (!joined.value || busy) return
    busy = true
    try {
      await pushLocal()
      await pullRemote()
      error.value = ''
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      busy = false
    }
  }

  function adopt(join: SessionJoin) {
    sessionId.value = join.sessionId
    participantId = join.participantId
    role.value = join.role
    version.value = join.version
    participantCount.value = join.snapshot.participants.length
    joined.value = true
    error.value = ''
    sentYaw.clear()
    const count = bridge.getMarkerCount()
    for (const object of join.snapshot.objects) {
      const index = markerIndex(object.objectId)
      if (index === null) continue
      sentYaw.set(index, object.pose.yaw)
      if (index < count) bridge.setYaw(index, object.pose.yaw)
    }
    stop()
    timer = window.setInterval(() => {
      void tick()
    }, 400)
  }

  async function create() {
    adopt(await createSession())
  }

  async function join(code: string) {
    adopt(await joinSession(code.trim()))
  }

  async function leave() {
    const id = sessionId.value
    const self = participantId
    stop()
    joined.value = false
    sessionId.value = ''
    participantId = ''
    role.value = ''
    version.value = 0
    participantCount.value = 0
    sentYaw.clear()
    if (id && self) {
      try {
        await leaveSession(id, self)
      } catch {
        /* комната сброшена на экране */
      }
    }
  }

  onBeforeUnmount(() => {
    void leave()
  })

  return { sessionId, role, version, participantCount, error, joined, create, join, leave }
}
