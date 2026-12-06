import { useCallback, type MutableRefObject } from "react";
import { proxyBridge } from "../../lib/tauriBridge";
import {
  buildCaptureHostListPayload,
  buildNoiseThresholdsSyncPayload,
  LS_DROP_NON_MATCHING_KEY,
  useFilterStore,
} from "../../stores/filterStore";
import {
  formatStatusEndpoints,
  LS_AUTO_SYSPROXY_KEY,
  LS_CLEAR_DB_ON_EXIT_KEY,
  LS_PROXY_PORT_KEY,
  LS_RETENTION_LIMIT_KEY,
  persistBindConfigToLocalStorage,
  useProxyStore,
} from "../../stores/proxyStore";
import type {
  BindHostMode,
  ProxyFilterBackendConfig,
  ProxyStatus,
  SessionSummary,
  StorageStats,
} from "../../types/proxy";

export interface UseProxyServerControlOptions {
  statusRef: MutableRefObject<ProxyStatus>;
  sessionRetentionLimitRef: MutableRefObject<number | null>;
  dropNonMatchingRef: MutableRefObject<boolean>;
  clearDbOnExitRef: MutableRefObject<boolean>;
  backendFilterConfigRef: MutableRefObject<ProxyFilterBackendConfig>;
  setSessions: (
    updater:
      | SessionSummary[]
      | ((prev: SessionSummary[]) => SessionSummary[])
  ) => void;
  setStatus: (
    updater: ProxyStatus | ((prev: ProxyStatus) => ProxyStatus)
  ) => void;
  setStorageStats: (
    updater: StorageStats | ((prev: StorageStats) => StorageStats)
  ) => void;
  compiledHostListActiveCount: number;
  updateBackendFilterConfig: (next: ProxyFilterBackendConfig) => Promise<void>;
  refreshStorageStats: () => Promise<void>;
  showToast: (msg: string) => void;
}

