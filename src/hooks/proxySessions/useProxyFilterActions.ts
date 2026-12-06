import { useCallback, useEffect, useMemo, type MutableRefObject } from "react";
import {
  BUILT_IN_FILTER_PRESETS,
  countActiveNoiseThresholds,
  DEFAULT_HOST_LIST_FILTER_CONFIG,
  DEFAULT_NOISE_THRESHOLDS,
  matchHostRuleList,
  normalizeHostToken,
  normalizeNoiseThresholds,
} from "../../lib/filterEngine";
import { proxyBridge } from "../../lib/tauriBridge";
import {
  computeRegexError,
  getCompiledHostListCached,
  getCompiledMatrixCached,
} from "../../lib/trafficFilter";
import {
  buildCaptureHostListPayload,
  buildHostListSyncPayload,
  buildNoiseThresholdsSyncPayload,
  LS_BACKEND_FILTER_CFG_KEY,
  useFilterStore,
} from "../../stores/filterStore";
import type {
  FilterConditionRule,
  FilterPreset,
  HostListFilterConfig,
  NoiseThresholdsConfig,
  ProxyFilterBackendConfig,
  QuickFilterCategory,
  TlsBypassRule,
  TlsInterceptMode,
} from "../../types/proxy";
import { isBackendFilterSyncUpToDate } from "./reconcileBootstrap";

export interface AppliedFilterSyncSnapshot {
  dropNonMatching: boolean;
  hostListFilter: HostListFilterConfig;
  thresholds: NoiseThresholdsConfig;
  matrixEnabled: boolean;
  filterRules: FilterConditionRule[];
  quickCategory: QuickFilterCategory;
  filterQuery: string;
  useRegex: boolean;
}

export interface HostListFlagsSnapshot {
  enabled: boolean;
  mode: HostListFilterConfig["mode"];
  applyToTlsPassthrough: boolean;
}

export interface UseProxyFilterActionsOptions {
  dropNonMatching: boolean;
  backendFilterConfig: ProxyFilterBackendConfig;
  setBackendFilterConfig: (
    updater:
      | ProxyFilterBackendConfig
      | ((prev: ProxyFilterBackendConfig) => ProxyFilterBackendConfig)
  ) => void;
  backendFilterConfigRef: MutableRefObject<ProxyFilterBackendConfig>;
  lastSyncedHostListFlagsRef: MutableRefObject<HostListFlagsSnapshot>;
  filterSyncTimerRef: MutableRefObject<number | null>;
  suppressNextFilterSyncSnapshotRef: MutableRefObject<AppliedFilterSyncSnapshot | null>;
  showToast: (msg: string) => void;
}

