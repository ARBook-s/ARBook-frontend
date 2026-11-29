import * as THREE from 'three'
import type { NormRect } from '@/streaming/plan'

/** Сколько держать позу по датчикам после потери маркера. */
export const HOLD_MS = 5000

const DEG = Math.PI / 180

/** Ориентация устройства в той же сборке, что у DeviceOrientationControls. */
export function quaternionFromDevice(alphaDeg: number, betaDeg: number, gammaDeg: number): THREE.Quaternion {
  const euler = new THREE.Euler(betaDeg * DEG, alphaDeg * DEG, -gammaDeg * DEG, 'YXZ')
  const q = new THREE.Quaternion().setFromEuler(euler)
  q.multiply(new THREE.Quaternion(-Math.SQRT1_2, 0, 0, Math.SQRT1_2))
  return q
}

/** Поза якоря на момент потери, повёрнутая на изменение ориентации устройства. */
export function heldQuaternion(
  anchorAtLoss: THREE.Quaternion,
  deviceAtLoss: THREE.Quaternion,
  deviceNow: THREE.Quaternion,
): THREE.Quaternion {
  const delta = deviceAtLoss.clone().invert().multiply(deviceNow)
  return anchorAtLoss.clone().multiply(delta)
}

/**
 * Проекция точки объекта на кадр. Прямоугольник со стороной 2×half вокруг проекции.
 * Объект за камерой даёт центральную зону стенда.
 */
export function projectRoi(object: THREE.Object3D, camera: THREE.Camera, half = 0.25): NormRect {
  const ndc = new THREE.Vector3()
  object.getWorldPosition(ndc)
  ndc.project(camera)
  if (ndc.z < -1 || ndc.z > 1) {
    return { u0: 0.25, v0: 0.25, u1: 0.75, v1: 0.75 }
  }
  const u = THREE.MathUtils.clamp((ndc.x + 1) / 2, 0, 1)
  const v = THREE.MathUtils.clamp((1 - ndc.y) / 2, 0, 1)
  const rect = {
    u0: THREE.MathUtils.clamp(u - half, 0, 1),
    v0: THREE.MathUtils.clamp(v - half, 0, 1),
    u1: THREE.MathUtils.clamp(u + half, 0, 1),
    v1: THREE.MathUtils.clamp(v + half, 0, 1),
  }
  if (rect.u1 - rect.u0 < 0.05 || rect.v1 - rect.v0 < 0.05) {
    return { u0: 0.25, v0: 0.25, u1: 0.75, v1: 0.75 }
  }
  return rect
}
