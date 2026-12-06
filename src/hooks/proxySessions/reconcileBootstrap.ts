import type {
  FilterConditionRule,
  HostListBackendSyncConfig,
  NoiseThresholdsBackendSyncConfig,
  ProxyFilterBackendConfig,
  QuickFilterCategory,
  SessionSummary,
} from "../../types/proxy";

export type BootstrapSessionEvent =
  | { kind: "batch"; seq: number; items: SessionSummary[] }
  | { kind: "removed"; seq: number; ids: number[] };

function isInFlightSessionSummary(s: SessionSummary): boolean {
  return (
    s.status === 0 &&
    !s.error &&
    !s.breakpointPaused &&
    !s.tlsBypassed
  );
}

/**
 * Reconciles session batches and removals buffered during `bootstrap()` onto the
 * `getSessions()` snapshot, deduplicating by ID and rejecting stale in-flight
 * overwrites within the snapshot overlap window (`CONC-03`).
 */
export function reconcileBootstrapSessions(
  initialSessions: readonly SessionSummary[],
  bufferedOps: readonly BootstrapSessionEvent[],
  sessionsRequestSeq: number,
  sessionsResolvedSeq: number,
  retentionLimit: number | null
): SessionSummary[] {
  const result: SessionSummary[] = [];
  let indexById = new Map<number, number>();

  for (let i = 0; i < initialSessions.length; i += 1) {
    const item = initialSessions[i];
    const existingIdx = indexById.get(item.id);
    if (existingIdx !== undefined) {
      result[existingIdx] = item;
    } else {
      indexById.set(item.id, result.length);
      result.push(item);
    }
  }

  for (let i = 0; i < bufferedOps.length; i += 1) {
    const op = bufferedOps[i];
    if (op.seq <= sessionsRequestSeq) {
      continue;
    }
    if (op.kind === "batch") {
      const inOverlapWindow = op.seq <= sessionsResolvedSeq;
      for (let j = 0; j < op.items.length; j += 1) {
        const item = op.items[j];
        const existingIdx = indexById.get(item.id);
        if (existingIdx !== undefined) {
          const existing = result[existingIdx];
          if (
            inOverlapWindow &&
            (existing.status > 0 || Boolean(existing.error)) &&
            isInFlightSessionSummary(item)
          ) {
            continue;
          }
          result[existingIdx] = item;
        } else {
          indexById.set(item.id, result.length);
          result.push(item);
        }
      }
    } else if (op.ids.length > 0 && result.length > 0) {
      const removedSet = new Set(op.ids);
      let removedAny = false;
      for (let k = result.length - 1; k >= 0; k -= 1) {
        if (removedSet.has(result[k].id)) {
          removedAny = true;
          break;
        }
      }
      if (removedAny) {
        const filtered = result.filter((item) => !removedSet.has(item.id));
        result.length = 0;
        result.push(...filtered);
        indexById = new Map<number, number>();
        for (let k = 0; k < result.length; k += 1) {
          indexById.set(result[k].id, k);
        }
      }
    }
  }

  if (retentionLimit && result.length > retentionLimit) {
    result.splice(0, result.length - retentionLimit);
  }

  return result;
}

export interface DesiredBackendFilterSyncSlice {
  hostListSync: HostListBackendSyncConfig;
  captureHostList: HostListBackendSyncConfig;
  noiseThresholds: NoiseThresholdsBackendSyncConfig;
  captureMatrixEnabled: boolean;
  captureFilterRules: FilterConditionRule[];
  quickCategory: QuickFilterCategory;
  filterQuery: string;
  useRegexQuery: boolean;
  dropNonMatchingOnCapture: boolean;
}

function areNoiseThresholdsEqual(
  a: ProxyFilterBackendConfig["noiseThresholds"] | undefined,
  b: NoiseThresholdsBackendSyncConfig
): boolean {
  if (!a) return false;
  return (
    Boolean(a.hide304NotModified) === b.hide304NotModified &&
    Boolean(a.hideOptionsPreflight) === b.hideOptionsPreflight &&
    Boolean(a.hideConnectTunnels) === b.hideConnectTunnels &&
    Boolean(a.hideCss) === b.hideCss &&
    Boolean(a.hideImages) === b.hideImages &&
    Boolean(a.hideFonts) === b.hideFonts &&
    Boolean(a.hideJs) === b.hideJs &&
    (a.minBodySizeBytes ?? null) === (b.minBodySizeBytes ?? null) &&
    (a.maxBodySizeBytes ?? null) === (b.maxBodySizeBytes ?? null) &&
    (a.timeHeatWarningMs ?? null) === (b.timeHeatWarningMs ?? null) &&
    Boolean(a.onlySlowRequests) === b.onlySlowRequests
  );
}

function areFilterRulesEqual(
  a: readonly FilterConditionRule[],
  b: readonly FilterConditionRule[]
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i];
    const rb = b[i];
    if (
      ra.id !== rb.id ||
      ra.enabled !== rb.enabled ||
      ra.action !== rb.action ||
      ra.logicalOp !== rb.logicalOp ||
      ra.field !== rb.field ||
      ra.operator !== rb.operator ||
      ra.value !== rb.value
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Compares the active backend filter snapshot against the desired frontend filter slice
 * using field-level equality so key-order differences never trigger redundant IPC syncs.
 */
export function isBackendFilterSyncUpToDate(
  curr: ProxyFilterBackendConfig,
  desired: DesiredBackendFilterSyncSlice
): boolean {
  const sameHostListSync =
    (!desired.hostListSync.enabled && !curr.hostListSync?.enabled) ||
    Boolean(
      curr.hostListSync &&
        curr.hostListSync.enabled === desired.hostListSync.enabled &&
        curr.hostListSync.mode === desired.hostListSync.mode &&
        curr.hostListSync.rawText === desired.hostListSync.rawText
    );
  if (!sameHostListSync) return false;

  const sameCaptureHl =
    curr.captureHostList?.enabled === desired.captureHostList.enabled &&
    curr.captureHostList?.mode === desired.captureHostList.mode &&
    curr.captureHostList?.rawText === desired.captureHostList.rawText;
  if (!sameCaptureHl) return false;

  if (!areNoiseThresholdsEqual(curr.noiseThresholds, desired.noiseThresholds)) {
    return false;
  }

  const sameMatrix =
    curr.captureMatrixEnabled === desired.captureMatrixEnabled &&
    areFilterRulesEqual(curr.captureFilterRules ?? [], desired.captureFilterRules);
  if (!sameMatrix) return false;

  return (
    (curr.quickCategory ?? "all") === desired.quickCategory &&
    (curr.filterQuery ?? "") === desired.filterQuery &&
    Boolean(curr.useRegexQuery) === desired.useRegexQuery &&
    Boolean(curr.dropNonMatchingOnCapture) === desired.dropNonMatchingOnCapture
  );
}
