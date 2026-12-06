import type { FluxUserSettingsProfile } from "../../types/settings";

export type LiveSettingsSnapshotGetter = () => Partial<FluxUserSettingsProfile>;

let liveSnapshotGetter: LiveSettingsSnapshotGetter | null = null;

/**
 * Allows the root React application to register a live state reader so
 * `exportCurrentSettingsProfile()` always captures the latest in-memory hook state
 * alongside persisted `localStorage` entries.
 */
export function registerLiveSettingsSnapshotGetter(
  getter: LiveSettingsSnapshotGetter | null
): () => void {
  liveSnapshotGetter = getter;
  return () => {
    if (liveSnapshotGetter === getter) {
      liveSnapshotGetter = null;
    }
  };
}

export function getLiveSettingsSnapshot(): Partial<FluxUserSettingsProfile> {
  return liveSnapshotGetter ? liveSnapshotGetter() : {};
}
