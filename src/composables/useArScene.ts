import { ref, onBeforeUnmount } from 'vue'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import 'mind-ar-ts/src/image-target/index'
import MindARThree from 'mind-ar-ts/src/image-target/three'
import { getMarkers, getAssetUrl } from '@/api/markers'
import { getApiUrl } from '@/api/utils/baseUrl'
import type { Marker } from '@/api/types'
import {
  BASE_SCALE,
  DEFAULT_VOLUME,
  FILTER_MIN_CF,
  FILTER_BETA,
  MAX_PIXEL_RATIO,
  MAX_PIXEL_RATIO_MOBILE,
  IDLE_FRAME_SKIP,
  TARGET_FPS,
  CAMERA_WIDTH,
  CAMERA_HEIGHT,
  WARMUP_TOLERANCE,
  MISS_TOLERANCE,
} from '@/constants/ar'
import { logger } from '@/utils/logger'
import { heldQuaternion, HOLD_MS, projectRoi, quaternionFromDevice } from '@/session/pose'
import {
  fetchAnchorSegment,
  policyLabel,
  segmentIndex,
  paintTileGrid,
} from '@/session/anchorStream'

export interface SessionTrace {
  pose: string
  stream: string
}

interface ArSceneContext {
  /** Массив для ручного вращения (заполняется useModelRotation) */
  manualRotationY: number[]
  /** Видимые маркеры (для useModelRotation) */
  visibleTargets: Set<number>
  /** Аудиоэлементы (для useAudioUnlock) */
  audioElements: HTMLAudioElement[]
  /** Рендерер Three.js (для статистики) */
  renderer: THREE.WebGLRenderer
}

function cacheBust(url: string): string {
  return url + (url.includes('?') ? '&' : '?') + `t=${Date.now()}`
}

function cleanupThreeScene(scene?: THREE.Scene) {
  scene?.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry?.dispose()
      const materials = Array.isArray(obj.material) ? obj.material : [obj.material]
      for (const mat of materials) {
        if (mat && typeof mat.dispose === 'function') mat.dispose()
      }
    }
  })
}

/**
 * Инициализация и управление AR-сценой: MindAR + Three.js.
 * Загружает маркеры, модели, аудио, запускает анимацию.
 */
