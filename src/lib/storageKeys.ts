export const STORAGE_KEYS = {
  // Theme preferences
  themeColorScheme: "fluxproxy.theme.colorScheme.v1",
  themePreset: "fluxproxy.theme.preset.v1",
  themeCustomColors: "fluxproxy.theme.customColors.v1",

  // UI & Grid layout preferences
  uiLayout: "fluxproxy.ui.layout.v1",
  uiToolbarGroups: "fluxproxy.ui.toolbarGroups.v1",
  uiVisibleColumns: "fluxproxy.ui.visibleColumns.v1",
  uiColumnWidths: "fluxproxy.ui.columnWidths.v1",
  uiCodeGeneratorTarget: "fluxproxy.ui.codeGeneratorTarget.v1",

  // Traffic filter presets & rules
  filtersCustomPresets: "fluxproxy.filters.customPresets.v1",
  filtersActiveState: "fluxproxy.filters.activeState.v1",
  filtersBackendConfig: "fluxproxy.filters.backendConfig.v1",
  filtersDropNonMatching: "fluxproxy.filters.dropNonMatching.v1",

  // Proxy listener, routing & timeouts
  proxyPort: "fluxproxy.proxy.port.v1",
  proxyBindMode: "fluxproxy.proxy.bindMode.v1",
  proxySpecificBindIp: "fluxproxy.proxy.specificBindIp.v1",
  proxyAlsoBindLoopback: "fluxproxy.proxy.alsoBindLoopback.v1",
  proxyAllowRemote: "fluxproxy.proxy.allowRemote.v1",
  proxyAutoSystemProxy: "fluxproxy.proxy.autoSystemProxy.v1",
  proxyRetentionLimit: "fluxproxy.proxy.retentionLimit.v1",
  proxyFollowTail: "fluxproxy.proxy.followTail.v1",
  proxyClearDbOnExit: "fluxproxy.proxy.clearDbOnExit.v1",
  proxyHostRemapRules: "fluxproxy.proxy.hostRemapRules.v1",
  proxyThrottleConfig: "fluxproxy.proxy.throttleConfig.v1",
  proxyUpstreamProxy: "fluxproxy.proxy.upstreamProxy.v1",
  proxyUpstreamTimeouts: "fluxproxy.proxy.upstreamTimeouts.v1",

  // Automation rules & scripting
  rulesAutoResponder: "fluxproxy.rules.autoResponder.v1",
  rulesBreakpoints: "fluxproxy.rules.breakpoints.v1",
  scriptingPython: "fluxproxy.scripting.python.v1",

  // Export options
  exportSanitization: "fluxproxy.export.sanitization.v1",
} as const;

export const PANEL_AUTOSAVE_IDS = {
  bottomInner: "fluxproxy.panel.bottomInner.v1",
  right: "fluxproxy.panel.right.v1",
  inspectorSplit: "fluxproxy.panel.inspectorSplit.v1",
  composerSplit: "fluxproxy.panel.composerSplit.v1",
  scriptsSplit: "fluxproxy.panel.scriptsSplit.v1",
} as const;

export const RESIZABLE_PANEL_PREFIX = "react-resizable-panels:";
export const CANONICAL_PANEL_STORAGE_PREFIX = `${RESIZABLE_PANEL_PREFIX}fluxproxy.panel.`;
export const LEGACY_PANEL_STORAGE_PREFIX = `${RESIZABLE_PANEL_PREFIX}flux-`;

export const LEGACY_PANEL_AUTOSAVE_IDS: Record<string, readonly string[]> = {
  [PANEL_AUTOSAVE_IDS.bottomInner]: ["flux-layout-bottom-inner-v1"],
  [PANEL_AUTOSAVE_IDS.right]: ["flux-layout-right-v1"],
  [PANEL_AUTOSAVE_IDS.inspectorSplit]: ["flux-inspector-split-v1"],
  [PANEL_AUTOSAVE_IDS.composerSplit]: ["flux-composer-split-v1"],
  [PANEL_AUTOSAVE_IDS.scriptsSplit]: ["flux-scripts-editor-console-v1"],
};

const LEGACY_TO_CANONICAL_PANEL_ID = new Map<string, string>();
for (const [canonicalId, legacyIds] of Object.entries(LEGACY_PANEL_AUTOSAVE_IDS)) {
  for (const legacyId of legacyIds) {
    LEGACY_TO_CANONICAL_PANEL_ID.set(legacyId, canonicalId);
  }
}

export function normalizePanelAutoSaveId(rawAutoSaveId: string): string | null {
  const stripped = rawAutoSaveId.startsWith(RESIZABLE_PANEL_PREFIX)
    ? rawAutoSaveId.slice(RESIZABLE_PANEL_PREFIX.length)
    : rawAutoSaveId;
  if (
    (Object.values(PANEL_AUTOSAVE_IDS) as readonly string[]).includes(stripped) ||
    stripped.startsWith("fluxproxy.panel.")
  ) {
    return stripped;
  }
  return LEGACY_TO_CANONICAL_PANEL_ID.get(stripped) ?? null;
}

