import { RecordingPresets, requestRecordingPermissionsAsync, useAudioRecorder, useAudioRecorderState } from 'expo-audio';
import { Directory, File, Paths } from 'expo-file-system';
import { useEffect } from 'react';

/**
 * Unlinks everything in expo-audio's recording directory. An open file stays
 * writable after this and its space is freed when the recorder releases it,
 * so no recording outlives its session however the app ends.
 */
function deleteRecordings(): void {
  try {
    const directory = new Directory(Paths.cache, 'Audio');
    if (!directory.exists) return;
    for (const entry of directory.list()) {
      if (entry instanceof File) entry.delete();
    }
  } catch (error) {
    // Losing the meter, and with it the noise gate, would be worse than the file.
    console.warn('Could not delete metering recordings', error);
  }
}

/**
 * useMicLevel taps the mic purely for its level (dBFS), independent of the
 * WebRTC audio track `MonitorSession` sends. Two separate capture paths
 * exist because `react-native-webrtc`'s `getUserMedia` track has no metering
 * API of its own — `expo-audio`'s recorder does — so the monitor screen
 * runs both: this one only ever drives the local `NoiseGate` and the level
 * meter UI, and is never transmitted. `expo-audio` only meters while
 * recording to a file, so that file is deleted as soon as the recorder has it
 * open (see `deleteRecordings`).
 *
 * expo-audio's recorder metering has known upstream flakiness on some
 * devices (a `metering` value that stays `undefined` despite
 * `isMeteringEnabled: true` — see expo/expo#37241); `levelDb` surfaces as
 * `null` in that case, and callers (the NoiseGate wiring) fall back to
 * treating the gate as permanently open rather than silently never gating.
 *
 * `isReady` (expo-audio's `canRecord`, which maps to the native recorder's
 * `isPrepared`) means "permission granted and the recorder object is set
 * up" — true before `record()` has actually been told to start, let alone
 * before the OS considers the app to be actively recording. Don't use it to
 * gate anything that needs *genuine* live-recording state (e.g. a
 * MICROPHONE-type foreground service, which Android 14+ checks against
 * AppOpsManager's real recording state, not just this) — use `isRecording`
 * for that instead. Caught by reading expo-audio's own native source
 * (`AudioRecorder.kt`: `canRecord` is literally `isPrepared`) while fixing
 * the Monitor screen's foreground-service crash — gating on `isReady` there
 * would have reproduced the same class of bug one level down.
 */
export function useMicLevel(): { levelDb: number | null; isReady: boolean; isRecording: boolean } {
  const recorder = useAudioRecorder({ ...RecordingPresets.LOW_QUALITY, isMeteringEnabled: true });
  const state = useAudioRecorderState(recorder, 200);

  useEffect(() => {
    let cancelled = false;
    requestRecordingPermissionsAsync().then(async (permission) => {
      if (cancelled || !permission.granted) return;
      // record() is a silent no-op unless the recorder was already prepared
      // (see AudioModule.kt: `Function("record") { ... if (recorder.isPrepared) ... }`)
      // — skipping this call meant canRecord/isRecording stayed false and
      // levelDb stayed null forever, a real bug confirmed live: the meter/
      // gate section never left "Requesting microphone…" despite audio
      // genuinely flowing over the separate WebRTC capture path, and the
      // NoiseGate silently never engaged since its driving effect never ran.
      await recorder.prepareToRecordAsync();
      if (!cancelled) recorder.record();
      deleteRecordings();
    });
    // No explicit recorder.stop() here: useAudioRecorder's own unmount effect
    // (registered before this one, since the hook call precedes this effect)
    // already releases the underlying native MediaRecorder via SharedObject's
    // release lifecycle, which runs first. Calling recorder.stop() afterwards
    // throws "Cannot use shared object that was already released".
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { levelDb: state.metering ?? null, isReady: state.canRecord, isRecording: state.isRecording };
}