export function useProxyServerControl({
  statusRef,
  sessionRetentionLimitRef,
  dropNonMatchingRef,
  clearDbOnExitRef,
  backendFilterConfigRef,
  setSessions,
  setStatus,
  setStorageStats,
  compiledHostListActiveCount,
  updateBackendFilterConfig,
  refreshStorageStats,
  showToast,
}: UseProxyServerControlOptions) {
  const setSessionRetentionLimitState = useProxyStore(
    (s) => s.setSessionRetentionLimitState
  );
  const setDropNonMatchingState = useProxyStore(
    (s) => s.setDropNonMatchingState
  );
  const setClearDbOnExitState = useProxyStore((s) => s.setClearDbOnExitState);

  const filterQuery = useFilterStore((s) => s.filterQuery);
  const useRegex = useFilterStore((s) => s.useRegex);
  const quickCategory = useFilterStore((s) => s.quickCategory);
  const matrixEnabled = useFilterStore((s) => s.matrixEnabled);
  const filterRules = useFilterStore((s) => s.filterRules);
  const thresholds = useFilterStore((s) => s.thresholds);
  const hostListFilter = useFilterStore((s) => s.hostListFilter);

  const setSessionRetentionLimit = useCallback(
    async (limit: number | null) => {
      if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
        showToast("⚠️ Лимит сессий должен быть целым числом больше 0");
        return;
      }
      sessionRetentionLimitRef.current = limit;
      setSessionRetentionLimitState(limit);
      try {
        window.localStorage.setItem(
          LS_RETENTION_LIMIT_KEY,
          JSON.stringify(limit)
        );
      } catch {
        // ignore storage quota errors
      }

      // Immediately truncate in-memory sessions grid to `limit` (FIFO)
      setSessions((prev) => {
        if (!limit || prev.length <= limit) return prev;
        const next = prev.slice();
        next.splice(0, next.length - limit);
        return next;
      });

      await proxyBridge.setSessionRetentionLimit(limit);
      await refreshStorageStats();
      showToast(
        limit === null
          ? "♾️ Keep: All Sessions (кольцевой лимит снят)"
          : `🔄 Keep: ${limit.toLocaleString()} сессий (FIFO кольцевой буфер)`
      );
    },
    [
      refreshStorageStats,
      sessionRetentionLimitRef,
      setSessionRetentionLimitState,
      setSessions,
      showToast,
    ]
  );

  const setDropNonMatching = useCallback(
    async (enabled: boolean) => {
      dropNonMatchingRef.current = enabled;
      setDropNonMatchingState(enabled);
      try {
        window.localStorage.setItem(
          LS_DROP_NON_MATCHING_KEY,
          JSON.stringify(enabled)
        );
      } catch {
        // ignore storage quota errors
      }

      const nextCfg: ProxyFilterBackendConfig = {
        ...backendFilterConfigRef.current,
        dropNonMatchingOnCapture: enabled,
        captureHostList: buildCaptureHostListPayload(
          hostListFilter,
          compiledHostListActiveCount
        ),
        noiseThresholds: buildNoiseThresholdsSyncPayload(thresholds),
        captureMatrixEnabled: matrixEnabled,
        captureFilterRules: filterRules,
        quickCategory,
        filterQuery,
        useRegexQuery: useRegex,
      };
      await Promise.all([
        proxyBridge.setDropNonMatching(enabled),
        updateBackendFilterConfig(nextCfg),
      ]);
      await refreshStorageStats();
      showToast(
        enabled
          ? "🛡️ Drop Non-Matching ВКЛЮЧЁН — отсеянный трафик и системный шум не попадают в RAM"
          : "Drop Non-Matching отключён — прокси сохраняет все перехваченные сессии"
      );
    },
    [
      backendFilterConfigRef,
      compiledHostListActiveCount,
      dropNonMatchingRef,
      filterQuery,
      filterRules,
      hostListFilter,
      matrixEnabled,
      quickCategory,
      refreshStorageStats,
      setDropNonMatchingState,
      showToast,
      thresholds,
      updateBackendFilterConfig,
      useRegex,
    ]
  );

  const toggleDropNonMatching = useCallback(async () => {
    await setDropNonMatching(!dropNonMatchingRef.current);
  }, [dropNonMatchingRef, setDropNonMatching]);

  const setClearDbOnExit = useCallback(
    async (enabled: boolean) => {
      const next = Boolean(enabled);
      clearDbOnExitRef.current = next;
      setClearDbOnExitState(next);
      try {
        window.localStorage.setItem(
          LS_CLEAR_DB_ON_EXIT_KEY,
          JSON.stringify(next)
        );
      } catch {
        // ignore storage quota errors
      }
      const confirmed = await proxyBridge.setClearDbOnExit(next);
      clearDbOnExitRef.current = confirmed;
      setClearDbOnExitState(confirmed);
      showToast(
        confirmed
          ? "🧹 Автоочистка SQLite при выходе (Clear DB on App Exit) включена"
          : "Автоочистка SQLite при выходе отключена"
      );
      return confirmed;
    },
    [clearDbOnExitRef, setClearDbOnExitState, showToast]
  );

  const clearSqliteDatabase = useCallback(async (): Promise<StorageStats> => {
    try {
      const stats = await proxyBridge.clearSqliteDatabase();
      setStorageStats(stats);
      showToast(
        `🗜️ Архив SQLite очищен и сжат (VACUUM) • Размер на диске: ${(
          stats.sqliteSizeBytes /
          (1024 * 1024)
        ).toFixed(2)} MB`
      );
      return stats;
    } catch (err) {
      showToast(
        `⚠️ Ошибка очистки SQLite: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      throw err;
    }
  }, [setStorageStats, showToast]);

  const toggleProxy = useCallback(async () => {
    const current = statusRef.current;
    const nextStatus = current.running
      ? await proxyBridge.stopProxy()
      : await proxyBridge.startProxy(undefined, current.port);
    statusRef.current = nextStatus;
    setStatus(nextStatus);

    const endpoints = formatStatusEndpoints(nextStatus);
    if (nextStatus.running) {
      if (nextStatus.systemProxyError) {
        showToast(
          `Захват запущен (${endpoints}), но SysProxy недоступен: ${nextStatus.systemProxyError}`
        );
      } else if (nextStatus.systemProxyEnabled) {
        showToast(
          `Захват активен (${endpoints}) • Системный прокси ОС включён`
        );
      } else {
        showToast(
          `Захват активен (${endpoints}) • Только локальный порт (HTTP_PROXY)`
        );
      }
    } else {
      showToast(
        "Захват приостановлен (Paused) • Системный прокси ОС откачен"
      );
    }
  }, [setStatus, showToast, statusRef]);

  const setBindConfiguration = useCallback(
    async (
      bindMode: BindHostMode,
      specificBindIp?: string | null,
      alsoBindLoopback = true
    ) => {
      try {
        const nextStatus = await proxyBridge.setBindConfiguration(
          bindMode,
          specificBindIp ?? null,
          alsoBindLoopback
        );
        persistBindConfigToLocalStorage(nextStatus);
        statusRef.current = nextStatus;
        setStatus(nextStatus);
        const endpoints = formatStatusEndpoints(nextStatus);
        if (nextStatus.bindMode === "all") {
          showToast(
            `📱 Все интерфейсы активны (${endpoints} — LAN / Wi-Fi)`
          );
        } else if (nextStatus.bindMode === "specific") {
          showToast(`🎯 Выбранный интерфейс активен (${endpoints})`);
        } else {
          showToast(`🔒 Только локальные подключения (${endpoints})`);
        }
      } catch (err) {
        showToast(
          `⚠️ Ошибка переключения сетевого интерфейса: ${err instanceof Error ? err.message : String(err)}`
        );
        throw err;
      }
    },
    [setStatus, showToast, statusRef]
  );

  const setAllowRemote = useCallback(
    async (allow: boolean) => {
      try {
        await setBindConfiguration(
          allow ? "all" : "loopback",
          statusRef.current.specificBindIp ?? null,
          statusRef.current.alsoBindLoopback ?? true
        );
      } catch {
        // toast notification already emitted inside setBindConfiguration
      }
    },
    [setBindConfiguration, statusRef]
  );

  const setProxyPort = useCallback(
    async (nextPort: number) => {
      if (
        typeof nextPort !== "number" ||
        !Number.isInteger(nextPort) ||
        nextPort < 1 ||
        nextPort > 65535
      ) {
        showToast("⚠️ Порт прокси должен быть целым числом от 1 до 65535");
        return;
      }

      const curr = statusRef.current;
      const previousPort = curr.port;
      const wasRunning = curr.running;

      if (previousPort === nextPort) {
        try {
          window.localStorage.setItem(
            LS_PROXY_PORT_KEY,
            JSON.stringify(nextPort)
          );
        } catch {
          // ignore storage quota errors
        }
        showToast(`Порт прокси уже установлен на ${nextPort}`);
        return;
      }

      try {
        let nextStatus: ProxyStatus;
        if (wasRunning) {
          await proxyBridge.stopProxy();
          nextStatus = await proxyBridge.startProxy(undefined, nextPort);
        } else {
          nextStatus = await proxyBridge.setPreviewPort(nextPort);
          nextStatus = { ...nextStatus, port: nextPort };
        }

        try {
          window.localStorage.setItem(
            LS_PROXY_PORT_KEY,
            JSON.stringify(nextStatus.port)
          );
        } catch {
          // ignore storage quota errors
        }

        statusRef.current = nextStatus;
        setStatus(nextStatus);
        showToast(
          nextStatus.running
            ? `🔌 Прокси перезапущен на ${formatStatusEndpoints(nextStatus)}`
            : `🔌 Порт прокси изменён на ${nextStatus.port} (вступит в силу при захвате)`
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (wasRunning) {
          try {
            const recoveredStatus = await proxyBridge.startProxy(
              undefined,
              previousPort
            );
            statusRef.current = recoveredStatus;
            setStatus(recoveredStatus);
            try {
              window.localStorage.setItem(
                LS_PROXY_PORT_KEY,
                JSON.stringify(recoveredStatus.port)
              );
            } catch {
              // ignore storage quota errors
            }
            showToast(
              `⚠️ Не удалось занять порт ${nextPort} (${errMsg}). Прокси восстановлен на :${recoveredStatus.port}`
            );
            return;
          } catch (rollbackErr) {
            const rbMsg =
              rollbackErr instanceof Error
                ? rollbackErr.message
                : String(rollbackErr);
            const fallbackStatus: ProxyStatus = {
              ...statusRef.current,
              running: false,
              port: previousPort,
            };
            statusRef.current = fallbackStatus;
            setStatus(fallbackStatus);
            showToast(
              `⚠️ Не удалось занять порт ${nextPort} (${errMsg}), откат на :${previousPort} не удался: ${rbMsg}`
            );
            return;
          }
        }

        try {
          window.localStorage.setItem(
            LS_PROXY_PORT_KEY,
            JSON.stringify(previousPort)
          );
        } catch {
          // ignore storage quota errors
        }
        showToast(`⚠️ Не удалось занять порт ${nextPort}: ${errMsg}`);
      }
    },
    [setStatus, showToast, statusRef]
  );

  const toggleAllowRemote = useCallback(async () => {
    const curr = statusRef.current;
    const isRemote = Boolean(
      curr.allowRemote ||
        curr.bindMode === "all" ||
        (curr.bindMode === "specific" &&
          curr.specificBindIp &&
          curr.specificBindIp !== "127.0.0.1") ||
        curr.bindAddr === "0.0.0.0"
    );
    await setAllowRemote(!isRemote);
  }, [setAllowRemote, statusRef]);

  const setSystemProxyEnabled = useCallback(
    async (enabled: boolean) => {
      const nextStatus = await proxyBridge.setSystemProxy(enabled);
      statusRef.current = nextStatus;
      setStatus(nextStatus);

      const sysProxyHost =
        nextStatus.bindMode === "specific" &&
        nextStatus.specificBindIp &&
        nextStatus.alsoBindLoopback === false
          ? nextStatus.specificBindIp
          : "127.0.0.1";

      if (enabled && nextStatus.systemProxyError) {
        showToast(`⚠️ ${nextStatus.systemProxyError}`);
      } else if (nextStatus.systemProxyEnabled) {
        showToast(
          nextStatus.running
            ? `Системный прокси ОС направлен на ${sysProxyHost}:${nextStatus.port}`
            : `Системный прокси ОС включён (${sysProxyHost}:${nextStatus.port}), но захват на паузе (F12)`
        );
      } else {
        showToast(
          nextStatus.running
            ? `Системный прокси ОС отключён • Открыт только порт ${formatStatusEndpoints(nextStatus)} (HTTP_PROXY)`
            : "Системный прокси ОС отключён"
        );
      }
    },
    [setStatus, showToast, statusRef]
  );

  const toggleSystemProxy = useCallback(async () => {
    const current = statusRef.current;
    const target = current.systemProxyError
      ? true
      : !current.systemProxyEnabled;
    await setSystemProxyEnabled(target);
  }, [setSystemProxyEnabled, statusRef]);

  const setAutoSystemProxy = useCallback(
    async (auto: boolean) => {
      try {
        window.localStorage.setItem(
          LS_AUTO_SYSPROXY_KEY,
          JSON.stringify(auto)
        );
      } catch {
        // ignore storage quota errors
      }
      const nextStatus = await proxyBridge.setAutoSystemProxy(auto);
      statusRef.current = nextStatus;
      setStatus(nextStatus);
      showToast(
        auto
          ? "Act as System Proxy: автопривязка при старте и захвате включена"
          : "Act as System Proxy отключён: захват работает без автоподмены прокси браузеров"
      );
    },
    [setStatus, showToast, statusRef]
  );

  const toggleAutoSystemProxy = useCallback(async () => {
    await setAutoSystemProxy(!statusRef.current.autoSystemProxy);
  }, [setAutoSystemProxy, statusRef]);

  return {
    setSessionRetentionLimit,
    setDropNonMatching,
    toggleDropNonMatching,
    setClearDbOnExit,
    clearSqliteDatabase,
    toggleProxy,
    setBindConfiguration,
    setAllowRemote,
    setProxyPort,
    toggleAllowRemote,
    setSystemProxyEnabled,
    toggleSystemProxy,
    setAutoSystemProxy,
    toggleAutoSystemProxy,
  };
}