export function useArScene() {
  const loading = ref(false)
  const sessionTrace = ref<SessionTrace>({
    pose: 'ожидание маркера',
    stream: 'поток не запрошен',
  })

  let mindar: MindARThree | undefined
  let stopSensors: (() => void) | undefined
  let renderer: THREE.WebGLRenderer | undefined
  let mixers: THREE.AnimationMixer[] = []
  let audioElements: HTMLAudioElement[] = []
  let activeDracoLoader: DRACOLoader | undefined
  const visibleTargets = new Set<number>()

  /**
   * Загружает маркеры с API и запускает AR-сцену.
   * @returns context для подключения composables (rotation, audio) или null если нет маркеров
   */
  async function startArScene(containerEl: HTMLDivElement): Promise<ArSceneContext | null> {
    loading.value = true

    const markers = await getMarkers()
    if (!markers.length) {
      loading.value = false
      return null
    }

    const combinedMindUrl = cacheBust(getApiUrl('markers/combined-mind'))

    mindar = new MindARThree({
      container: containerEl,
      imageTargetSrc: combinedMindUrl,
      maxTrack: markers.length,
      warmupTolerance: WARMUP_TOLERANCE,
      missTolerance: MISS_TOLERANCE,
      uiLoading: 'no',
      uiScanning: 'no',
      uiError: 'no',
      filterMinCF: FILTER_MIN_CF,
      filterBeta: FILTER_BETA,
    } as ConstructorParameters<typeof MindARThree>[0])

    // Патчим _startVideo для ограничения разрешения камеры (640x480)
    const mindarAny = mindar as unknown as Record<string, unknown>
    mindarAny._startVideo = function () {
      return new Promise<void>((resolve, reject) => {
        const video = document.createElement('video')
        video.setAttribute('autoplay', '')
        video.setAttribute('muted', '')
        video.setAttribute('playsinline', '')
        video.style.position = 'absolute'
        video.style.top = '0px'
        video.style.left = '0px'
        video.style.zIndex = '-2'
        ;(mindarAny.container as HTMLDivElement).appendChild(video)

        if (!navigator.mediaDevices?.getUserMedia) {
          reject(new Error('getUserMedia не поддерживается'))
          return
        }

        navigator.mediaDevices
          .getUserMedia({
            audio: false,
            video: {
              facingMode: 'environment',
              width: { ideal: CAMERA_WIDTH },
              height: { ideal: CAMERA_HEIGHT },
            },
          })
          .then((stream) => {
            video.addEventListener('loadedmetadata', () => {
              video.setAttribute('width', video.videoWidth.toString())
              video.setAttribute('height', video.videoHeight.toString())
              resolve()
            })
            video.srcObject = stream
            mindarAny.video = video
          })
          .catch((err) => {
            logger.error('[useArScene] getUserMedia error', err)
            reject(err)
          })
      })
    }

    const scene = (mindar as unknown as { scene: THREE.Scene }).scene
    const camera = (mindar as unknown as { camera: THREE.PerspectiveCamera }).camera
    renderer = (mindar as unknown as { renderer: THREE.WebGLRenderer }).renderer

    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    const maxRatio = isMobile ? MAX_PIXEL_RATIO_MOBILE : MAX_PIXEL_RATIO
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, maxRatio))

    scene.add(new THREE.HemisphereLight(0xffffff, 0xbbbbff, 1))

    const holdGroup = new THREE.Group()
    holdGroup.visible = false
    scene.add(holdGroup)

    const tileCanvas = document.createElement('canvas')
    tileCanvas.width = 256
    tileCanvas.height = 144
    const tileTexture = new THREE.CanvasTexture(tileCanvas)
    const tilePlane = new THREE.Mesh(
      new THREE.PlaneGeometry(1.1, 0.62),
      new THREE.MeshBasicMaterial({ map: tileTexture, side: THREE.DoubleSide }),
    )
    tilePlane.position.set(0, 0.9, 0)
    tilePlane.visible = false

    let orientation = { alpha: 0, beta: 0, gamma: null as number | null }
    const onOrientation = (event: DeviceOrientationEvent) => {
      if (event.alpha == null || event.beta == null || event.gamma == null) return
      orientation = { alpha: event.alpha, beta: event.beta, gamma: event.gamma }
    }
    window.addEventListener('deviceorientation', onOrientation)
    const orientationWithPermission = DeviceOrientationEvent as unknown as {
      requestPermission?: () => Promise<string>
    }
    if (typeof orientationWithPermission.requestPermission === 'function') {
      void orientationWithPermission.requestPermission().catch(() => undefined)
    }

    const anchorGroups: THREE.Group[] = []
    let heldIndex: number | null = null
    let holdStarted = 0
    const qAnchorAtLoss = new THREE.Quaternion()
    const qDeviceAtLoss = new THREE.Quaternion()
    let cancelled = false
    stopSensors = () => {
      cancelled = true
      window.removeEventListener('deviceorientation', onOrientation)
      tileTexture.dispose()
      tilePlane.geometry.dispose()
      const material = tilePlane.material
      if (material instanceof THREE.Material) material.dispose()
    }
    let streamBusy = false
    const streamStartedAt = performance.now()

    function setPose(pose: string) {
      if (sessionTrace.value.pose === pose) return
      sessionTrace.value = { pose, stream: sessionTrace.value.stream }
    }

    function deviceQuaternionNow(): THREE.Quaternion | null {
      if (orientation.gamma == null) return null
      return quaternionFromDevice(orientation.alpha, orientation.beta, orientation.gamma)
    }

    function beginHold(index: number) {
      const wrapper = modelWrappers[index]
      const anchorGroup = anchorGroups[index]
      if (!wrapper || !anchorGroup || wrapper.parent !== anchorGroup) return
      anchorGroup.updateWorldMatrix(true, false)
      holdGroup.matrix.copy(anchorGroup.matrixWorld)
      holdGroup.matrix.decompose(holdGroup.position, holdGroup.quaternion, holdGroup.scale)
      qAnchorAtLoss.copy(holdGroup.quaternion)
      const deviceNow = deviceQuaternionNow()
      if (deviceNow) qDeviceAtLoss.copy(deviceNow)
      else qDeviceAtLoss.identity()
      holdGroup.visible = true
      anchorGroup.remove(wrapper)
      holdGroup.add(wrapper)
      heldIndex = index
      holdStarted = performance.now()
      setPose('инерциальное удержание')
    }

    function endHold() {
      if (heldIndex === null) return
      const wrapper = modelWrappers[heldIndex]
      const anchorGroup = anchorGroups[heldIndex]
      if (wrapper && anchorGroup) {
        holdGroup.remove(wrapper)
        anchorGroup.add(wrapper)
      }
      heldIndex = null
      holdGroup.visible = false
    }

    function streamAnchor(): THREE.Object3D | null {
      if (heldIndex !== null) return holdGroup
      const first = visibleTargets.values().next().value as number | undefined
      if (first === undefined) return null
      return anchorGroups[first] ?? null
    }

    function kickStream() {
      const anchorObject = streamAnchor()
      if (!anchorObject || streamBusy || cancelled) return
      streamBusy = true
      const roi = projectRoi(anchorObject, camera)
      void fetchAnchorSegment(roi, segmentIndex(streamStartedAt))
        .then((pass) => {
          if (cancelled) return
          paintTileGrid(tileCanvas, pass.cols, pass.rows, pass.tiles)
          tileTexture.needsUpdate = true
          tilePlane.visible = true
          const ready = pass.roiReadyMs == null ? '—' : `${Math.round(pass.roiReadyMs)} мс`
          sessionTrace.value = {
            pose: sessionTrace.value.pose,
            stream: `${policyLabel(pass.policy)} · сегмент ${pass.segment} · ${pass.high}×4K ${pass.low}×720 · ${pass.bytes} байт · готовность зоны ${ready}`,
          }
        })
        .catch((err: unknown) => {
          if (cancelled) return
          sessionTrace.value = {
            pose: sessionTrace.value.pose,
            stream: err instanceof Error ? err.message : 'поток недоступен',
          }
        })
        .finally(() => {
          streamBusy = false
        })
    }

    activeDracoLoader = new DRACOLoader()
    activeDracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/')

    const gltfLoader = new GLTFLoader()
    gltfLoader.setDRACOLoader(activeDracoLoader)

    const modelWrappers: THREE.Group[] = []
    const manualRotationY = markers.map(() => 0)

    // Состояние ленивой загрузки моделей
    const modelLoaded: boolean[] = markers.map(() => false)
    const modelLoading: boolean[] = markers.map(() => false)

    for (let i = 0; i < markers.length; i++) {
      const marker = markers[i] as Marker

      const modelWrapper = new THREE.Group()
      modelWrappers.push(modelWrapper)

      const anchor = mindar.addAnchor(i)
      anchor.group.add(modelWrapper)
      anchorGroups.push(anchor.group)

      // Аудио: preload metadata — полная загрузка только при обнаружении маркера
      const audioEl = new Audio()
      audioEl.src = cacheBust(getAssetUrl(marker.audioPath))
      audioEl.loop = true
      audioEl.volume = DEFAULT_VOLUME
      audioEl.preload = 'metadata'
      audioEl.setAttribute('playsinline', '')
      audioEl.setAttribute('webkit-playsinline', '')
      audioEl.style.display = 'none'
      document.body.appendChild(audioEl)
      audioElements.push(audioEl)

      const anchorObj = anchor as unknown as {
        onTargetFound: () => void
        onTargetLost: () => void
      }

      anchorObj.onTargetFound = () => {
        if (heldIndex === i || visibleTargets.size === 0) endHold()
        visibleTargets.add(i)
        modelWrapper.add(tilePlane)
        setPose('маркер')
        audioEl.currentTime = 0
        audioEl.play().catch(() => {
          /* Автовоспроизведение заблокировано — ожидаем жест */
        })

        // Ленивая загрузка модели при первом обнаружении маркера
        if (!modelLoaded[i] && !modelLoading[i]) {
          modelLoading[i] = true
          gltfLoader
            .loadAsync(cacheBust(getAssetUrl(marker.glbModelPath)))
            .then((gltf) => {
              const model = gltf.scene as THREE.Group
              model.scale.setScalar(BASE_SCALE * marker.scale)
              modelWrapper.add(model)

              const mixer = new THREE.AnimationMixer(model)
              mixers.push(mixer)
              for (const clip of gltf.animations) {
                mixer.clipAction(clip as THREE.AnimationClip).play()
              }

              modelLoaded[i] = true
              modelLoading[i] = false
              logger.info(`[useArScene] Модель #${i} загружена по требованию`)
            })
            .catch((err) => {
              modelLoading[i] = false
              logger.error(`[useArScene] Ошибка загрузки модели #${i}:`, err)
            })
        }
      }

      anchorObj.onTargetLost = () => {
        visibleTargets.delete(i)
        if (visibleTargets.size === 0) beginHold(i)
        else audioEl.pause()
      }
    }

    await mindar.start()

    let frameSkip = 0
    let lastTime = performance.now()
    let lastRenderTime = 0
    const frameInterval = 1000 / TARGET_FPS
    const localRenderer = renderer
    localRenderer.setAnimationLoop((time) => {
      const delta = (time - lastTime) / 1000
      lastTime = time

      const sinceLastRender = time - lastRenderTime
      if (sinceLastRender < frameInterval) return

      lastRenderTime = time - (sinceLastRender % frameInterval)

      modelWrappers.forEach((mw, idx) => {
        mw.rotation.y = manualRotationY[idx] ?? 0
      })

      if (heldIndex !== null) {
        const age = time - holdStarted
        if (age > HOLD_MS) {
          const lostAudio = audioElements[heldIndex]
          endHold()
          lostAudio?.pause()
          setPose('маркер потерян')
        } else {
          const deviceNow = deviceQuaternionNow()
          if (deviceNow) {
            holdGroup.quaternion.copy(heldQuaternion(qAnchorAtLoss, qDeviceAtLoss, deviceNow))
          }
          setPose(deviceNow ? 'инерциальное удержание' : 'удержание последней позы')
        }
      }

      if (streamAnchor()) kickStream()

      if (visibleTargets.size > 0 || heldIndex !== null) {
        mixers.forEach((m) => m.update(delta))
        localRenderer.render(scene, camera)
      } else {
        frameSkip++
        if (frameSkip % IDLE_FRAME_SKIP === 0) {
          localRenderer.render(scene, camera)
        }
      }
    })

    loading.value = false

    return { manualRotationY, visibleTargets, audioElements, renderer: localRenderer }
  }

  function dispose() {
    stopSensors?.()
    stopSensors = undefined
    renderer?.setAnimationLoop(null)

    if (mindar) {
      const scene = (mindar as unknown as { scene?: THREE.Scene }).scene
      mindar.stop()
      cleanupThreeScene(scene)
    }

    renderer?.dispose()
    renderer = undefined

    audioElements.forEach((el) => {
      el.pause()
      el.remove()
    })
    audioElements = []
    mixers.forEach((m) => m.stopAllAction())
    mixers = []
    visibleTargets.clear()

    if (activeDracoLoader) {
      activeDracoLoader.dispose()
      activeDracoLoader = undefined
    }
  }

  /** Принудительно обновить размеры рендерера и камеры (при смене ориентации) */
  function resize() {
    if (!mindar) return
    const mindarResize = (mindar as unknown as { resize: () => void }).resize
    if (typeof mindarResize === 'function') {
      mindarResize.call(mindar)
    }
  }

  onBeforeUnmount(dispose)

  return { loading, sessionTrace, startArScene, dispose, resize }
}