export function useProxyFilterActions({
  dropNonMatching,
  backendFilterConfig,
  setBackendFilterConfig,
  backendFilterConfigRef,
  lastSyncedHostListFlagsRef,
  filterSyncTimerRef,
  suppressNextFilterSyncSnapshotRef,
  showToast,
}: UseProxyFilterActionsOptions) {
  const filterQuery = useFilterStore((s) => s.filterQuery);
  const useRegex = useFilterStore((s) => s.useRegex);
  const quickCategory = useFilterStore((s) => s.quickCategory);
  const matrixEnabled = useFilterStore((s) => s.matrixEnabled);
  const setMatrixEnabled = useFilterStore((s) => s.setMatrixEnabled);
  const filterRules = useFilterStore((s) => s.filterRules);
  const setFilterRules = useFilterStore((s) => s.setFilterRules);
  const thresholds = useFilterStore((s) => s.thresholds);
  const setThresholds = useFilterStore((s) => s.setThresholds);
  const hostListFilter = useFilterStore((s) => s.hostListFilter);
  const setHostListFilterState = useFilterStore((s) => s.setHostListFilter);
  const setActivePresetId = useFilterStore((s) => s.setActivePresetId);
  const customPresets = useFilterStore((s) => s.customPresets);
  const setCustomPresets = useFilterStore((s) => s.setCustomPresets);

  const updateBackendFilterConfig = useCallback(
    async (next: ProxyFilterBackendConfig) => {
      backendFilterConfigRef.current = next;
      setBackendFilterConfig(next);
      try {
        window.localStorage.setItem(
          LS_BACKEND_FILTER_CFG_KEY,
          JSON.stringify(next)
        );
      } catch {
        // ignore
      }
      const saved = await proxyBridge.updateFilterBackendConfig(next);
      backendFilterConfigRef.current = saved;
      setBackendFilterConfig(saved);
    },
    [backendFilterConfigRef, setBackendFilterConfig]
  );

  const allPresets = useMemo(
    () => [...BUILT_IN_FILTER_PRESETS, ...customPresets],
    [customPresets]
  );

  const compiledMatrix = useMemo(
    () => getCompiledMatrixCached(filterRules),
    [filterRules]
  );

  const compiledHostList = useMemo(
    () => getCompiledHostListCached(hostListFilter),
    [hostListFilter]
  );

  useEffect(() => {
    const suppressed = suppressNextFilterSyncSnapshotRef.current;
    if (suppressed) {
      suppressNextFilterSyncSnapshotRef.current = null;
      if (
        suppressed.dropNonMatching === dropNonMatching &&
        suppressed.hostListFilter === hostListFilter &&
        suppressed.thresholds === thresholds &&
        suppressed.matrixEnabled === matrixEnabled &&
        suppressed.filterRules === filterRules &&
        suppressed.quickCategory === quickCategory &&
        suppressed.filterQuery === filterQuery &&
        suppressed.useRegex === useRegex
      ) {
        return;
      }
    }

    const desiredHostListSync = buildHostListSyncPayload(
      hostListFilter,
      compiledHostList.activeCount
    );
    const desiredCaptureHl = buildCaptureHostListPayload(
      hostListFilter,
      compiledHostList.activeCount
    );
    const desiredThresholds = buildNoiseThresholdsSyncPayload(thresholds);
    const curr = backendFilterConfigRef.current;

    const prevFlags = lastSyncedHostListFlagsRef.current;
    const structuralHostListChange =
      prevFlags.enabled !== hostListFilter.enabled ||
      prevFlags.mode !== hostListFilter.mode ||
      prevFlags.applyToTlsPassthrough !== hostListFilter.applyToTlsPassthrough;

    lastSyncedHostListFlagsRef.current = {
      enabled: hostListFilter.enabled,
      mode: hostListFilter.mode,
      applyToTlsPassthrough: hostListFilter.applyToTlsPassthrough,
    };

    const sameHostListSync =
      (!desiredHostListSync.enabled && !curr.hostListSync?.enabled) ||
      Boolean(
        curr.hostListSync &&
          curr.hostListSync.enabled === desiredHostListSync.enabled &&
          curr.hostListSync.mode === desiredHostListSync.mode &&
          curr.hostListSync.rawText === desiredHostListSync.rawText
      );

    if (
      isBackendFilterSyncUpToDate(curr, {
        hostListSync: desiredHostListSync,
        captureHostList: desiredCaptureHl,
        noiseThresholds: desiredThresholds,
        captureMatrixEnabled: matrixEnabled,
        captureFilterRules: filterRules,
        quickCategory,
        filterQuery,
        useRegexQuery: useRegex,
        dropNonMatchingOnCapture: dropNonMatching,
      })
    ) {
      return;
    }

    const pushUnifiedFilterConfig = () => {
      filterSyncTimerRef.current = null;
      void updateBackendFilterConfig({
        ...backendFilterConfigRef.current,
        hostListSync: desiredHostListSync,
        dropNonMatchingOnCapture: dropNonMatching,
        captureHostList: desiredCaptureHl,
        noiseThresholds: desiredThresholds,
        captureMatrixEnabled: matrixEnabled,
        captureFilterRules: filterRules,
        quickCategory,
        filterQuery,
        useRegexQuery: useRegex,
      }).catch((err) => {
        showToast(
          `⚠️ Ошибка синхронизации фильтров с движком: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      });
    };

    if (
      !sameHostListSync &&
      (structuralHostListChange || !desiredHostListSync.enabled)
    ) {
      if (filterSyncTimerRef.current !== null) {
        window.clearTimeout(filterSyncTimerRef.current);
        filterSyncTimerRef.current = null;
      }
      pushUnifiedFilterConfig();
      return;
    }

    const timerId = window.setTimeout(pushUnifiedFilterConfig, 150);
    filterSyncTimerRef.current = timerId;
    return () => {
      window.clearTimeout(timerId);
      if (filterSyncTimerRef.current === timerId) {
        filterSyncTimerRef.current = null;
      }
    };
  }, [
    dropNonMatching,
    hostListFilter,
    compiledHostList.activeCount,
    thresholds,
    matrixEnabled,
    filterRules,
    quickCategory,
    filterQuery,
    useRegex,
    backendFilterConfigRef,
    lastSyncedHostListFlagsRef,
    filterSyncTimerRef,
    suppressNextFilterSyncSnapshotRef,
    updateBackendFilterConfig,
    showToast,
  ]);

  const isForceNoCacheActive = useMemo(() => {
    if (!backendFilterConfig.headerMutationsEnabled) return false;
    const reqRule = backendFilterConfig.headerMutations.find(
      (r) => r.id === "hm-nocache-req"
    );
    const respRule = backendFilterConfig.headerMutations.find(
      (r) => r.id === "hm-nocache-resp"
    );
    return Boolean(reqRule?.enabled && respRule?.enabled);
  }, [backendFilterConfig]);

  const activeFilterBadgeCount = useMemo(() => {
    let count = 0;
    if (matrixEnabled) {
      count += filterRules.filter((r) => r.enabled && r.value.trim()).length;
    }
    if (hostListFilter.enabled && compiledHostList.activeCount > 0) {
      count += compiledHostList.activeCount;
    }
    count += countActiveNoiseThresholds(thresholds);
    if (backendFilterConfig.tlsInterceptMode === "targetedOnly") count += 1;
    if (backendFilterConfig.headerMutationsEnabled) {
      count += backendFilterConfig.headerMutations.filter(
        (m) => m.enabled
      ).length;
    }
    return count;
  }, [
    matrixEnabled,
    filterRules,
    hostListFilter.enabled,
    compiledHostList.activeCount,
    thresholds,
    backendFilterConfig,
  ]);

  const regexError = useMemo(
    () => computeRegexError(filterQuery, useRegex),
    [filterQuery, useRegex]
  );

  const applyPreset = useCallback(
    (presetId: string) => {
      const target = allPresets.find((p) => p.id === presetId);
      if (!target) return;
      setMatrixEnabled(target.matrixEnabled);
      setFilterRules(structuredClone(target.rules));
      setThresholds(normalizeNoiseThresholds(target.thresholds));
      if (target.hostListFilter) {
        setHostListFilterState({
          ...DEFAULT_HOST_LIST_FILTER_CONFIG,
          ...target.hostListFilter,
        });
      } else if (target.builtIn) {
        setHostListFilterState((prev) => ({ ...prev, enabled: false }));
      }
      setActivePresetId(target.id);
      showToast(`Применен пресет фильтров: «${target.name}»`);
    },
    [
      allPresets,
      setActivePresetId,
      setFilterRules,
      setHostListFilterState,
      setMatrixEnabled,
      setThresholds,
      showToast,
    ]
  );

  const saveCustomPreset = useCallback(
    (name: string, description = "Пользовательский пресет фильтров") => {
      const cleanName = name.trim();
      if (!cleanName) return;
      const newPreset: FilterPreset = {
        id: `preset-custom-${Date.now()}`,
        name: cleanName,
        description,
        builtIn: false,
        matrixEnabled,
        rules: structuredClone(filterRules),
        thresholds: { ...thresholds },
        hostListFilter: { ...hostListFilter },
        forceNoCache: isForceNoCacheActive,
      };
      setCustomPresets((prev) => [...prev, newPreset]);
      setActivePresetId(newPreset.id);
      showToast(`Сохранен пресет: «${cleanName}»`);
    },
    [
      matrixEnabled,
      filterRules,
      thresholds,
      hostListFilter,
      isForceNoCacheActive,
      setActivePresetId,
      setCustomPresets,
      showToast,
    ]
  );

  const deleteCustomPreset = useCallback(
    (presetId: string) => {
      setCustomPresets((prev) => prev.filter((p) => p.id !== presetId));
      setActivePresetId((prev) => (prev === presetId ? null : prev));
      showToast("Пользовательский пресет удален");
    },
    [setActivePresetId, setCustomPresets, showToast]
  );

  const resetAdvancedFilters = useCallback(() => {
    setMatrixEnabled(true);
    setFilterRules([]);
    setThresholds({ ...DEFAULT_NOISE_THRESHOLDS });
    setHostListFilterState({ ...DEFAULT_HOST_LIST_FILTER_CONFIG });
    setActivePresetId(null);
    showToast("Все табличные фильтры, список хостов и пороги сброшены");
  }, [
    setActivePresetId,
    setFilterRules,
    setHostListFilterState,
    setMatrixEnabled,
    setThresholds,
    showToast,
  ]);

  const quickFilterByProcess = useCallback(
    (processName: string, action: "include" | "exclude" = "include") => {
      const clean = processName.trim();
      if (!clean) return;
      setMatrixEnabled(true);
      setActivePresetId(null);
      setFilterRules((prev) => {
        const exists = prev.some(
          (r) =>
            r.enabled &&
            r.action === action &&
            r.field === "processName" &&
            r.operator === "equals" &&
            r.value.toLowerCase() === clean.toLowerCase()
        );
        if (exists) {
          return prev.filter(
            (r) =>
              !(
                r.action === action &&
                r.field === "processName" &&
                r.value.toLowerCase() === clean.toLowerCase()
              )
          );
        }
        return [
          ...prev,
          {
            id: `f-proc-${Date.now()}`,
            enabled: true,
            action,
            logicalOp: "OR",
            field: "processName",
            operator: "equals",
            value: clean,
          },
        ];
      });
      showToast(
        action === "include"
          ? `Фильтр процесса: показывать ${clean}`
          : `Фильтр процесса: скрыть ${clean}`
      );
    },
    [setActivePresetId, setFilterRules, setMatrixEnabled, showToast]
  );

  const quickFilterByClientIp = useCallback(
    (clientIp: string, action: "include" | "exclude" = "include") => {
      const clean = clientIp.trim();
      if (!clean) return;
      setMatrixEnabled(true);
      setActivePresetId(null);
      setFilterRules((prev) => {
        const exists = prev.some(
          (r) =>
            r.enabled &&
            r.action === action &&
            r.field === "clientIp" &&
            r.operator === "equals" &&
            r.value.toLowerCase() === clean.toLowerCase()
        );
        if (exists) {
          return prev.filter(
            (r) =>
              !(
                r.action === action &&
                r.field === "clientIp" &&
                r.value.toLowerCase() === clean.toLowerCase()
              )
          );
        }
        return [
          ...prev,
          {
            id: `f-ip-${Date.now()}`,
            enabled: true,
            action,
            logicalOp: "OR",
            field: "clientIp",
            operator: "equals",
            value: clean,
          },
        ];
      });
      showToast(
        action === "include"
          ? `📱 Фильтр устройства: показывать трафик с ${clean}`
          : `Фильтр устройства: скрыть ${clean}`
      );
    },
    [setActivePresetId, setFilterRules, setMatrixEnabled, showToast]
  );

  const setTlsInterceptMode = useCallback(
    async (mode: TlsInterceptMode) => {
      if (backendFilterConfig.tlsInterceptMode === mode) return;
      const next: ProxyFilterBackendConfig = {
        ...backendFilterConfig,
        tlsInterceptMode: mode,
      };
      await updateBackendFilterConfig(next);
      showToast(
        mode === "targetedOnly"
          ? "🎯 Mode: Targeted Only (Allowlist) — расшифровываются только целевые хосты, остальное уходит в чистый TCP-туннель"
          : "🌐 Mode: Intercept All — расшифровка всего трафика, кроме списка исключений (Bypass)"
      );
    },
    [backendFilterConfig, updateBackendFilterConfig, showToast]
  );

  const toggleTlsInterceptMode = useCallback(async () => {
    const nextMode: TlsInterceptMode =
      backendFilterConfig.tlsInterceptMode === "targetedOnly"
        ? "interceptAll"
        : "targetedOnly";
    await setTlsInterceptMode(nextMode);
  }, [backendFilterConfig.tlsInterceptMode, setTlsInterceptMode]);

  const quickAlwaysInspectHost = useCallback(
    async (hostOrPattern: string) => {
      const parsed = normalizeHostToken(hostOrPattern);
      if (!parsed) return;
      const cleanTarget = parsed.token.includes("*")
        ? parsed.token
        : parsed.token.split(":")[0];
      if (!cleanTarget) return;

      // 1. Remove any `!cleanTarget` exclusion from `tlsTargetRules`, and ensure `cleanTarget` is enabled in `tlsTargetRules`
      let nextTargetRules: TlsBypassRule[] = (
        backendFilterConfig.tlsTargetRules ?? []
      )
        .map((r) => {
          const remaining = r.pattern
            .split(",")
            .map((t) => t.trim())
            .filter(
              (t) => t && t.toLowerCase() !== `!${cleanTarget}`
            );
          return { ...r, pattern: remaining.join(", ") };
        })
        .filter((r) => r.pattern.length > 0);

      const existingTargetIdx = nextTargetRules.findIndex((r) =>
        r.pattern
          .split(",")
          .some((t) => normalizeHostToken(t)?.token === cleanTarget && !t.trim().startsWith("!"))
      );
      if (existingTargetIdx >= 0) {
        nextTargetRules[existingTargetIdx] = {
          ...nextTargetRules[existingTargetIdx],
          enabled: true,
        };
      } else {
        nextTargetRules = [
          {
            id: `target-${Date.now()}`,
            enabled: true,
            pattern: cleanTarget,
            category: cleanTarget.includes("*") ? "Wildcard Target" : "Target Host",
            description: `Always inspect (${cleanTarget})`,
          },
          ...nextTargetRules,
        ];
      }

      // 2. Remove exact `cleanTarget` from `tlsBypassRules`, and add `!cleanTarget` carve-out if a wildcard bypass rule still matches it
      let nextBypassRules: TlsBypassRule[] = backendFilterConfig.tlsBypassRules
        .map((r) => {
          const remaining = r.pattern
            .split(",")
            .map((t) => t.trim())
            .filter((t) => {
              const p = normalizeHostToken(t);
              return !(p && !p.negated && p.token === cleanTarget);
            });
          return { ...r, pattern: remaining.join(", ") };
        })
        .filter((r) => r.pattern.length > 0);

      if (
        !cleanTarget.includes("*") &&
        matchHostRuleList(nextBypassRules, cleanTarget, 443)
      ) {
        nextBypassRules = [
          {
            id: `carve-inspect-${Date.now()}`,
            enabled: true,
            pattern: `!${cleanTarget}`,
            category: "Inspect Override",
            description: `Исключение из TLS Bypass: всегда расшифровывать ${cleanTarget}`,
          },
          ...nextBypassRules,
        ];
      }

      await updateBackendFilterConfig({
        ...backendFilterConfig,
        tlsTargetRules: nextTargetRules,
        tlsBypassRules: nextBypassRules,
      });
      showToast(
        backendFilterConfig.tlsInterceptMode === "targetedOnly"
          ? `🔍 Always inspect: ${cleanTarget} добавлен в Target Allowlist (MITM включён)`
          : `🔍 Always inspect: ${cleanTarget} добавлен в Target Allowlist и исключён из Bypass`
      );
    },
    [backendFilterConfig, updateBackendFilterConfig, showToast]
  );

  const quickAlwaysPassthroughHost = useCallback(
    async (hostOrPattern: string) => {
      const parsed = normalizeHostToken(hostOrPattern);
      if (!parsed) return;
      const cleanHost = parsed.token.includes("*")
        ? parsed.token
        : parsed.token.split(":")[0];
      if (!cleanHost) return;

      // 1. Remove any `!cleanHost` exclusion from `tlsBypassRules`, and ensure `cleanHost` is enabled in `tlsBypassRules`
      let nextBypassRules: TlsBypassRule[] = backendFilterConfig.tlsBypassRules
        .map((r) => {
          const remaining = r.pattern
            .split(",")
            .map((t) => t.trim())
            .filter((t) => t && t.toLowerCase() !== `!${cleanHost}`);
          return { ...r, pattern: remaining.join(", ") };
        })
        .filter((r) => r.pattern.length > 0);

      const existingBypassIdx = nextBypassRules.findIndex((r) =>
        r.pattern
          .split(",")
          .some((t) => normalizeHostToken(t)?.token === cleanHost && !t.trim().startsWith("!"))
      );
      if (existingBypassIdx >= 0) {
        nextBypassRules[existingBypassIdx] = {
          ...nextBypassRules[existingBypassIdx],
          enabled: true,
        };
      } else {
        nextBypassRules = [
          {
            id: `bypass-${Date.now()}`,
            enabled: true,
            pattern: cleanHost,
            category: cleanHost.includes("*") ? "Wildcard Pinning" : "Custom Pinning",
            description: `Always passthrough (${cleanHost})`,
          },
          ...nextBypassRules,
        ];
      }

      // 2. Remove exact `cleanHost` from `tlsTargetRules`, and add `!cleanHost` carve-out if a wildcard target rule (e.g. `*.mycompany.com`) still matches it
      let nextTargetRules: TlsBypassRule[] = (
        backendFilterConfig.tlsTargetRules ?? []
      )
        .map((r) => {
          const remaining = r.pattern
            .split(",")
            .map((t) => t.trim())
            .filter((t) => {
              const p = normalizeHostToken(t);
              return !(p && !p.negated && p.token === cleanHost);
            });
          return { ...r, pattern: remaining.join(", ") };
        })
        .filter((r) => r.pattern.length > 0);

      if (
        !cleanHost.includes("*") &&
        matchHostRuleList(nextTargetRules, cleanHost, 443)
      ) {
        nextTargetRules = [
          {
            id: `carve-passthrough-${Date.now()}`,
            enabled: true,
            pattern: `!${cleanHost}`,
            category: "Passthrough Override",
            description: `Исключение из Target Allowlist: чистый TCP-проброс для ${cleanHost}`,
          },
          ...nextTargetRules,
        ];
      }

      await updateBackendFilterConfig({
        ...backendFilterConfig,
        tlsBypassEnabled: true,
        tlsBypassRules: nextBypassRules,
        tlsTargetRules: nextTargetRules,
      });
      showToast(
        `🛡️ Always passthrough: ${cleanHost} переведён в чистый TCP-проброс (без MITM)`
      );
    },
    [backendFilterConfig, updateBackendFilterConfig, showToast]
  );

  const quickAddTlsBypassHost = quickAlwaysPassthroughHost;

  const updateLanClientAllowlist = useCallback(
    async (nextList: string[]) => {
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const raw of nextList) {
        const trimmed = raw.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        cleaned.push(trimmed);
      }
      await updateBackendFilterConfig({
        ...backendFilterConfigRef.current,
        lanClientAllowlist: cleaned,
      });
      showToast(
        cleaned.length > 0
          ? `🛡️ LAN Client Allowlist обновлён (${cleaned.length} записей)`
          : "🛡️ LAN Client Allowlist очищен (разрешены все LAN-устройства)"
      );
    },
    [backendFilterConfigRef, updateBackendFilterConfig, showToast]
  );

  const addLanClientToAllowlist = useCallback(
    async (clientIp: string) => {
      const clean = clientIp.trim();
      if (!clean) return;
      const existing = backendFilterConfigRef.current.lanClientAllowlist ?? [];
      if (existing.some((item) => item.trim() === clean)) {
        showToast(`🛡️ IP ${clean} уже в LAN Client Allowlist`);
        return;
      }
      await updateBackendFilterConfig({
        ...backendFilterConfigRef.current,
        lanClientAllowlist: [...existing, clean],
      });
      showToast(`🛡️ IP ${clean} добавлен в LAN Client Allowlist`);
    },
    [backendFilterConfigRef, updateBackendFilterConfig, showToast]
  );

  const toggleForceNoCache = useCallback(async () => {
    const targetState = !isForceNoCacheActive;
    const nextMutations = backendFilterConfig.headerMutations.map((m) =>
      m.id === "hm-nocache-req" || m.id === "hm-nocache-resp"
        ? { ...m, enabled: targetState }
        : m
    );
    const hasReq = nextMutations.some((m) => m.id === "hm-nocache-req");
    const hasResp = nextMutations.some((m) => m.id === "hm-nocache-resp");
    if (!hasReq) {
      nextMutations.unshift({
        id: "hm-nocache-req",
        enabled: targetState,
        name: "Обход кэша: удалять If-Modified-Since / If-None-Match",
        direction: "request",
        operation: "remove",
        headerName: "If-Modified-Since, If-None-Match",
        headerValue: "",
        urlPattern: "*",
      });
    }
    if (!hasResp) {
      nextMutations.unshift({
        id: "hm-nocache-resp",
        enabled: targetState,
        name: "Обход кэша: удалять ETag / Last-Modified в ответе",
        direction: "response",
        operation: "remove",
        headerName: "ETag, Last-Modified",
        headerValue: "",
        urlPattern: "*",
      });
    }

    await updateBackendFilterConfig({
      ...backendFilterConfig,
      headerMutationsEnabled: true,
      headerMutations: nextMutations,
    });
    showToast(
      targetState
        ? "Включен обход кэша (удаление If-Modified-Since / ETag)"
        : "Принудительный обход кэша отключен"
    );
  }, [backendFilterConfig, isForceNoCacheActive, updateBackendFilterConfig, showToast]);

  const setMatrixEnabledStable = useCallback(
    (v: boolean) => {
      setMatrixEnabled(v);
    },
    [setMatrixEnabled]
  );

  const setFilterRulesStable = useCallback(
    (
      updater:
        | FilterConditionRule[]
        | ((prev: FilterConditionRule[]) => FilterConditionRule[])
    ) => {
      setActivePresetId(null);
      setFilterRules(updater);
    },
    [setActivePresetId, setFilterRules]
  );

  const setThresholdsStable = useCallback(
    (
      updater:
        | NoiseThresholdsConfig
        | ((prev: NoiseThresholdsConfig) => NoiseThresholdsConfig)
    ) => {
      setActivePresetId(null);
      setThresholds(updater);
    },
    [setActivePresetId, setThresholds]
  );

  const setHostListFilterStable = useCallback(
    (
      updater:
        | HostListFilterConfig
        | ((prev: HostListFilterConfig) => HostListFilterConfig)
    ) => {
      setActivePresetId(null);
      setHostListFilterState(updater);
    },
    [setActivePresetId, setHostListFilterState]
  );

  return {
    updateBackendFilterConfig,
    allPresets,
    compiledMatrix,
    compiledHostList,
    isForceNoCacheActive,
    activeFilterBadgeCount,
    regexError,
    applyPreset,
    saveCustomPreset,
    deleteCustomPreset,
    resetAdvancedFilters,
    quickFilterByProcess,
    quickFilterByClientIp,
    setTlsInterceptMode,
    toggleTlsInterceptMode,
    quickAlwaysInspectHost,
    quickAlwaysPassthroughHost,
    quickAddTlsBypassHost,
    updateLanClientAllowlist,
    addLanClientToAllowlist,
    toggleForceNoCache,
    setMatrixEnabledStable,
    setFilterRulesStable,
    setThresholdsStable,
    setHostListFilterStable,
  };
}
