/**
 * CryAlertClassifier decides, on the Parent side and only while `NoiseGate`
 * has audio actually streaming, whether the current sound is worth
 * interrupting the parent for (vibration/notification/sound) versus just
 * appearing in the activity log. Deliberately kept separate from
 * `NoiseGate` and running on the Parent, not the monitor: alert sensitivity
 * is then a setting a parent can tune (or a future ML classifier can
 * replace) without re-flashing ESP32 firmware.
 *
 * The Parent cannot see the Monitor's gate, only what arrives: digital
 * silence (a disabled track, or no packets at all) is what a closed gate
 * looks like from here. `quietResetMs` of it ends the episode.
 *
 * Two independent triggers, either one fires the alert exactly once per
 * continuous "gate open" period:
 *  - `instantAlertDb`: a single sample this loud alerts immediately — a
 *    startle cry's onset is loud from the first instant.
 *  - `sustainedAlertMs`: audio that stays open this long without ever
 *    getting that loud still alerts — many cries build gradually, and most
 *    non-baby noises (a door, a passing car) are brief.
 */
export interface CryAlertOptions {
  sustainedAlertMs: number;
  instantAlertDb: number;
  /** A level at or below this is no sound at all, not a quiet one. */
  silenceDb: number;
  quietResetMs: number;
}

export const DEFAULT_CRY_ALERT_OPTIONS: CryAlertOptions = {
  sustainedAlertMs: 4000,
  instantAlertDb: -18,
  silenceDb: -80,
  quietResetMs: 2000,
};

export class CryAlertClassifier {
  private readonly options: CryAlertOptions;
  private openSinceMs: number | null = null;
  private quietSinceMs: number | null = null;
  private alerted = false;

  constructor(options: Partial<CryAlertOptions> = {}) {
    this.options = { ...DEFAULT_CRY_ALERT_OPTIONS, ...options };
  }

  /** Call once per level sample. Returns true the one time an open period should alert. */
  push(levelDb: number, timestampMs: number): boolean {
    if (levelDb <= this.options.silenceDb) {
      this.quietSinceMs ??= timestampMs;
      if (timestampMs - this.quietSinceMs >= this.options.quietResetMs) this.reset();
      return false;
    }
    this.quietSinceMs = null;
    if (this.openSinceMs == null) this.openSinceMs = timestampMs;
    if (this.alerted) return false;

    const sustained = timestampMs - this.openSinceMs >= this.options.sustainedAlertMs;
    const instant = levelDb >= this.options.instantAlertDb;
    if (sustained || instant) {
      this.alerted = true;
      return true;
    }
    return false;
  }

  /** Call when the noise gate closes, so the next open period is judged fresh. */
  reset(): void {
    this.openSinceMs = null;
    this.quietSinceMs = null;
    this.alerted = false;
  }
}
