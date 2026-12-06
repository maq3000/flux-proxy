import { useCallback, useEffect, useMemo, useRef } from "react";
import { computeDetectedProcesses } from "../lib/trafficFilter";
import { syncTrafficTelemetry } from "../stores/trafficTelemetryStore";
import { proxyBridge } from "../lib/tauriBridge";
import { useFilterStore } from "../stores/filterStore";
import {
  loadPersistedBindConfig,
  loadPersistedProxyPort,
  loadProxyJson,
  LS_AUTO_SYSPROXY_KEY,
  LS_CLEAR_DB_ON_EXIT_KEY,
  LS_PROXY_PORT_KEY,
  persistBindConfigToLocalStorage,
  useProxyStore,
} from "../stores/proxyStore";
import { DEFAULT_SESSION_RETENTION_LIMIT } from "../types/proxy";
import {
  PROXY_STATUS_SYNCED_EVENT,
  SETTINGS_APPLIED_EVENT,
  type FluxUserSettingsProfile,
} from "../types/settings";
import type {
  BindHostMode,
  BreakpointConfig,
  PausedBreakpointItem,
  ProxyFilterBackendConfig,
  ProxyStatus,
  SessionSummary,
  StorageStats,
} from "../types/proxy";
import {
  reconcileBootstrapSessions,
  type BootstrapSessionEvent,
} from "./proxySessions/reconcileBootstrap";
import {
  useFilteredSessions,
  useSessionDetailSync,
} from "./proxySessions/useSessionDetailSync";
import {
  type AppliedFilterSyncSnapshot,
  type HostListFlagsSnapshot,
  useProxyFilterActions,
} from "./proxySessions/useProxyFilterActions";
import { useProxyServerControl } from "./proxySessions/useProxyServerControl";
import { useSessionOperations } from "./proxySessions/useSessionOperations";
import { useBreakpointActions } from "./proxySessions/useBreakpointActions";

export {
  useSessionDetailSync,
  useFilteredSessions,
  reconcileBootstrapSessions,
  type BootstrapSessionEvent,
};

