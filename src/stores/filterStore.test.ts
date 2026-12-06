import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/monaco", () => ({
  FLUX_MONACO_THEME: "fluxproxy-active",
  getMonacoThemeName: () => "fluxproxy-active",
  syncMonacoTheme: vi.fn(),
}));

import {
  DEFAULT_BACKEND_FILTER_CONFIG,
  DEFAULT_HOST_LIST_FILTER_CONFIG,
  DEFAULT_NOISE_THRESHOLDS,
} from "../lib/filterEngine";
import { createDefaultSettingsProfile } from "../lib/settings/schema";
import {
  buildCaptureHostListPayload,
  buildHostListSyncPayload,
  buildNoiseThresholdsSyncPayload,
  LS_ACTIVE_FILTER_STATE_KEY,
  LS_BACKEND_FILTER_CFG_KEY,
  LS_CUSTOM_PRESETS_KEY,
  LS_DROP_NON_MATCHING_KEY,
  useFilterStore,
} from "./filterStore";

describe("filterStore", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useFilterStore.setState({
      filterQuery: "",
      useRegex: false,
      quickCategory: "all",
      matrixEnabled: false,
      filterRules: [],
      thresholds: { ...DEFAULT_NOISE_THRESHOLDS },
      hostListFilter: { ...DEFAULT_HOST_LIST_FILTER_CONFIG },
      activePresetId: null,
      customPresets: [],
      backendFilterConfig: structuredClone(DEFAULT_BACKEND_FILTER_CONFIG),
    });
  });

  it("builds host list sync, capture host list, and noise thresholds payloads", () => {
    expect(
      buildHostListSyncPayload(
        {
          enabled: true,
          mode: "whitelist",
          rawText: "api.example.com",
          applyToTlsPassthrough: true,
        },
        1
      )
    ).toEqual({
      enabled: true,
      mode: "whitelist",
      rawText: "api.example.com",
    });

    expect(
      buildHostListSyncPayload(
        {
          enabled: true,
          mode: "whitelist",
          rawText: "api.example.com",
          applyToTlsPassthrough: false,
        },
        1
      )
    ).toEqual({
      enabled: false,
      mode: "whitelist",
      rawText: "api.example.com",
    });

    expect(
      buildCaptureHostListPayload(
        {
          enabled: true,
          mode: "blacklist",
          rawText: "telemetry.example.com",
          applyToTlsPassthrough: false,
        },
        1
      )
    ).toEqual({
      enabled: true,
      mode: "blacklist",
      rawText: "telemetry.example.com",
    });

    const syncedThresholds = buildNoiseThresholdsSyncPayload({
      ...DEFAULT_NOISE_THRESHOLDS,
      hide304NotModified: true,
      hideImages: true,
      minBodySizeBytes: 512,
      timeHeatWarningMs: 1200,
      onlySlowRequests: true,
    });
    expect(syncedThresholds).toMatchObject({
      hide304NotModified: true,
      hideImages: true,
      minBodySizeBytes: 512,
      timeHeatWarningMs: 1200,
      onlySlowRequests: true,
    });
  });

  it("persists active filter state, custom presets, and backend filter config to localStorage", () => {
    const store = useFilterStore.getState();
    store.setFilterQuery("/v2/users");
    store.setUseRegex(true);
    store.setQuickCategory("json");
    store.setMatrixEnabled(true);
    store.setFilterRules([
      {
        id: "r-1",
        enabled: true,
        action: "include",
        logicalOp: "AND",
        field: "method",
        operator: "equals",
        value: "POST",
      },
    ]);
    store.setThresholds({ ...DEFAULT_NOISE_THRESHOLDS, hideCss: true });
    store.setHostListFilter({
      enabled: true,
      mode: "whitelist",
      rawText: "internal.test",
      applyToTlsPassthrough: true,
    });
    store.setActivePresetId("custom-1");
    store.setCustomPresets([
      {
        id: "custom-1",
        name: "My Preset",
        description: "Test",
        builtIn: false,
        matrixEnabled: true,
        rules: [],
        thresholds: { ...DEFAULT_NOISE_THRESHOLDS },
        hostListFilter: { ...DEFAULT_HOST_LIST_FILTER_CONFIG },
      },
    ]);
    store.setBackendFilterConfig({
      ...structuredClone(DEFAULT_BACKEND_FILTER_CONFIG),
      stripAltSvc: false,
    });

    const rawActive = JSON.parse(
      window.localStorage.getItem(LS_ACTIVE_FILTER_STATE_KEY) ?? "{}"
    );
    expect(rawActive).toMatchObject({
      matrixEnabled: true,
      activePresetId: "custom-1",
    });
    expect(rawActive.rules).toHaveLength(1);
    expect(rawActive.thresholds.hideCss).toBe(true);
    expect(rawActive.hostListFilter.rawText).toBe("internal.test");

    const rawPresets = JSON.parse(
      window.localStorage.getItem(LS_CUSTOM_PRESETS_KEY) ?? "[]"
    );
    expect(rawPresets).toHaveLength(1);
    expect(rawPresets[0].id).toBe("custom-1");
    expect(useFilterStore.getState().backendFilterConfig.stripAltSvc).toBe(
      false
    );
  });

  it("applies settings profile filters and hydrates cleanly via syncFromLocalStorage", () => {
    const profile = createDefaultSettingsProfile();
    profile.filters.activePresetId = "custom-99";
    profile.filters.userPresets = [
      {
        id: "custom-99",
        name: "Restored",
        description: "Restored preset",
        builtIn: false,
        matrixEnabled: false,
        rules: [],
        thresholds: { ...DEFAULT_NOISE_THRESHOLDS, hideFonts: true },
        hostListFilter: { ...DEFAULT_HOST_LIST_FILTER_CONFIG },
      },
    ];
    profile.filters.matrixEnabled = true;
    profile.filters.filterRules = [
      {
        id: "prof-r1",
        enabled: true,
        action: "exclude",
        logicalOp: "OR",
        field: "host",
        operator: "contains",
        value: "ads.",
      },
    ];
    profile.filters.hostFilters = {
      enabled: true,
      mode: "blacklist",
      rawText: "ads.example.com",
      applyToTlsPassthrough: true,
    };
    profile.proxy.dropNonMatching = true;

    const nextBackend = useFilterStore
      .getState()
      .applySettingsProfileFilters(profile);

    expect(nextBackend.captureMatrixEnabled).toBe(true);
    expect(nextBackend.captureFilterRules).toHaveLength(1);
    expect(nextBackend.hostListSync).toEqual({
      enabled: true,
      mode: "blacklist",
      rawText: "ads.example.com",
    });
    expect(nextBackend.dropNonMatchingOnCapture).toBe(true);

    // Populate persisted localStorage snapshot, reset memory state, then rehydrate
    window.localStorage.setItem(
      LS_ACTIVE_FILTER_STATE_KEY,
      JSON.stringify({
        matrixEnabled: true,
        rules: profile.filters.filterRules,
        thresholds: { ...DEFAULT_NOISE_THRESHOLDS, hideFonts: true },
        hostListFilter: profile.filters.hostFilters,
        activePresetId: "custom-99",
      })
    );
    window.localStorage.setItem(
      LS_CUSTOM_PRESETS_KEY,
      JSON.stringify(profile.filters.userPresets)
    );
    window.localStorage.setItem(
      LS_BACKEND_FILTER_CFG_KEY,
      JSON.stringify(nextBackend)
    );
    window.localStorage.setItem(LS_DROP_NON_MATCHING_KEY, JSON.stringify(true));

    useFilterStore.setState({
      matrixEnabled: false,
      filterRules: [],
      customPresets: [],
      hostListFilter: { ...DEFAULT_HOST_LIST_FILTER_CONFIG },
    });

    useFilterStore.getState().syncFromLocalStorage(true);

    const hydrated = useFilterStore.getState();
    expect(hydrated.matrixEnabled).toBe(true);
    expect(hydrated.filterRules).toHaveLength(1);
    expect(hydrated.customPresets).toHaveLength(1);
    expect(hydrated.hostListFilter.rawText).toBe("ads.example.com");
    expect(hydrated.backendFilterConfig.dropNonMatchingOnCapture).toBe(true);
  });
});
