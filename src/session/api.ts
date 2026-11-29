import { getApiUrl } from '@/api/utils/baseUrl'

export interface SessionPose {
  x: number
  y: number
  z: number
  yaw: number
}

export interface SessionParticipant {
  id: string
  role: string
}

export interface SceneObjectState {
  objectId: string
  markerId: string | null
  pose: SessionPose
  mediaUrl: string | null
}

export interface SessionSnapshot {
  sessionId: string
  hostId: string
  version: number
  participants: SessionParticipant[]
  objects: SceneObjectState[]
}

export interface SessionJoin {
  sessionId: string
  participantId: string
  role: string
  version: number
  snapshot: SessionSnapshot
}

export interface SessionOperation {
  version: number
  participantId: string
  role: string
  type: string
  objectId: string
  markerId: string | null
  pose: SessionPose | null
  mediaUrl: string | null
  atUnixMs: number
}

export interface SessionEvents {
  version: number
  operations: SessionOperation[]
}

export interface SessionOpResult {
  accepted: boolean
  version: number
  reason: string
  operation: SessionOperation | null
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const text = await response.text()
    throw new Error(text || `Сессия ответила ${response.status}`)
  }
  return (await response.json()) as T
}

export async function createSession(): Promise<SessionJoin> {
  const response = await fetch(getApiUrl('sessions'), { method: 'POST' })
  return readJson<SessionJoin>(response)
}

export async function joinSession(sessionId: string): Promise<SessionJoin> {
  const response = await fetch(getApiUrl(`sessions/${encodeURIComponent(sessionId)}/join`), {
    method: 'POST',
  })
  return readJson<SessionJoin>(response)
}

export async function fetchSnapshot(sessionId: string): Promise<SessionSnapshot> {
  const response = await fetch(getApiUrl(`sessions/${encodeURIComponent(sessionId)}`), {
    cache: 'no-store',
  })
  return readJson<SessionSnapshot>(response)
}

export async function pullEvents(sessionId: string, after: number): Promise<SessionEvents> {
  const response = await fetch(
    getApiUrl(`sessions/${encodeURIComponent(sessionId)}/events?after=${after}`),
    { cache: 'no-store' },
  )
  return readJson<SessionEvents>(response)
}

export async function pushOperation(
  sessionId: string,
  body: {
    participantId: string
    baseVersion: number
    type: string
    objectId: string
    pose?: SessionPose
    markerId?: string
    mediaUrl?: string
  },
): Promise<SessionOpResult> {
  const response = await fetch(getApiUrl(`sessions/${encodeURIComponent(sessionId)}/ops`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      participantId: body.participantId,
      baseVersion: body.baseVersion,
      type: body.type,
      objectId: body.objectId,
      markerId: body.markerId ?? null,
      pose: body.pose ?? null,
      mediaUrl: body.mediaUrl ?? null,
    }),
  })
  if (response.status === 409) {
    return (await response.json()) as SessionOpResult
  }
  return readJson<SessionOpResult>(response)
}

export async function leaveSession(sessionId: string, participantId: string): Promise<void> {
  await fetch(getApiUrl(`sessions/${encodeURIComponent(sessionId)}/leave`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ participantId }),
  })
}
