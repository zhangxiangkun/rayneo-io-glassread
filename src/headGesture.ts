export type HeadGestureKind = 'nod' | 'shake'
export type HeadSensitivity = 'gentle' | 'normal' | 'firm'
export type HeadAxisProfile = 'xy' | 'xz' | 'yx' | 'yz' | 'zx' | 'zy'

export interface HeadSensitivityConfig {
  readonly id: HeadSensitivity
  readonly label: string
  readonly gyroImpulseRad: number
  readonly gyroReturnRad: number
  readonly accelImpulseMs2: number
  readonly cooldownMs: number
}

export const HEAD_SENSITIVITIES: Record<HeadSensitivity, HeadSensitivityConfig> = {
  gentle: {
    id: 'gentle',
    label: '轻柔',
    gyroImpulseRad: 0.65,
    gyroReturnRad: 0.35,
    accelImpulseMs2: 1.1,
    cooldownMs: 650,
  },
  normal: {
    id: 'normal',
    label: '标准',
    gyroImpulseRad: 0.9,
    gyroReturnRad: 0.45,
    accelImpulseMs2: 1.5,
    cooldownMs: 750,
  },
  firm: {
    id: 'firm',
    label: '干脆',
    gyroImpulseRad: 1.3,
    gyroReturnRad: 0.65,
    accelImpulseMs2: 2.2,
    cooldownMs: 850,
  },
}

export const HEAD_AXIS_LABELS: Record<HeadAxisProfile, string> = {
  xy: '标准轴 (X点头 / Y摇头)',
  xz: '轴向2 (X点头 / Z摇头)',
  yx: '轴向3 (Y点头 / X摇头)',
  yz: '轴向4 (Y点头 / Z摇头)',
  zx: '轴向5 (Z点头 / X摇头)',
  zy: '轴向6 (Z点头 / Y摇头)',
}

export const HEAD_AXIS_ORDER: readonly HeadAxisProfile[] = ['xy', 'xz', 'yx', 'yz', 'zx', 'zy']
export const HEAD_SENSITIVITY_ORDER: readonly HeadSensitivity[] = ['gentle', 'normal', 'firm']

export interface ImuSample {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly timeMs: number
}

interface PendingImpulse {
  readonly kind: HeadGestureKind
  readonly sign: 1 | -1
  readonly startMs: number
}

const MIN_RETURN_MS = 70
const MAX_RETURN_MS = 1000
const DOMINANCE_RATIO = 1.25

/**
 * Two-phase (impulse + return) head gesture detector for smart glasses.
 * Requires the wearer to return their head to reading posture within 70–1000 ms,
 * preventing accidental page turns when looking down or glancing around.
 */
export class HeadGestureDetector {
  private sensitivity: HeadSensitivity = 'normal'
  private axisProfile: HeadAxisProfile = 'xy'
  private pendingGyro: PendingImpulse | null = null
  private pendingAccel: PendingImpulse | null = null
  private cooldownUntilMs = 0

  // EMA gravity baseline for accelerometer fallback
  private hasBaseline = false
  private baseX = 0
  private baseY = 0
  private baseZ = 0

  setSensitivity(level: HeadSensitivity): void {
    this.sensitivity = level
    this.reset()
  }

  setAxisProfile(profile: HeadAxisProfile): void {
    this.axisProfile = profile
    this.reset()
  }

  reset(): void {
    this.pendingGyro = null
    this.pendingAccel = null
    this.cooldownUntilMs = 0
    this.hasBaseline = false
  }

  private pickAxes(x: number, y: number, z: number): { nod: number; shake: number } {
    switch (this.axisProfile) {
      case 'xz':
        return { nod: x, shake: z }
      case 'yx':
        return { nod: y, shake: x }
      case 'yz':
        return { nod: y, shake: z }
      case 'zx':
        return { nod: z, shake: x }
      case 'zy':
        return { nod: z, shake: y }
      case 'xy':
      default:
        return { nod: x, shake: y }
    }
  }