export const LEGACY_STORAGE_KEYS: Readonly<Record<string, readonly string[]>> = {
  [STORAGE_KEYS.themeColorScheme]: ["fluxproxy-color-scheme"],
  [STORAGE_KEYS.themePreset]: ["fluxproxy.themePreset.v1"],
  [STORAGE_KEYS.themeCustomColors]: ["fluxproxy.customColorOverrides.v1"],
  [STORAGE_KEYS.uiLayout]: ["fluxproxy.uiLayout.v1"],
  [STORAGE_KEYS.uiToolbarGroups]: ["fluxproxy.toolbarGroups.v1"],
  [STORAGE_KEYS.uiVisibleColumns]: ["fluxproxy.visibleColumns.v1"],
  [STORAGE_KEYS.uiColumnWidths]: ["fluxproxy.columnWidths.v1"],
  [STORAGE_KEYS.uiCodeGeneratorTarget]: ["fluxproxy.codeGenerator.target"],
  [STORAGE_KEYS.filtersCustomPresets]: ["fluxproxy.customFilterPresets.v1"],
  [STORAGE_KEYS.filtersActiveState]: ["fluxproxy.activeFilterState.v1"],
  [STORAGE_KEYS.filtersBackendConfig]: ["fluxproxy.backendFilterConfig.v1"],
  [STORAGE_KEYS.filtersDropNonMatching]: ["fluxproxy.dropNonMatching.v1"],
  [STORAGE_KEYS.proxyPort]: ["fluxproxy.proxyPort.v1"],
  [STORAGE_KEYS.proxyBindMode]: ["fluxproxy.bindMode.v1"],
  [STORAGE_KEYS.proxySpecificBindIp]: ["fluxproxy.specificBindIp.v1"],
  [STORAGE_KEYS.proxyAlsoBindLoopback]: ["fluxproxy.alsoBindLoopback.v1"],
  [STORAGE_KEYS.proxyAllowRemote]: ["fluxproxy.allowRemote.v1"],
  [STORAGE_KEYS.proxyAutoSystemProxy]: ["fluxproxy.autoSystemProxy.v1"],
  [STORAGE_KEYS.proxyRetentionLimit]: ["fluxproxy.sessionRetentionLimit.v1"],
  [STORAGE_KEYS.proxyFollowTail]: ["fluxproxy.followTail.v1"],
  [STORAGE_KEYS.proxyClearDbOnExit]: ["fluxproxy.clearDbOnExit.v1"],
  [STORAGE_KEYS.proxyHostRemapRules]: ["fluxproxy-host-remap-rules-v1"],
  [STORAGE_KEYS.proxyThrottleConfig]: ["fluxproxy-throttle-config-v1"],
  [STORAGE_KEYS.proxyUpstreamProxy]: ["fluxproxy-upstream-proxy-config-v1"],
  [STORAGE_KEYS.proxyUpstreamTimeouts]: ["fluxproxy-upstream-timeouts-v1"],
  [STORAGE_KEYS.rulesAutoResponder]: ["fluxproxy.autoResponder.v1"],
  [STORAGE_KEYS.rulesBreakpoints]: ["fluxproxy.breakpointConfig.v1"],
  [STORAGE_KEYS.scriptingPython]: ["fluxproxy.pythonScript.v1"],
  [STORAGE_KEYS.exportSanitization]: ["fluxproxy.sanitizationOptions.v1"],
};

export function isMatchingStorageKey(
  eventKey: string | null | undefined,
  canonicalKey: string
): boolean {
  if (!eventKey) return false;
  if (eventKey === canonicalKey) return true;
  const legacyKeys = LEGACY_STORAGE_KEYS[canonicalKey];
  return Boolean(legacyKeys && legacyKeys.includes(eventKey));
}

export function readStorageItemWithFallback(canonicalKey: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const primary = window.localStorage.getItem(canonicalKey);
    if (primary !== null) return primary;
    const legacyKeys = LEGACY_STORAGE_KEYS[canonicalKey];
    if (legacyKeys) {
      for (const legacyKey of legacyKeys) {
        const legacyVal = window.localStorage.getItem(legacyKey);
        if (legacyVal !== null) return legacyVal;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function hasStorageKeyWithFallback(canonicalKey: string): boolean {
  return readStorageItemWithFallback(canonicalKey) !== null;
}

export function readStorageJsonWithFallback<T>(
  canonicalKey: string,
  fallback: T
): T {
  const raw = readStorageItemWithFallback(canonicalKey);
  if (raw === null || raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeCanonicalStorageItem(
  canonicalKey: string,
  value: string
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(canonicalKey, value);
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function writeCanonicalStorageJson(
  canonicalKey: string,
  value: unknown
): void {
  writeCanonicalStorageItem(canonicalKey, JSON.stringify(value));
}

export function removeCanonicalAndLegacyStorage(canonicalKey: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(canonicalKey);
    const legacyKeys = LEGACY_STORAGE_KEYS[canonicalKey];
    if (legacyKeys) {
      for (const legacyKey of legacyKeys) {
        window.localStorage.removeItem(legacyKey);
      }
    }
  } catch {
    // ignore storage errors
  }
}