export function useProxySessionController() {
  const setSessions = useProxyStore((s) => s.setSessions);
  const mergeSessionBatch = useProxyStore((s) => s.mergeSessionBatch);
  const selectedId = useProxyStore((s) => s.selectedId);
  const setSelectedIdState = useProxyStore((s) => s.setSelectedIdState);
  const selectedIds = useProxyStore((s) => s.selectedIds);
  const setSelectedIds = useProxyStore((s) => s.setSelectedIds);
  const selectionAnchorIdRef = useRef<number | null>(null);

  const setSelectedId = useCallback(
    (id: number | null) => {
      selectionAnchorIdRef.current = id;
      setSelectedIdState(id);
      setSelectedIds(id !== null ? [id] : []);
    },
    [setSelectedIdState, setSelectedIds]
  );

  const status = useProxyStore((s) => s.status);
  const setStatus = useProxyStore((s) => s.setStatus);
  const statusRef = useRef<ProxyStatus>(status);
  statusRef.current = status;

  // Quick Search & Regex Filter State (TopToolbar)
  const filterQuery = useFilterStore((s) => s.filterQuery);
  const setFilterQuery = useFilterStore((s) => s.setFilterQuery);
  const useRegex = useFilterStore((s) => s.useRegex);
  const setUseRegex = useFilterStore((s) => s.setUseRegex);
  const quickCategory = useFilterStore((s) => s.quickCategory);
  const setQuickCategory = useFilterStore((s) => s.setQuickCategory);
  const followTail = useProxyStore((s) => s.followTail);
  const setFollowTail = useProxyStore((s) => s.setFollowTail);
  const toastMessage = useProxyStore((s) => s.toastMessage);
  const setToastMessage = useProxyStore((s) => s.setToastMessage);

  // Advanced Filter Matrix, Presets, Thresholds & Backend Config
  const matrixEnabled = useFilterStore((s) => s.matrixEnabled);
  const filterRules = useFilterStore((s) => s.filterRules);
  const thresholds = useFilterStore((s) => s.thresholds);
  const hostListFilter = useFilterStore((s) => s.hostListFilter);
  const activePresetId = useFilterStore((s) => s.activePresetId);
  const customPresets = useFilterStore((s) => s.customPresets);

  // Ring Buffer Session Retention Limit (null = All Sessions; default = 10,000) & Drop Non-Matching on Capture
  const sessionRetentionLimit = useProxyStore((s) => s.sessionRetentionLimit);
  const sessionRetentionLimitRef = useRef<number | null>(sessionRetentionLimit);
  sessionRetentionLimitRef.current = sessionRetentionLimit;

  const dropNonMatching = useProxyStore((s) => s.dropNonMatching);
  const dropNonMatchingRef = useRef<boolean>(dropNonMatching);
  dropNonMatchingRef.current = dropNonMatching;

  const hasPersistedClearDbOnExitRef = useRef<boolean>(
    useProxyStore.getState().hasPersistedClearDbOnExit
  );
  const clearDbOnExit = useProxyStore((s) => s.clearDbOnExit);
  const setClearDbOnExitState = useProxyStore((s) => s.setClearDbOnExitState);
  const clearDbOnExitRef = useRef<boolean>(clearDbOnExit);
  clearDbOnExitRef.current = clearDbOnExit;

  const setStorageStats = useProxyStore((s) => s.setStorageStats);

  const backendFilterConfig = useFilterStore((s) => s.backendFilterConfig);
  const setBackendFilterConfig = useFilterStore(
    (s) => s.setBackendFilterConfig
  );
  const backendFilterConfigRef =
    useRef<ProxyFilterBackendConfig>(backendFilterConfig);
  backendFilterConfigRef.current = backendFilterConfig;

  // Live Breakpoints Config & Parked Requests Queue
  const breakpointConfig = useProxyStore((s) => s.breakpointConfig);
  const setBreakpointConfig = useProxyStore((s) => s.setBreakpointConfig);
  const breakpointConfigRef = useRef<BreakpointConfig>(breakpointConfig);
  breakpointConfigRef.current = breakpointConfig;

  const pausedBreakpoints = useProxyStore((s) => s.pausedBreakpoints);
  const setPausedBreakpoints = useProxyStore((s) => s.setPausedBreakpoints);

  // Refs shared between SETTINGS_APPLIED_EVENT sync and useProxyFilterActions
  const lastSyncedHostListFlagsRef = useRef<HostListFlagsSnapshot>({
    enabled: hostListFilter.enabled,
    mode: hostListFilter.mode,
    applyToTlsPassthrough: hostListFilter.applyToTlsPassthrough,
  });
  const filterSyncTimerRef = useRef<number | null>(null);
  const suppressNextFilterSyncSnapshotRef =
    useRef<AppliedFilterSyncSnapshot | null>(null);

  // Synchronize React hook state when a settings profile is imported or reset
  useEffect(() => {
    const handleSettingsApplied = (event: Event) => {
      const detail = (event as CustomEvent<FluxUserSettingsProfile>).detail;
      if (!detail) return;

      if (filterSyncTimerRef.current !== null) {
        window.clearTimeout(filterSyncTimerRef.current);
        filterSyncTimerRef.current = null;
      }

      const nextRetention =
        detail.proxy.sessionRetentionLimit !== undefined
          ? detail.proxy.sessionRetentionLimit
          : DEFAULT_SESSION_RETENTION_LIMIT;
      sessionRetentionLimitRef.current = nextRetention;

      const nextDropNonMatching = Boolean(
        detail.proxy.dropNonMatching ?? false
      );
      dropNonMatchingRef.current = nextDropNonMatching;

      const nextClearDbOnExit = Boolean(detail.proxy.clearDbOnExit ?? false);
      clearDbOnExitRef.current = nextClearDbOnExit;

      useProxyStore.getState().applySettingsProfileProxy(detail);
      const nextProxyState = useProxyStore.getState();
      statusRef.current = nextProxyState.status;
      breakpointConfigRef.current = nextProxyState.breakpointConfig;

      const nextBackendCfg = useFilterStore
        .getState()
        .applySettingsProfileFilters(detail);
      backendFilterConfigRef.current = nextBackendCfg;

      const nextFilterState = useFilterStore.getState();
      lastSyncedHostListFlagsRef.current = {
        enabled: nextFilterState.hostListFilter.enabled,
        mode: nextFilterState.hostListFilter.mode,
        applyToTlsPassthrough:
          nextFilterState.hostListFilter.applyToTlsPassthrough,
      };
      suppressNextFilterSyncSnapshotRef.current = {
        dropNonMatching: nextProxyState.dropNonMatching,
        hostListFilter: nextFilterState.hostListFilter,
        thresholds: nextFilterState.thresholds,
        matrixEnabled: nextFilterState.matrixEnabled,
        filterRules: nextFilterState.filterRules,
        quickCategory: nextFilterState.quickCategory,
        filterQuery: nextFilterState.filterQuery,
        useRegex: nextFilterState.useRegex,
      };
    };

    const handleProxyStatusSynced = (event: Event) => {
      const nextStatus = (event as CustomEvent<ProxyStatus>).detail;
      if (!nextStatus) return;
      statusRef.current = nextStatus;
      setStatus(nextStatus);
    };

    window.addEventListener(SETTINGS_APPLIED_EVENT, handleSettingsApplied);
    window.addEventListener(
      PROXY_STATUS_SYNCED_EVENT,
      handleProxyStatusSynced
    );
    return () => {
      window.removeEventListener(SETTINGS_APPLIED_EVENT, handleSettingsApplied);
      window.removeEventListener(
        PROXY_STATUS_SYNCED_EVENT,
        handleProxyStatusSynced
      );
    };
  }, [setStatus]);

  // Coalesce high-frequency Rust IPC batches to animation frames
  const pendingQueueRef = useRef<SessionSummary[]>([]);
  const rafHandleRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    window.setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 3200);
  }, []);

  const lastStorageStatsSyncRef = useRef<number>(0);

  const applyStorageStats = useCallback((nextStats: StorageStats) => {
    lastStorageStatsSyncRef.current = Date.now();
    setStorageStats((prev) => {
      if (
        prev.ramSessions === nextStats.ramSessions &&
        (prev.archivedSessions ?? 0) === (nextStats.archivedSessions ?? 0) &&
        prev.sqliteSizeBytes === nextStats.sqliteSizeBytes &&
        prev.droppedSessionsCount === nextStats.droppedSessionsCount &&
        prev.sessionRetentionLimit === nextStats.sessionRetentionLimit &&
        prev.dropNonMatching === nextStats.dropNonMatching
      ) {
        return prev;
      }
      return nextStats;
    });
  }, []);

  const refreshStorageStats = useCallback(async () => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      return;
    }
    try {
      const nextStats = await proxyBridge.getMemoryStorageStats();
      applyStorageStats(nextStats);
    } catch {
      // ignore transient IPC poll error
    }
  }, [applyStorageStats]);

  const applyProxyStatusUpdate = useCallback(
    (next: ProxyStatus) => {
      const prev = statusRef.current;

      if (
        next.systemProxyError &&
        next.systemProxyError !== prev.systemProxyError
      ) {
        showToast(`⚠️ ${next.systemProxyError}`);
      } else if (
        prev.systemProxyEnabled &&
        !next.systemProxyEnabled &&
        prev.running &&
        next.running &&
        next.autoSystemProxy
      ) {
        showToast("⚠️ Системный прокси ОС был сброшен внешней программой");
      }

      statusRef.current = next;
      setStatus((curr) => {
        const sameBoundIps =
          (curr.boundIps?.length ?? 0) === (next.boundIps?.length ?? 0) &&
          (curr.boundIps ?? []).every((ip, idx) => ip === next.boundIps?.[idx]);
        if (
          curr.running === next.running &&
          curr.bindAddr === next.bindAddr &&
          curr.port === next.port &&
          curr.activeSessions === next.activeSessions &&
          curr.systemProxyEnabled === next.systemProxyEnabled &&
          curr.autoSystemProxy === next.autoSystemProxy &&
          Boolean(curr.allowRemote) === Boolean(next.allowRemote) &&
          curr.bindMode === next.bindMode &&
          (curr.specificBindIp ?? null) === (next.specificBindIp ?? null) &&
          Boolean(curr.alsoBindLoopback ?? true) ===
            Boolean(next.alsoBindLoopback ?? true) &&
          sameBoundIps &&
          (curr.systemProxyError ?? null) === (next.systemProxyError ?? null)
        ) {
          return curr;
        }
        return next;
      });
    },
    [showToast]
  );

  const flushPendingSessions = useCallback(() => {
    rafHandleRef.current = null;
    const incoming = pendingQueueRef.current;
    if (incoming.length === 0) return;
    pendingQueueRef.current = [];

    mergeSessionBatch(incoming, sessionRetentionLimitRef.current);
    if (
      (typeof document === "undefined" ||
        document.visibilityState !== "hidden") &&
      Date.now() - lastStorageStatsSyncRef.current >= 1000
    ) {
      void refreshStorageStats();
    }
  }, [mergeSessionBatch, refreshStorageStats]);

  // Initial load + Real-time Tauri IPC subscription (registered & buffered before snapshot/reconfig)
  useEffect(() => {
    let mounted = true;
    let unlistenFn: (() => void) | null = null;
    let unlistenRemovedFn: (() => void) | null = null;
    let unlistenBpFn: (() => void) | null = null;
    let unlistenStatusFn: (() => void) | null = null;
    let unlistenStatsFn: (() => void) | null = null;

    async function safeIpc<T>(
      label: string,
      fn: () => Promise<T>,
      fallback: T
    ): Promise<T> {
      try {
        return await fn();
      } catch (err) {
        console.warn(`bootstrap: ${label} failed`, err);
        return fallback;
      }
    }

    function applySessionsRemoved(removedIds: number[]): void {
      if (removedIds.length === 0) return;
      const removedSet = new Set(removedIds);
      if (pendingQueueRef.current.length > 0) {
        pendingQueueRef.current = pendingQueueRef.current.filter(
          (item) => !removedSet.has(item.id)
        );
      }
      setSessions((prev) => {
        const next = prev.filter((item) => !removedSet.has(item.id));
        return next.length === prev.length ? prev : next;
      });
      setSelectedIds((prev) => {
        const next = prev.filter((id) => !removedSet.has(id));
        return next.length === prev.length ? prev : next;
      });
      if (
        selectionAnchorIdRef.current !== null &&
        removedSet.has(selectionAnchorIdRef.current)
      ) {
        selectionAnchorIdRef.current = null;
      }
      setSelectedIdState((prev) =>
        prev !== null && removedSet.has(prev) ? null : prev
      );
    }

    async function bootstrap() {
      useProxyStore.getState().syncFromLocalStorage();
      const syncedProxyState = useProxyStore.getState();
      useFilterStore
        .getState()
        .syncFromLocalStorage(syncedProxyState.dropNonMatching);
      const syncedFilterState = useFilterStore.getState();

      sessionRetentionLimitRef.current = syncedProxyState.sessionRetentionLimit;
      dropNonMatchingRef.current = syncedProxyState.dropNonMatching;
      hasPersistedClearDbOnExitRef.current =
        syncedProxyState.hasPersistedClearDbOnExit;
      clearDbOnExitRef.current = syncedProxyState.clearDbOnExit;
      statusRef.current = syncedProxyState.status;
      breakpointConfigRef.current = syncedProxyState.breakpointConfig;
      backendFilterConfigRef.current = syncedFilterState.backendFilterConfig;

      const initialAutoSysProxy = loadProxyJson<boolean | null>(
        LS_AUTO_SYSPROXY_KEY,
        null
      );
      const initialBindConfig = loadPersistedBindConfig();
      const initialPort = loadPersistedProxyPort();

      // Register all IPC subscriptions BEFORE getSessions() and proxy startup/reconfig so
      // events emitted during boot are buffered and reconciled without loss (`CONC-03`).
      let bootstrapping = true;
      let eventSeq = 0;
      const bootstrapBuffer: {
        sessionOps: BootstrapSessionEvent[];
        breakpoints: { seq: number; items: PausedBreakpointItem[] } | null;
        status: { seq: number; status: ProxyStatus } | null;
        stats: { seq: number; stats: StorageStats } | null;
      } = {
        sessionOps: [],
        breakpoints: null,
        status: null,
        stats: null,
      };

      async function registerSub(
        label: string,
        subscribe: () => Promise<() => void>,
        assign: (unlisten: () => void) => void
      ): Promise<void> {
        try {
          const unlisten = await subscribe();
          if (!mounted) {
            unlisten();
            return;
          }
          assign(unlisten);
        } catch (err) {
          console.warn(`bootstrap: ${label} failed`, err);
        }
      }

      await Promise.all([
        registerSub(
          "subscribeSessionBatches",
          () =>
            proxyBridge.subscribeSessionBatches((batch) => {
              if (!mounted || batch.length === 0) return;
              if (bootstrapping) {
                bootstrapBuffer.sessionOps.push({
                  kind: "batch",
                  seq: ++eventSeq,
                  items: batch,
                });
                return;
              }
              pendingQueueRef.current.push(...batch);
              if (rafHandleRef.current === null) {
                rafHandleRef.current = window.requestAnimationFrame(
                  flushPendingSessions
                );
              }
            }),
          (fn) => {
            unlistenFn = fn;
          }
        ),
        registerSub(
          "subscribeSessionsRemoved",
          () =>
            proxyBridge.subscribeSessionsRemoved((removedIds) => {
              if (!mounted || removedIds.length === 0) return;
              if (bootstrapping) {
                bootstrapBuffer.sessionOps.push({
                  kind: "removed",
                  seq: ++eventSeq,
                  ids: removedIds,
                });
                return;
              }
              applySessionsRemoved(removedIds);
            }),
          (fn) => {
            unlistenRemovedFn = fn;
          }
        ),
        registerSub(
          "subscribeBreakpointsChanged",
          () =>
            proxyBridge.subscribeBreakpointsChanged((items) => {
              if (!mounted) return;
              if (bootstrapping) {
                bootstrapBuffer.breakpoints = { seq: ++eventSeq, items };
                return;
              }
              setPausedBreakpoints(items);
            }),
          (fn) => {
            unlistenBpFn = fn;
          }
        ),
        registerSub(
          "subscribeStatusChanged",
          () =>
            proxyBridge.subscribeStatusChanged((nextStatus) => {
              if (!mounted) return;
              if (bootstrapping) {
                bootstrapBuffer.status = { seq: ++eventSeq, status: nextStatus };
                return;
              }
              applyProxyStatusUpdate(nextStatus);
            }),
          (fn) => {
            unlistenStatusFn = fn;
          }
        ),
        registerSub(
          "subscribeStorageStatsChanged",
          () =>
            proxyBridge.subscribeStorageStatsChanged((nextStats) => {
              if (!mounted) return;
              if (bootstrapping) {
                bootstrapBuffer.stats = { seq: ++eventSeq, stats: nextStats };
                return;
              }
              applyStorageStats(nextStats);
            }),
          (fn) => {
            unlistenStatsFn = fn;
          }
        ),
      ]);

      if (!mounted) return;

      // Push persisted retention limit, dropNonMatching, TLS Bypass, Header Mutation & Breakpoint rules into Rust / Preview engine on boot
      await safeIpc(
        "setSessionRetentionLimit",
        () =>
          proxyBridge.setSessionRetentionLimit(
            sessionRetentionLimitRef.current
          ),
        undefined
      );
      if (!mounted) return;

      const bpRequestSeq = eventSeq;
      const [syncedCfg, syncedBpCfg, initialPaused] = await Promise.all([
        safeIpc(
          "updateFilterBackendConfig",
          () =>
            proxyBridge.updateFilterBackendConfig({
              ...backendFilterConfigRef.current,
              dropNonMatchingOnCapture: dropNonMatchingRef.current,
            }),
          backendFilterConfigRef.current
        ),
        safeIpc(
          "updateBreakpointConfig",
          () => proxyBridge.updateBreakpointConfig(breakpointConfigRef.current),
          breakpointConfigRef.current
        ),
        safeIpc(
          "listPausedBreakpoints",
          () => proxyBridge.listPausedBreakpoints(),
          [] as PausedBreakpointItem[]
        ),
      ]);
      if (!mounted) return;

      await safeIpc(
        "setDropNonMatching",
        () => proxyBridge.setDropNonMatching(dropNonMatchingRef.current),
        undefined
      );
      if (!mounted) return;

      if (hasPersistedClearDbOnExitRef.current) {
        await safeIpc(
          "setClearDbOnExit",
          () => proxyBridge.setClearDbOnExit(clearDbOnExitRef.current),
          clearDbOnExitRef.current
        );
      } else {
        try {
          const backendClearOnExit = await proxyBridge.getClearDbOnExit();
          const resolvedClearOnExit = await safeIpc(
            "setClearDbOnExit",
            () => proxyBridge.setClearDbOnExit(backendClearOnExit),
            backendClearOnExit
          );
          clearDbOnExitRef.current = resolvedClearOnExit;
          setClearDbOnExitState(resolvedClearOnExit);
          try {
            window.localStorage.setItem(
              LS_CLEAR_DB_ON_EXIT_KEY,
              JSON.stringify(resolvedClearOnExit)
            );
          } catch {
            // ignore storage quota errors
          }
        } catch (err) {
          console.warn("bootstrap: getClearDbOnExit failed", err);
        }
      }
      if (!mounted) return;

      const sessionsRequestSeq = eventSeq;
      let sessionsResolvedSeq = sessionsRequestSeq;
      let statusBaselineSeq = eventSeq;
      const statsRequestSeq = eventSeq;

      const [initialStatus, initialSessions, initialStats] = await Promise.all([
        safeIpc("getStatus", () => proxyBridge.getStatus(), statusRef.current),
        safeIpc(
          "getSessions",
          async () => {
            const list = await proxyBridge.getSessions();
            sessionsResolvedSeq = eventSeq;
            return list;
          },
          [] as SessionSummary[]
        ),
        safeIpc(
          "getMemoryStorageStats",
          () => proxyBridge.getMemoryStorageStats(),
          null as StorageStats | null
        ),
      ]);
      if (!mounted) return;

      let effectiveStatus = initialStatus;
      if (
        initialAutoSysProxy !== null &&
        initialStatus.autoSystemProxy !== initialAutoSysProxy
      ) {
        try {
          effectiveStatus = await proxyBridge.setAutoSystemProxy(
            initialAutoSysProxy
          );
          if (!initialAutoSysProxy && effectiveStatus.systemProxyEnabled) {
            try {
              effectiveStatus = await proxyBridge.setSystemProxy(false);
            } catch (err) {
              console.warn("bootstrap: setSystemProxy(false) failed", err);
            }
          }
          statusBaselineSeq = eventSeq;
        } catch (err) {
          console.warn("bootstrap: setAutoSystemProxy failed", err);
        }
      }
      if (initialBindConfig !== null) {
        const effMode: BindHostMode =
          effectiveStatus.bindMode ??
          (effectiveStatus.allowRemote ||
          effectiveStatus.bindAddr === "0.0.0.0"
            ? "all"
            : "loopback");
        const effSpecificIp = effectiveStatus.specificBindIp ?? null;
        const effAlsoLoopback = effectiveStatus.alsoBindLoopback ?? true;
        if (
          effMode !== initialBindConfig.bindMode ||
          (initialBindConfig.bindMode === "specific" &&
            effSpecificIp !== initialBindConfig.specificBindIp) ||
          effAlsoLoopback !== initialBindConfig.alsoBindLoopback
        ) {
          try {
            effectiveStatus = await proxyBridge.setBindConfiguration(
              initialBindConfig.bindMode,
              initialBindConfig.specificBindIp,
              initialBindConfig.alsoBindLoopback
            );
            statusBaselineSeq = eventSeq;
          } catch (err) {
            console.warn("bootstrap: setBindConfiguration failed", err);
            if (initialBindConfig.bindMode === "specific") {
              try {
                effectiveStatus = await proxyBridge.setBindConfiguration(
                  "loopback",
                  null,
                  true
                );
                statusBaselineSeq = eventSeq;
              } catch (fallbackErr) {
                console.warn(
                  "bootstrap: fallback setBindConfiguration(loopback) failed",
                  fallbackErr
                );
                effectiveStatus = {
                  ...effectiveStatus,
                  bindAddr: "127.0.0.1",
                  bindMode: "loopback",
                  specificBindIp: null,
                  alsoBindLoopback: true,
                  allowRemote: false,
                  boundIps: ["127.0.0.1"],
                };
                statusBaselineSeq = eventSeq;
              }
              if (mounted) {
                showToast(
                  `⚠️ Не удалось привязать адрес ${
                    initialBindConfig.specificBindIp ?? "specific"
                  } — выполнен откат к 127.0.0.1: ${
                    err instanceof Error ? err.message : String(err)
                  }`
                );
              }
            } else if (mounted) {
              showToast(
                `⚠️ Не удалось применить конфигурацию сети (${
                  initialBindConfig.bindMode
                }): ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        }
      }
      if (initialPort !== null && effectiveStatus.port !== initialPort) {
        const backendPort = effectiveStatus.port;
        if (effectiveStatus.running) {
          try {
            await proxyBridge.stopProxy();
            effectiveStatus = await proxyBridge.startProxy(
              undefined,
              initialPort
            );
            statusBaselineSeq = eventSeq;
          } catch (err) {
            try {
              effectiveStatus = await proxyBridge.startProxy(
                undefined,
                backendPort
              );
              statusBaselineSeq = eventSeq;
            } catch {
              // keep best-known status if fallback restart also fails
            }
            if (mounted) {
              showToast(
                `⚠️ Не удалось занять стартовый порт ${initialPort}, оставлен ${effectiveStatus.port}: ${
                  err instanceof Error ? err.message : String(err)
                }`
              );
            }
          }
        } else {
          try {
            effectiveStatus = await proxyBridge.setPreviewPort(initialPort);
            statusBaselineSeq = eventSeq;
          } catch (err) {
            if (mounted) {
              showToast(
                `⚠️ Не удалось установить стартовый порт ${initialPort}: ${
                  err instanceof Error ? err.message : String(err)
                }`
              );
            }
          }
        }
      }

      if (!mounted) return;

      const finalStatus =
        bootstrapBuffer.status && bootstrapBuffer.status.seq > statusBaselineSeq
          ? bootstrapBuffer.status.status
          : effectiveStatus;

      try {
        window.localStorage.setItem(
          LS_AUTO_SYSPROXY_KEY,
          JSON.stringify(finalStatus.autoSystemProxy)
        );
        persistBindConfigToLocalStorage(finalStatus);
        window.localStorage.setItem(
          LS_PROXY_PORT_KEY,
          JSON.stringify(finalStatus.port)
        );
      } catch {
        // ignore storage quota errors
      }

      const finalPaused =
        bootstrapBuffer.breakpoints &&
        bootstrapBuffer.breakpoints.seq > bpRequestSeq
          ? bootstrapBuffer.breakpoints.items
          : initialPaused;
      const finalStats =
        bootstrapBuffer.stats && bootstrapBuffer.stats.seq > statsRequestSeq
          ? bootstrapBuffer.stats.stats
          : initialStats;
      const finalSessions = reconcileBootstrapSessions(
        initialSessions,
        bootstrapBuffer.sessionOps,
        sessionsRequestSeq,
        sessionsResolvedSeq,
        sessionRetentionLimitRef.current
      );

      setBackendFilterConfig(syncedCfg);
      setBreakpointConfig(syncedBpCfg);
      setPausedBreakpoints(finalPaused);
      if (finalStats !== null) {
        applyStorageStats(finalStats);
      }
      statusRef.current = finalStatus;
      setStatus(finalStatus);
      if (finalStatus.systemProxyError) {
        showToast(`⚠️ ${finalStatus.systemProxyError}`);
      }
      setSessions(finalSessions);
      syncTrafficTelemetry();
      if (finalSessions.length > 0) {
        setSelectedId(finalSessions[0].id);
      }

      bootstrapping = false;
      bootstrapBuffer.sessionOps.length = 0;
      bootstrapBuffer.breakpoints = null;
      bootstrapBuffer.status = null;
      bootstrapBuffer.stats = null;
    }

    void bootstrap();

    return () => {
      mounted = false;
      if (unlistenFn) unlistenFn();
      if (unlistenRemovedFn) unlistenRemovedFn();
      if (unlistenBpFn) unlistenBpFn();
      if (unlistenStatusFn) unlistenStatusFn();
      if (unlistenStatsFn) unlistenStatsFn();
      if (rafHandleRef.current !== null) {
        window.cancelAnimationFrame(rafHandleRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flushPendingSessions]);

  // Low-frequency fallback reconciliation when tab is visible (primary updates arrive via push events)
  useEffect(() => {
    let active = true;

    const reconcileStatus = async () => {
      try {
        const next = await proxyBridge.getStatus();
        if (!active) return;
        applyProxyStatusUpdate(next);
      } catch {
        // ignore transient IPC poll error
      }
    };

    const reconcileAll = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      void refreshStorageStats();
      void reconcileStatus();
    };

    const intervalId = window.setInterval(reconcileAll, 15_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        reconcileAll();
      }
    };
    const onWindowFocus = () => {
      reconcileAll();
    };
    window.addEventListener("focus", onWindowFocus);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      active = false;
      window.clearInterval(intervalId);
      window.removeEventListener("focus", onWindowFocus);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [applyProxyStatusUpdate, refreshStorageStats]);

  const filterActions = useProxyFilterActions({
    dropNonMatching,
    backendFilterConfig,
    setBackendFilterConfig,
    backendFilterConfigRef,
    lastSyncedHostListFlagsRef,
    filterSyncTimerRef,
    suppressNextFilterSyncSnapshotRef,
    showToast,
  });

  const activePreset = useMemo(
    () =>
      filterActions.allPresets.find((p) => p.id === activePresetId) ?? null,
    [filterActions.allPresets, activePresetId]
  );

  const serverControl = useProxyServerControl({
    statusRef,
    sessionRetentionLimitRef,
    dropNonMatchingRef,
    clearDbOnExitRef,
    backendFilterConfigRef,
    setSessions,
    setStatus,
    setStorageStats,
    compiledHostListActiveCount: filterActions.compiledHostList.activeCount,
    updateBackendFilterConfig: filterActions.updateBackendFilterConfig,
    refreshStorageStats,
    showToast,
  });

  const sessionOps = useSessionOperations({
    selectionAnchorIdRef,
    pendingQueueRef,
    sessionRetentionLimitRef,
    setSelectedId,
    refreshStorageStats,
    showToast,
  });

  const breakpointActions = useBreakpointActions({
    breakpointConfigRef,
    setBreakpointConfig,
    setPausedBreakpoints,
    showToast,
  });

  return {
    selectedId,
    setSelectedId,
    selectedIds,
    toggleSessionSelection: sessionOps.toggleSessionSelection,
    selectSessionRange: sessionOps.selectSessionRange,
    selectSessions: sessionOps.selectSessions,
    compareWithSession: sessionOps.compareWithSession,
    setComparePairIds: sessionOps.setComparePairIds,
    swapCompareSessions: sessionOps.swapCompareSessions,
    annotateSessions: sessionOps.annotateSessions,
    unmarkSessions: sessionOps.unmarkSessions,
    deleteSessions: sessionOps.deleteSessions,
    replaySessions: sessionOps.replaySessions,
    status,
    filterQuery,
    setFilterQuery,
    useRegex,
    setUseRegex,
    regexError: filterActions.regexError,
    quickCategory,
    setQuickCategory,
    followTail,
    setFollowTail,
    toastMessage,
    showToast,
    // Advanced Filter System
    matrixEnabled,
    setMatrixEnabled: filterActions.setMatrixEnabledStable,
    filterRules,
    setFilterRules: filterActions.setFilterRulesStable,
    ruleErrors: filterActions.compiledMatrix.ruleErrors,
    thresholds,
    setThresholds: filterActions.setThresholdsStable,
    hostListFilter,
    setHostListFilter: filterActions.setHostListFilterStable,
    compiledHostList: filterActions.compiledHostList,
    customPresets,
    allPresets: filterActions.allPresets,
    activePreset,
    activePresetId,
    applyPreset: filterActions.applyPreset,
    saveCustomPreset: filterActions.saveCustomPreset,
    deleteCustomPreset: filterActions.deleteCustomPreset,
    resetAdvancedFilters: filterActions.resetAdvancedFilters,
    backendFilterConfig,
    updateBackendFilterConfig: filterActions.updateBackendFilterConfig,
    quickFilterByProcess: filterActions.quickFilterByProcess,
    quickFilterByClientIp: filterActions.quickFilterByClientIp,
    setTlsInterceptMode: filterActions.setTlsInterceptMode,
    toggleTlsInterceptMode: filterActions.toggleTlsInterceptMode,
    quickAlwaysInspectHost: filterActions.quickAlwaysInspectHost,
    quickAlwaysPassthroughHost: filterActions.quickAlwaysPassthroughHost,
    quickAddTlsBypassHost: filterActions.quickAddTlsBypassHost,
    updateLanClientAllowlist: filterActions.updateLanClientAllowlist,
    addLanClientToAllowlist: filterActions.addLanClientToAllowlist,
    isForceNoCacheActive: filterActions.isForceNoCacheActive,
    toggleForceNoCache: filterActions.toggleForceNoCache,
    activeFilterBadgeCount: filterActions.activeFilterBadgeCount,
    // Live Breakpoints (Before Request / After Response)
    breakpointConfig,
    pausedBreakpoints,
    updateBreakpointConfig: breakpointActions.updateBreakpointConfig,
    toggleBreakBeforeRequest: breakpointActions.toggleBreakBeforeRequest,
    toggleBreakAfterResponse: breakpointActions.toggleBreakAfterResponse,
    disableAllBreakpoints: breakpointActions.disableAllBreakpoints,
    applyQuickExecBpu: breakpointActions.applyQuickExecBpu,
    resolvePausedBreakpoint: breakpointActions.resolvePausedBreakpoint,
    resumeAllBreakpoints: breakpointActions.resumeAllBreakpoints,
    // Ring Buffer Retention & Drop Non-Matching on Capture
    sessionRetentionLimit,
    setSessionRetentionLimit: serverControl.setSessionRetentionLimit,
    dropNonMatching,
    setDropNonMatching: serverControl.setDropNonMatching,
    toggleDropNonMatching: serverControl.toggleDropNonMatching,
    clearDbOnExit,
    setClearDbOnExit: serverControl.setClearDbOnExit,
    clearSqliteDatabase: serverControl.clearSqliteDatabase,
    refreshStorageStats,
    // Core Proxy Actions
    toggleProxy: serverControl.toggleProxy,
    setProxyPort: serverControl.setProxyPort,
    setBindConfiguration: serverControl.setBindConfiguration,
    setAllowRemote: serverControl.setAllowRemote,
    toggleAllowRemote: serverControl.toggleAllowRemote,
    setSystemProxyEnabled: serverControl.setSystemProxyEnabled,
    toggleSystemProxy: serverControl.toggleSystemProxy,
    setAutoSystemProxy: serverControl.setAutoSystemProxy,
    toggleAutoSystemProxy: serverControl.toggleAutoSystemProxy,
    clearAllSessions: sessionOps.clearAllSessions,
    saveToSqlite: sessionOps.saveToSqlite,
    loadFromSqlite: sessionOps.loadFromSqlite,
    exportAllSessionsAs: sessionOps.exportAllSessionsAs,
    exportSelectedSessionsAs: sessionOps.exportSelectedSessionsAs,
    exportSanitizedSessions: sessionOps.exportSanitizedSessions,
    importArchiveDialog: sessionOps.importArchiveDialog,
    importArchiveFromPath: sessionOps.importArchiveFromPath,
    importArchiveFromDroppedFile: sessionOps.importArchiveFromDroppedFile,
    saveSessionBodyAs: sessionOps.saveSessionBodyAs,
    generateStress10k: sessionOps.generateStress10k,
  };
}

export function useProxySessions() {
  const controller = useProxySessionController();
  useSessionDetailSync();
  const sessions = useProxyStore((s) => s.sessions);
  const sessionIndexById = useProxyStore((s) => s.sessionIndexById);
  const selectedDetail = useProxyStore((s) => s.selectedDetail);
  const diffLeftDetail = useProxyStore((s) => s.diffLeftDetail);
  const diffRightDetail = useProxyStore((s) => s.diffRightDetail);
  const markedSessionsCount = useProxyStore((s) => s.markedSessionsCount);
  const storageStats = useProxyStore((s) => s.storageStats);
  const { filteredSessions } = useFilteredSessions();
  const detectedProcesses = useMemo(
    () => computeDetectedProcesses(sessions),
    [sessions]
  );

  return {
    ...controller,
    sessions,
    sessionIndexById,
    filteredSessions,
    selectedDetail,
    diffLeftDetail,
    diffRightDetail,
    markedSessionsCount,
    detectedProcesses,
    storageStats,
  };
}