  /**
   * Process a gyroscope angular velocity sample (rad/s).
   * Returns 'nod', 'shake', or null.
   */
  feedGyroscope(sample: ImuSample): HeadGestureKind | null {
    const cfg = HEAD_SENSITIVITIES[this.sensitivity]
    const now = sample.timeMs

    if (now < this.cooldownUntilMs) {
      this.pendingGyro = null
      return null
    }

    const { nod, shake } = this.pickAxes(sample.x, sample.y, sample.z)
    const absNod = Math.abs(nod)
    const absShake = Math.abs(shake)

    if (this.pendingGyro) {
      const elapsed = now - this.pendingGyro.startMs
      if (elapsed < 0 || elapsed > MAX_RETURN_MS) {
        this.pendingGyro = null
      } else if (elapsed >= MIN_RETURN_MS) {
        const val = this.pendingGyro.kind === 'nod' ? nod : shake
        // Opposite-direction return pulse completes the gesture
        if (val * this.pendingGyro.sign <= -cfg.gyroReturnRad) {
          const detected = this.pendingGyro.kind
          this.pendingGyro = null
          this.cooldownUntilMs = now + cfg.cooldownMs
          return detected
        }
      }
      return null
    }

    // Phase 1: wait for a clean, single-axis dominant impulse
    if (absNod >= cfg.gyroImpulseRad && absNod >= absShake * DOMINANCE_RATIO) {
      this.pendingGyro = {
        kind: 'nod',
        sign: nod >= 0 ? 1 : -1,
        startMs: now,
      }
    } else if (absShake >= cfg.gyroImpulseRad && absShake >= absNod * DOMINANCE_RATIO) {
      this.pendingGyro = {
        kind: 'shake',
        sign: shake >= 0 ? 1 : -1,
        startMs: now,
      }
    }

    return null
  }

  /**
   * Fallback accelerometer detector (m/s²) when a device firmware does not expose gyroscope.
   * Uses high-pass deviation from smoothed gravity baseline with impulse + return check.
   */
  feedAccelerometer(sample: ImuSample): HeadGestureKind | null {
    const cfg = HEAD_SENSITIVITIES[this.sensitivity]
    const now = sample.timeMs

    if (!this.hasBaseline) {
      this.baseX = sample.x
      this.baseY = sample.y
      this.baseZ = sample.z
      this.hasBaseline = true
      return null
    }

    const dx = sample.x - this.baseX
    const dy = sample.y - this.baseY
    const dz = sample.z - this.baseZ

    // Slow EMA tracks natural head posture without absorbing quick nods
    const alpha = 0.08
    this.baseX += alpha * dx
    this.baseY += alpha * dy
    this.baseZ += alpha * dz

    if (now < this.cooldownUntilMs) {
      this.pendingAccel = null
      return null
    }

    const { nod: nodDelta, shake: shakeDelta } = this.pickAxes(dx, dy, dz)
    const absNod = Math.abs(nodDelta)
    const absShake = Math.abs(shakeDelta)

    if (this.pendingAccel) {
      const elapsed = now - this.pendingAccel.startMs
      if (elapsed < 0 || elapsed > MAX_RETURN_MS) {
        this.pendingAccel = null
      } else if (elapsed >= MIN_RETURN_MS) {
        const val = this.pendingAccel.kind === 'nod' ? nodDelta : shakeDelta
        if (val * this.pendingAccel.sign <= -cfg.accelImpulseMs2 * 0.5) {
          const detected = this.pendingAccel.kind
          this.pendingAccel = null
          this.cooldownUntilMs = now + cfg.cooldownMs
          return detected
        }
      }
      return null
    }

    if (absNod >= cfg.accelImpulseMs2 && absNod >= absShake * DOMINANCE_RATIO) {
      this.pendingAccel = {
        kind: 'nod',
        sign: nodDelta >= 0 ? 1 : -1,
        startMs: now,
      }
    } else if (absShake >= cfg.accelImpulseMs2 && absShake >= absNod * DOMINANCE_RATIO) {
      this.pendingAccel = {
        kind: 'shake',
        sign: shakeDelta >= 0 ? 1 : -1,
        startMs: now,
      }
    }

    return null
  }
}
