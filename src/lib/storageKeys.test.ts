import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PREVIEW_CLEAR_DB_ON_EXIT_STORAGE_KEY,
  PREVIEW_CLIENT_CERTS_STORAGE_KEY,
  PREVIEW_HOST_REMAP_RULES_STORAGE_KEY,
  PREVIEW_PYTHON_SCRIPT_STORAGE_KEY,
  PREVIEW_SANITIZATION_OPTIONS_STORAGE_KEY,
  PREVIEW_SQLITE_ARCHIVE_STORAGE_KEY,
  PREVIEW_SQLITE_COUNT_STORAGE_KEY,
  PREVIEW_THROTTLE_CONFIG_STORAGE_KEY,
  PREVIEW_UPSTREAM_PROXY_CONFIG_STORAGE_KEY,
  PREVIEW_UPSTREAM_TIMEOUTS_STORAGE_KEY,
} from "./appDefaults";
import {
  CANONICAL_PANEL_STORAGE_PREFIX,
  LEGACY_STORAGE_KEYS,
  normalizePanelAutoSaveId,
  PANEL_AUTOSAVE_IDS,
  readStorageItemWithFallback,
  readStorageJsonWithFallback,
  removeCanonicalAndLegacyStorage,
  RESIZABLE_PANEL_PREFIX,
  STORAGE_KEYS,
  writeCanonicalStorageItem,
} from "./storageKeys";
import {
  clearPersistedPanelLayouts,
  readPersistedPanelLayouts,
  SAFE_PANEL_STORAGE,
  useUiStore,
  writePersistedPanelLayouts,
} from "../stores/uiStore";

const CANONICAL_KEY_RE = /^fluxproxy\.[a-zA-Z0-9]+\.[a-zA-Z0-9]+\.v1$/;
const PREVIEW_KEY_RE = /^fluxproxy\.preview\.[a-zA-Z0-9]+\.v1$/;

describe("localStorage ADR-12 schema & lazy migration fallback", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("enforces canonical fluxproxy.<domain>.<key>.v1 across all persistent and preview keys", () => {
    for (const [name, key] of Object.entries(STORAGE_KEYS)) {
      expect(key, `STORAGE_KEYS.${name}`).toMatch(CANONICAL_KEY_RE);
    }
    for (const [name, panelId] of Object.entries(PANEL_AUTOSAVE_IDS)) {
      expect(panelId, `PANEL_AUTOSAVE_IDS.${name}`).toMatch(CANONICAL_KEY_RE);
    }

    const previewKeys = [
      PREVIEW_SQLITE_ARCHIVE_STORAGE_KEY,
      PREVIEW_SQLITE_COUNT_STORAGE_KEY,
      PREVIEW_CLEAR_DB_ON_EXIT_STORAGE_KEY,
      PREVIEW_SANITIZATION_OPTIONS_STORAGE_KEY,
      PREVIEW_CLIENT_CERTS_STORAGE_KEY,
      PREVIEW_PYTHON_SCRIPT_STORAGE_KEY,
      PREVIEW_HOST_REMAP_RULES_STORAGE_KEY,
      PREVIEW_THROTTLE_CONFIG_STORAGE_KEY,
      PREVIEW_UPSTREAM_PROXY_CONFIG_STORAGE_KEY,
      PREVIEW_UPSTREAM_TIMEOUTS_STORAGE_KEY,
    ];
    for (const key of previewKeys) {
      expect(key).toMatch(PREVIEW_KEY_RE);
      expect(LEGACY_STORAGE_KEYS[key]).toBeUndefined();
    }
  });

  it("reads legacy desktop keys as one-way lazy fallback and prefers canonical when both exist", () => {
    window.localStorage.setItem("fluxproxy.proxyPort.v1", "9091");
    expect(readStorageItemWithFallback(STORAGE_KEYS.proxyPort)).toBe("9091");

    writeCanonicalStorageItem(STORAGE_KEYS.proxyPort, "9099");
    expect(readStorageItemWithFallback(STORAGE_KEYS.proxyPort)).toBe("9099");
    // Lazy migration never modifies or deletes old key during reads
    expect(window.localStorage.getItem("fluxproxy.proxyPort.v1")).toBe("9091");

    window.localStorage.setItem(
      "fluxproxy-throttle-config-v1",
      JSON.stringify({ enabled: true, preset: "3g" })
    );
    expect(
      readStorageJsonWithFallback(STORAGE_KEYS.proxyThrottleConfig, null)
    ).toEqual({ enabled: true, preset: "3g" });

    removeCanonicalAndLegacyStorage(STORAGE_KEYS.proxyPort);
    expect(window.localStorage.getItem(STORAGE_KEYS.proxyPort)).toBeNull();
    expect(window.localStorage.getItem("fluxproxy.proxyPort.v1")).toBeNull();
  });

  it("supports lazy read-fallback and canonical upgrade for panel layouts & theme StorageEvent", () => {
    const legacyScriptKey = `${RESIZABLE_PANEL_PREFIX}flux-scripts-editor-console-v1`;
    const canonicalScriptFullKey = `${CANONICAL_PANEL_STORAGE_PREFIX}scriptsSplit.v1`;
    window.localStorage.setItem(legacyScriptKey, '{"editor":{"layout":[66,34]}}');

    expect(SAFE_PANEL_STORAGE.getItem(canonicalScriptFullKey)).toBe(
      '{"editor":{"layout":[66,34]}}'
    );
    expect(readPersistedPanelLayouts()).toEqual({
      [PANEL_AUTOSAVE_IDS.scriptsSplit]: '{"editor":{"layout":[66,34]}}',
    });

    // Importing old profile with legacy autoSaveId maps cleanly to canonical key
    writePersistedPanelLayouts({
      "flux-composer-split-v1": '{"composer":{"layout":[50,50]}}',
    });
    expect(normalizePanelAutoSaveId("flux-composer-split-v1")).toBe(
      PANEL_AUTOSAVE_IDS.composerSplit
    );
    expect(
      window.localStorage.getItem(
        `${RESIZABLE_PANEL_PREFIX}${PANEL_AUTOSAVE_IDS.composerSplit}`
      )
    ).toBe('{"composer":{"layout":[50,50]}}');

    clearPersistedPanelLayouts();
    expect(window.localStorage.getItem(legacyScriptKey)).toBeNull();

    useUiStore.setState({ preference: "dark" });
    useUiStore.getState().applyThemeFromStorageEvent({
      key: STORAGE_KEYS.themeColorScheme,
      newValue: "light",
    } as StorageEvent);
    expect(useUiStore.getState().preference).toBe("light");
  });
});
