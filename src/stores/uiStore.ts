import { create } from "zustand";
import type { PanelGroupStorage } from "react-resizable-panels";
import { syncMonacoTheme } from "../lib/monaco";
import {
  CANONICAL_PANEL_STORAGE_PREFIX,
  isMatchingStorageKey,
  LEGACY_PANEL_AUTOSAVE_IDS,
  LEGACY_PANEL_STORAGE_PREFIX,
  normalizePanelAutoSaveId,
  PANEL_AUTOSAVE_IDS,
  readStorageItemWithFallback,
  readStorageJsonWithFallback,
  removeCanonicalAndLegacyStorage,
  RESIZABLE_PANEL_PREFIX,
  STORAGE_KEYS,
  writeCanonicalStorageItem,
  writeCanonicalStorageJson,
} from "../lib/storageKeys";
import {
  ALL_MANAGED_CSS_VARIABLES,
  ALL_THEME_TOKEN_KEYS,
  STATUS_FG_TO_BG_MAP,
  THEME_PRESETS_BY_ID,
  isThemePresetId,
  normalizeHexColor,
  resolveEffectiveThemeTokens,
  sanitizeCustomColorOverrides,
  type CustomColorOverrides,
  type StatusBgTokenKey,
  type StatusFgTokenKey,
  type ThemePreference,
  type ThemePresetId,
  type ThemeTokenKey,
} from "../lib/themePresets";
import type {
  ActiveNavSection,
  ColumnId,
  InspectorDockPosition,
  InspectorSplitDirection,
  ToolbarGroupId,
  UiLayoutPreferences,
} from "../types/proxy";
import type { FluxUserSettingsProfile } from "../types/settings";

export type {
  CustomColorOverrides,
  InspectorSplitDirection,
  StatusFgTokenKey,
  ThemePreference,
  ThemePresetId,
  ThemeTokenKey,
};

export const THEME_PREFERENCE_STORAGE_KEY = STORAGE_KEYS.themeColorScheme;
export const THEME_PRESET_STORAGE_KEY = STORAGE_KEYS.themePreset;
export const CUSTOM_COLOR_OVERRIDES_STORAGE_KEY =
  STORAGE_KEYS.themeCustomColors;

export const FLUX_PANEL_AUTOSAVE_IDS = PANEL_AUTOSAVE_IDS;

export const FLUX_PANEL_STORAGE_PREFIX = CANONICAL_PANEL_STORAGE_PREFIX;
export const FLUX_PANEL_LAYOUT_RESET_EVENT = "fluxproxy:panel-layout-reset";

export const LS_LAYOUT_KEY = STORAGE_KEYS.uiLayout;
export const LS_TOOLBAR_GROUPS_KEY = STORAGE_KEYS.uiToolbarGroups;
export const LS_VISIBLE_COLUMNS_KEY = STORAGE_KEYS.uiVisibleColumns;
export const LS_COLUMN_WIDTHS_KEY = STORAGE_KEYS.uiColumnWidths;

/**
 * Prevents a collapsed `[100, 0]` inspector layout saved during drag-to-collapse
 * from immediately re-collapsing the inspector panel when it is re-mounted on Expand.
 */
export function sanitizeInspectorPanelStorageJson(
  storageKey: string,
  rawJson: string
): string {
  const isInspectorGroup =
    storageKey.endsWith(FLUX_PANEL_AUTOSAVE_IDS.bottomInner) ||
    storageKey.endsWith(FLUX_PANEL_AUTOSAVE_IDS.right);
  if (!isInspectorGroup) return rawJson;

  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return rawJson;
    }

    const record = parsed as Record<
      string,
      {
        expandToSizes?: Record<string, unknown>;
        layout?: unknown;
      }
    >;
    let mutated = false;

    for (const [panelKey, entry] of Object.entries(record)) {
      if (!entry || typeof entry !== "object") continue;
      const parts = panelKey.split(",");
      const matchedId = parts.includes("session-inspector-bottom")
        ? "session-inspector-bottom"
        : parts.includes("session-inspector-right")
          ? "session-inspector-right"
          : null;
      if (!matchedId) continue;

      if (
        Array.isArray(entry.layout) &&
        entry.layout.length === 2 &&
        typeof entry.layout[1] === "number" &&
        entry.layout[1] <= 0.5
      ) {
        const fallbackSize =
          matchedId === "session-inspector-bottom" ? 46 : 44;
        const savedExpand = entry.expandToSizes?.[matchedId];
        const restored =
          typeof savedExpand === "number" &&
          Number.isFinite(savedExpand) &&
          savedExpand >= 20 &&
          savedExpand <= 78
            ? savedExpand
            : fallbackSize;

        entry.layout = [
          Number((100 - restored).toFixed(2)),
          Number(restored.toFixed(2)),
        ];
        mutated = true;
      }
    }

    return mutated ? JSON.stringify(record) : rawJson;
  } catch {
    return rawJson;
  }
}

export const SAFE_PANEL_STORAGE: PanelGroupStorage = {
  getItem(name: string): string | null {
    if (typeof window === "undefined") return null;
    try {
      let raw = window.localStorage.getItem(name);
      if (raw === null) {
        const autoSaveId = name.startsWith(RESIZABLE_PANEL_PREFIX)
          ? name.slice(RESIZABLE_PANEL_PREFIX.length)
          : name;
        const legacyIds = LEGACY_PANEL_AUTOSAVE_IDS[autoSaveId];
        if (legacyIds) {
          for (const legacyId of legacyIds) {
            const legacyRaw = window.localStorage.getItem(
              `${RESIZABLE_PANEL_PREFIX}${legacyId}`
            );
            if (legacyRaw !== null) {
              raw = legacyRaw;
              break;
            }
          }
        }
      }
      if (raw === null) return null;
      return sanitizeInspectorPanelStorageJson(name, raw);
    } catch {
      return null;
    }
  },
  setItem(name: string, value: string): void {
    if (typeof window === "undefined") return;
    try {
      const sanitized = sanitizeInspectorPanelStorageJson(name, value);
      window.localStorage.setItem(name, sanitized);
    } catch {
      // ignore storage quota / privacy mode errors
    }
  },
};

export function resolveInspectorSplitDirection(
  splitDirection: InspectorSplitDirection,
  inspectorPosition: InspectorDockPosition
): "horizontal" | "vertical" {
  if (splitDirection === "horizontal" || splitDirection === "vertical") {
    return splitDirection;
  }
  return inspectorPosition === "bottom" ? "horizontal" : "vertical";
}

export function clearPersistedPanelLayouts(): void {
  if (typeof window === "undefined") return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (
        k &&
        (k.startsWith(CANONICAL_PANEL_STORAGE_PREFIX) ||
          k.startsWith(LEGACY_PANEL_STORAGE_PREFIX))
      ) {
        keysToRemove.push(k);
      }
    }
    for (const autoSaveId of Object.values(FLUX_PANEL_AUTOSAVE_IDS)) {
      const fullKey = `${RESIZABLE_PANEL_PREFIX}${autoSaveId}`;
      if (!keysToRemove.includes(fullKey)) {
        keysToRemove.push(fullKey);
      }
      const legacyIds = LEGACY_PANEL_AUTOSAVE_IDS[autoSaveId];
      if (legacyIds) {
        for (const legacyId of legacyIds) {
          const legacyFullKey = `${RESIZABLE_PANEL_PREFIX}${legacyId}`;
          if (!keysToRemove.includes(legacyFullKey)) {
            keysToRemove.push(legacyFullKey);
          }
        }
      }
    }
    for (const key of keysToRemove) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // ignore storage errors
  }
}

export function readPersistedPanelLayouts(): Record<string, string> {
  if (typeof window === "undefined") return {};
  const result: Record<string, string> = {};
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(CANONICAL_PANEL_STORAGE_PREFIX)) continue;
      const val = window.localStorage.getItem(key);
      if (typeof val === "string") {
        const autoSaveId = key.slice(RESIZABLE_PANEL_PREFIX.length);
        result[autoSaveId] = val;
      }
    }
    for (const [canonicalId, legacyIds] of Object.entries(
      LEGACY_PANEL_AUTOSAVE_IDS
    )) {
      if (canonicalId in result) continue;
      for (const legacyId of legacyIds) {
        const val = window.localStorage.getItem(
          `${RESIZABLE_PANEL_PREFIX}${legacyId}`
        );
        if (typeof val === "string") {
          result[canonicalId] = val;
          break;
        }
      }
    }
  } catch {
    return {};
  }
  return result;
}

export function writePersistedPanelLayouts(
  layouts?: Record<string, string>
): void {
  if (typeof window === "undefined" || !layouts) return;
  clearPersistedPanelLayouts();
  try {
    for (const [rawKey, rawVal] of Object.entries(layouts)) {
      if (typeof rawVal !== "string") continue;
      const canonicalId = normalizePanelAutoSaveId(rawKey);
      if (!canonicalId) continue;
      const fullKey = `${RESIZABLE_PANEL_PREFIX}${canonicalId}`;
      window.localStorage.setItem(fullKey, rawVal);
    }
  } catch {
    // ignore storage quota errors
  }
}

export interface ColumnDefinition {
  id: ColumnId;
  label: string;
  defaultWidth: number;
  minWidth: number;
  maxAutoFitWidth: number;
  align?: "left" | "right";
  defaultVisible?: boolean;
}

export const TRAFFIC_COLUMNS: ColumnDefinition[] = [
  { id: "id", label: "#", defaultWidth: 56, minWidth: 44, maxAutoFitWidth: 110 },
  {
    id: "status",
    label: "Status",
    defaultWidth: 66,
    minWidth: 54,
    maxAutoFitWidth: 110,
  },
  {
    id: "method",
    label: "Method",
    defaultWidth: 68,
    minWidth: 54,
    maxAutoFitWidth: 110,
  },
  {
    id: "protocol",
    label: "Protocol",
    defaultWidth: 80,
    minWidth: 58,
    maxAutoFitWidth: 130,
  },
  {
    id: "host",
    label: "Host",
    defaultWidth: 164,
    minWidth: 84,
    maxAutoFitWidth: 340,
  },
  {
    id: "url",
    label: "URL",
    defaultWidth: 320,
    minWidth: 120,
    maxAutoFitWidth: 620,
  },
  {
    id: "process",
    label: "Process / IP",
    defaultWidth: 132,
    minWidth: 74,
    maxAutoFitWidth: 260,
  },
  {
    id: "size",
    label: "Size",
    defaultWidth: 78,
    minWidth: 60,
    maxAutoFitWidth: 130,
    align: "right",
  },
  {
    id: "time",
    label: "Time",
    defaultWidth: 80,
    minWidth: 60,
    maxAutoFitWidth: 140,
    align: "right",
  },
  {
    id: "ttfb",
    label: "TTFB",
    defaultWidth: 74,
    minWidth: 56,
    maxAutoFitWidth: 120,
    align: "right",
    defaultVisible: false,
  },
  {
    id: "serverIp",
    label: "Server IP",
    defaultWidth: 128,
    minWidth: 84,
    maxAutoFitWidth: 260,
    defaultVisible: false,
  },
  {
    id: "comment",
    label: "Comment",
    defaultWidth: 168,
    minWidth: 80,
    maxAutoFitWidth: 380,
  },
];

export const COLUMN_MIN_WIDTHS: Record<ColumnId, number> = TRAFFIC_COLUMNS.reduce(
  (acc, col) => {
    acc[col.id] = col.minWidth;
    return acc;
  },
  {} as Record<ColumnId, number>
);

export const DEFAULT_COLUMN_WIDTHS: Record<ColumnId, number> =
  TRAFFIC_COLUMNS.reduce(
    (acc, col) => {
      acc[col.id] = col.defaultWidth;
      return acc;
    },
    {} as Record<ColumnId, number>
  );

export const DEFAULT_VISIBLE_COLUMNS: Record<ColumnId, boolean> =
  TRAFFIC_COLUMNS.reduce(
    (acc, col) => {
      acc[col.id] = col.defaultVisible ?? true;
      return acc;
    },
    {} as Record<ColumnId, boolean>
  );

export interface ToolbarGroupDefinition {
  id: ToolbarGroupId;
  label: string;
  description: string;
}

export const TOOLBAR_GROUP_DEFINITIONS: ToolbarGroupDefinition[] = [
  {
    id: "capture",
    label: "Capture & Stream",
    description: "Capture On/Off (F12), Clear (Ctrl+X), Follow Tail",
  },
  {
    id: "quickFilter",
    label: "Quick Filter Bar",
    description: "Search (Ctrl+F), RegExp toggle, Filter Matrix",
  },
  {
    id: "layout",
    label: "Layout & Columns",
    description: "Sidebar, Column Picker",
  },
  {
    id: "proxyMode",
    label: "System Proxy & MITM",
    description: "OS System Proxy & Selective TLS MITM switcher",
  },
  {
    id: "breakpoints",
    label: "Breakpoints",
    description: "Break Before Request (F11) / After Response (Alt+F11)",
  },
  {
    id: "categories",
    label: "Category Filter Pills",
    description: "Quick tabs: All, JSON, SSE, 4xx/5xx, Marked",
  },
  {
    id: "utilities",
    label: "Quick Utilities",
    description: "Disable Caching (No-Cache)",
  },
];

export const DEFAULT_TOOLBAR_GROUPS: Record<ToolbarGroupId, boolean> = {
  capture: true,
  quickFilter: true,
  layout: true,
  proxyMode: false,
  breakpoints: false,
  categories: false,
  utilities: false,
};

export const DEFAULT_LAYOUT_PREFS: UiLayoutPreferences = {
  compactToolbar: false,
  sidebarCollapsed: false,
  inspectorCollapsed: false,
  inspectorPosition: "bottom",
  inspectorSplitDirection: "auto",
};

export function sanitizeSplitDirection(val: unknown): InspectorSplitDirection {
  return val === "horizontal" || val === "vertical" || val === "auto"
    ? val
    : "auto";
}

function loadJson<T>(key: string, fallback: T): T {
  return readStorageJsonWithFallback(key, fallback);
}

export function getSystemIsDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return true;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function readInitialPreference(): ThemePreference {
  const val = readStorageItemWithFallback(THEME_PREFERENCE_STORAGE_KEY);
  if (val === "dark" || val === "light" || val === "system") return val;
  return "dark";
}

export function readInitialThemePreset(
  initialPref: ThemePreference,
  systemDark: boolean
): ThemePresetId {
  const raw = readStorageItemWithFallback(THEME_PRESET_STORAGE_KEY);
  if (isThemePresetId(raw)) return raw;
  if (initialPref === "light") return "default-light";
  if (initialPref === "system") {
    return systemDark ? "default-dark" : "default-light";
  }
  return "default-dark";
}

export function readInitialCustomColorOverrides(): CustomColorOverrides {
  const raw = readStorageJsonWithFallback<unknown>(
    CUSTOM_COLOR_OVERRIDES_STORAGE_KEY,
    null
  );
  if (!raw || typeof raw !== "object") return {};
  return sanitizeCustomColorOverrides(raw);
}

function readInitialLayout(): UiLayoutPreferences {
  const saved = loadJson<Partial<UiLayoutPreferences>>(LS_LAYOUT_KEY, {});
  return {
    compactToolbar: Boolean(saved.compactToolbar ?? false),
    sidebarCollapsed: Boolean(saved.sidebarCollapsed ?? false),
    inspectorCollapsed: Boolean(saved.inspectorCollapsed ?? false),
    inspectorPosition: saved.inspectorPosition === "right" ? "right" : "bottom",
    inspectorSplitDirection: sanitizeSplitDirection(
      saved.inspectorSplitDirection
    ),
  };
}

function readInitialToolbarGroups(): Record<ToolbarGroupId, boolean> {
  const saved = loadJson<Partial<Record<ToolbarGroupId, boolean>>>(
    LS_TOOLBAR_GROUPS_KEY,
    {}
  );
  return {
    ...DEFAULT_TOOLBAR_GROUPS,
    ...saved,
  };
}

function readInitialVisibleColumns(): Record<ColumnId, boolean> {
  const saved = loadJson<Partial<Record<ColumnId, boolean>>>(
    LS_VISIBLE_COLUMNS_KEY,
    {}
  );
  const merged: Record<ColumnId, boolean> = {
    ...DEFAULT_VISIBLE_COLUMNS,
    ...saved,
  };
  if (!Object.values(merged).some(Boolean)) {
    merged.id = true;
    merged.url = true;
  }
  return merged;
}

function readInitialColumnWidths(): Record<ColumnId, number> {
  const saved = loadJson<Partial<Record<ColumnId, number>>>(
    LS_COLUMN_WIDTHS_KEY,
    {}
  );
  const merged = { ...DEFAULT_COLUMN_WIDTHS };
  for (const col of TRAFFIC_COLUMNS) {
    const val = saved[col.id];
    if (typeof val === "number" && Number.isFinite(val)) {
      merged[col.id] = Math.max(col.minWidth, Math.round(val));
    }
  }
  return merged;
}

function persistJson(key: string, value: unknown): void {
  writeCanonicalStorageJson(key, value);
}

function persistPreference(next: ThemePreference): void {
  writeCanonicalStorageItem(THEME_PREFERENCE_STORAGE_KEY, next);
}

function persistThemePreset(next: ThemePresetId): void {
  writeCanonicalStorageItem(THEME_PRESET_STORAGE_KEY, next);
}

function persistCustomOverrides(next: CustomColorOverrides): void {
  if (Object.keys(next).length === 0) {
    removeCanonicalAndLegacyStorage(CUSTOM_COLOR_OVERRIDES_STORAGE_KEY);
  } else {
    writeCanonicalStorageJson(CUSTOM_COLOR_OVERRIDES_STORAGE_KEY, next);
  }
}

function syncMetaColorScheme(content: "dark" | "light" | "light dark") {
  if (typeof document === "undefined") return;
  const meta = document.querySelector<HTMLMetaElement>(
    'meta[name="color-scheme"]'
  );
  if (meta) {
    meta.content = content;
  }
}

export function applyThemeToDocument(
  preference: ThemePreference,
  themePreset: ThemePresetId,
  overrides: CustomColorOverrides,
  systemDark: boolean
) {
  const resolved = resolveEffectiveThemeTokens(
    themePreset,
    overrides,
    systemDark,
    preference
  );

  if (typeof document !== "undefined") {
    const rootStyle = document.documentElement.style;
    if (resolved.isDefaultBaseline) {
      for (const cssVar of ALL_MANAGED_CSS_VARIABLES) {
        rootStyle.removeProperty(cssVar);
      }
      syncMetaColorScheme(
        preference === "system" ? "light dark" : resolved.baseScheme
      );
    } else {
      syncMetaColorScheme(resolved.baseScheme);
      for (const key of ALL_THEME_TOKEN_KEYS) {
        rootStyle.setProperty(key, resolved.tokens[key]);
      }
      for (const bgKey of Object.values(
        STATUS_FG_TO_BG_MAP
      ) as StatusBgTokenKey[]) {
        rootStyle.setProperty(bgKey, resolved.statusBgTokens[bgKey]);
      }
    }
  }

  syncMonacoTheme(resolved.baseScheme, resolved.tokens);
  return resolved;
}

type Updater<T> = T | ((prev: T) => T);

function resolveUpdater<T>(updater: Updater<T>, prev: T): T {
  return typeof updater === "function"
    ? (updater as (p: T) => T)(prev)
    : updater;
}

export interface UiStoreState {
  // Theme state
  systemDark: boolean;
  preference: ThemePreference;
  themePreset: ThemePresetId;
  customColorOverrides: CustomColorOverrides;

  // Layout & Table state
  layout: UiLayoutPreferences;
  toolbarGroups: Record<ToolbarGroupId, boolean>;
  visibleColumns: Record<ColumnId, boolean>;
  columnWidths: Record<ColumnId, number>;

  // App shell view state
  activeSection: ActiveNavSection;

  // Theme actions
  syncThemeFromLocalStorage: () => void;
  setSystemDark: (systemDark: boolean) => void;
  setTheme: (next: ThemePreference) => void;
  setThemePreset: (nextPreset: ThemePresetId) => void;
  setCustomColorOverride: (token: ThemeTokenKey, hexValue: string) => void;
  resetCustomColorOverride: (token: ThemeTokenKey) => void;
  resetCustomColorOverrides: () => void;
  applyThemeFromStorageEvent: (e: StorageEvent) => void;
  applyThemeFromSettingsProfile: (profile: FluxUserSettingsProfile) => void;

  // UI preference actions
  syncUiFromLocalStorage: () => void;
  setLayout: (updater: Updater<UiLayoutPreferences>) => void;
  setToolbarGroups: (updater: Updater<Record<ToolbarGroupId, boolean>>) => void;
  setVisibleColumns: (updater: Updater<Record<ColumnId, boolean>>) => void;
  setColumnWidthsState: (updater: Updater<Record<ColumnId, number>>) => void;
  applyUiFromSettingsProfile: (profile: FluxUserSettingsProfile) => void;
  setCompactToolbar: (compact: boolean) => void;
  toggleCompactToolbar: () => void;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleInspector: () => void;
  setInspectorCollapsed: (collapsed: boolean) => void;
  setInspectorPosition: (pos: InspectorDockPosition) => void;
  setInspectorSplitDirection: (dir: InspectorSplitDirection) => void;
  toggleInspectorSplitDirection: () => void;
  resetPanelLayouts: () => void;
  toggleToolbarGroup: (groupId: ToolbarGroupId) => void;
  setToolbarGroupVisible: (groupId: ToolbarGroupId, visible: boolean) => void;
  resetToolbarGroups: () => void;
  toggleColumnVisibility: (colId: ColumnId) => void;
  setColumnWidth: (colId: ColumnId, width: number) => void;
  setColumnWidths: (widths: Updater<Record<ColumnId, number>>) => void;
  resetColumns: () => void;
  resetAllUiPreferences: () => void;

  // Shell actions
  setActiveSection: (updater: Updater<ActiveNavSection>) => void;
}

const initialSystemDark = getSystemIsDark();
const initialPreference = readInitialPreference();

export const useUiStore = create<UiStoreState>((set, get) => ({
  systemDark: initialSystemDark,
  preference: initialPreference,
  themePreset: readInitialThemePreset(initialPreference, initialSystemDark),
  customColorOverrides: readInitialCustomColorOverrides(),

  layout: readInitialLayout(),
  toolbarGroups: readInitialToolbarGroups(),
  visibleColumns: readInitialVisibleColumns(),
  columnWidths: readInitialColumnWidths(),

  activeSection: "traffic",

  syncThemeFromLocalStorage: () => {
    const sysDark = getSystemIsDark();
    const pref = readInitialPreference();
    const preset = readInitialThemePreset(pref, sysDark);
    const overrides = readInitialCustomColorOverrides();
    set({
      systemDark: sysDark,
      preference: pref,
      themePreset: preset,
      customColorOverrides: overrides,
    });
  },

  setSystemDark: (systemDark) => set({ systemDark }),

  setTheme: (next) => {
    const { themePreset: prevPreset, systemDark } = get();
    persistPreference(next);
    const currentDef = THEME_PRESETS_BY_ID[prevPreset];
    let targetPreset = prevPreset;
    if (next === "dark" && currentDef.baseScheme !== "dark") {
      targetPreset = "default-dark";
    } else if (next === "light" && currentDef.baseScheme !== "light") {
      targetPreset = "default-light";
    } else if (
      next === "system" &&
      prevPreset !== "default-dark" &&
      prevPreset !== "default-light"
    ) {
      targetPreset = systemDark ? "default-dark" : "default-light";
    }
    if (targetPreset !== prevPreset) {
      persistThemePreset(targetPreset);
    }
    set({ preference: next, themePreset: targetPreset });
  },

  setThemePreset: (nextPreset) => {
    const def =
      THEME_PRESETS_BY_ID[nextPreset] ?? THEME_PRESETS_BY_ID["default-dark"];
    persistThemePreset(def.id);
    persistPreference(def.baseScheme);
    set({ themePreset: def.id, preference: def.baseScheme });
  },

  setCustomColorOverride: (token, hexValue) => {
    const normalized = normalizeHexColor(hexValue);
    if (!normalized) return;
    set((state) => {
      const next: CustomColorOverrides = {
        ...state.customColorOverrides,
        [token]: normalized,
      };
      persistCustomOverrides(next);
      return { customColorOverrides: next };
    });
  },

  resetCustomColorOverride: (token) => {
    set((state) => {
      if (!(token in state.customColorOverrides)) return state;
      const next = { ...state.customColorOverrides };
      delete next[token];
      persistCustomOverrides(next);
      return { customColorOverrides: next };
    });
  },

  resetCustomColorOverrides: () => {
    persistCustomOverrides({});
    set({ customColorOverrides: {} });
  },

  applyThemeFromStorageEvent: (e) => {
    if (isMatchingStorageKey(e.key, THEME_PREFERENCE_STORAGE_KEY)) {
      if (
        e.key !== THEME_PREFERENCE_STORAGE_KEY &&
        typeof window !== "undefined" &&
        window.localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY) !== null
      ) {
        return;
      }
      const nextPref: ThemePreference =
        e.newValue === "light" ||
        e.newValue === "dark" ||
        e.newValue === "system"
          ? e.newValue
          : "dark";
      set({ preference: nextPref });
    } else if (isMatchingStorageKey(e.key, THEME_PRESET_STORAGE_KEY)) {
      if (
        e.key !== THEME_PRESET_STORAGE_KEY &&
        typeof window !== "undefined" &&
        window.localStorage.getItem(THEME_PRESET_STORAGE_KEY) !== null
      ) {
        return;
      }
      set({
        themePreset: isThemePresetId(e.newValue) ? e.newValue : "default-dark",
      });
    } else if (
      isMatchingStorageKey(e.key, CUSTOM_COLOR_OVERRIDES_STORAGE_KEY)
    ) {
      if (
        e.key !== CUSTOM_COLOR_OVERRIDES_STORAGE_KEY &&
        typeof window !== "undefined" &&
        window.localStorage.getItem(CUSTOM_COLOR_OVERRIDES_STORAGE_KEY) !== null
      ) {
        return;
      }
      try {
        const parsed = e.newValue ? (JSON.parse(e.newValue) as unknown) : {};
        set({ customColorOverrides: sanitizeCustomColorOverrides(parsed) });
      } catch {
        set({ customColorOverrides: {} });
      }
    }
  },

  applyThemeFromSettingsProfile: (detail) => {
    if (!detail?.ui) return;
    const nextPref = detail.ui.theme;
    const updates: Partial<UiStoreState> = {
      customColorOverrides: sanitizeCustomColorOverrides(
        detail.ui.customColorOverrides
      ),
    };
    if (
      nextPref === "dark" ||
      nextPref === "light" ||
      nextPref === "system"
    ) {
      updates.preference = nextPref;
    }
    if (isThemePresetId(detail.ui.themePreset)) {
      updates.themePreset = detail.ui.themePreset;
    } else if (nextPref === "light") {
      updates.themePreset = "default-light";
    } else if (nextPref === "dark") {
      updates.themePreset = "default-dark";
    } else if (nextPref === "system") {
      updates.themePreset = getSystemIsDark()
        ? "default-dark"
        : "default-light";
    }
    set(updates);
  },

  syncUiFromLocalStorage: () => {
    set({
      layout: readInitialLayout(),
      toolbarGroups: readInitialToolbarGroups(),
      visibleColumns: readInitialVisibleColumns(),
      columnWidths: readInitialColumnWidths(),
    });
  },

  setLayout: (updater) => {
    set((state) => {
      const next = resolveUpdater(updater, state.layout);
      persistJson(LS_LAYOUT_KEY, next);
      return { layout: next };
    });
  },

  setToolbarGroups: (updater) => {
    set((state) => {
      const next = resolveUpdater(updater, state.toolbarGroups);
      persistJson(LS_TOOLBAR_GROUPS_KEY, next);
      return { toolbarGroups: next };
    });
  },

  setVisibleColumns: (updater) => {
    set((state) => {
      const next = resolveUpdater(updater, state.visibleColumns);
      persistJson(LS_VISIBLE_COLUMNS_KEY, next);
      return { visibleColumns: next };
    });
  },

  setColumnWidthsState: (updater) => {
    set((state) => {
      const next = resolveUpdater(updater, state.columnWidths);
      persistJson(LS_COLUMN_WIDTHS_KEY, next);
      return { columnWidths: next };
    });
  },

  applyUiFromSettingsProfile: (detail) => {
    if (!detail?.ui) return;
    const nextLayout: UiLayoutPreferences = {
      compactToolbar: Boolean(detail.ui.compactToolbar),
      sidebarCollapsed: Boolean(detail.ui.sidebarCollapsed),
      inspectorCollapsed: Boolean(detail.ui.inspectorCollapsed),
      inspectorPosition:
        detail.ui.inspectorPosition === "right" ? "right" : "bottom",
      inspectorSplitDirection: sanitizeSplitDirection(
        detail.ui.inspectorSplitDirection
      ),
    };
    const nextToolbarGroups: Record<ToolbarGroupId, boolean> = {
      ...DEFAULT_TOOLBAR_GROUPS,
      ...detail.ui.toolbarGroups,
    };
    const nextVisibleColumns: Record<ColumnId, boolean> = {
      ...DEFAULT_VISIBLE_COLUMNS,
      ...detail.ui.visibleColumns,
    };
    const nextColumnWidths: Record<ColumnId, number> = {
      ...DEFAULT_COLUMN_WIDTHS,
      ...detail.ui.columnWidths,
    };
    set({
      layout: nextLayout,
      toolbarGroups: nextToolbarGroups,
      visibleColumns: nextVisibleColumns,
      columnWidths: nextColumnWidths,
    });
  },

  setCompactToolbar: (compact) => {
    get().setLayout((prev) => ({ ...prev, compactToolbar: compact }));
  },

  toggleCompactToolbar: () => {
    get().setLayout((prev) => ({
      ...prev,
      compactToolbar: !prev.compactToolbar,
    }));
  },

  toggleSidebar: () => {
    get().setLayout((prev) => ({
      ...prev,
      sidebarCollapsed: !prev.sidebarCollapsed,
    }));
  },

  setSidebarCollapsed: (collapsed) => {
    get().setLayout((prev) => ({ ...prev, sidebarCollapsed: collapsed }));
  },

  toggleInspector: () => {
    get().setLayout((prev) => ({
      ...prev,
      inspectorCollapsed: !prev.inspectorCollapsed,
    }));
  },

  setInspectorCollapsed: (collapsed) => {
    get().setLayout((prev) => ({ ...prev, inspectorCollapsed: collapsed }));
  },

  setInspectorPosition: (pos) => {
    get().setLayout((prev) => ({
      ...prev,
      inspectorPosition: pos,
      inspectorCollapsed: false,
    }));
  },

  setInspectorSplitDirection: (dir) => {
    get().setLayout((prev) => ({
      ...prev,
      inspectorSplitDirection: sanitizeSplitDirection(dir),
    }));
  },

  toggleInspectorSplitDirection: () => {
    get().setLayout((prev) => {
      const currentResolved = resolveInspectorSplitDirection(
        prev.inspectorSplitDirection,
        prev.inspectorPosition
      );
      const nextDir: InspectorSplitDirection =
        currentResolved === "horizontal" ? "vertical" : "horizontal";
      return {
        ...prev,
        inspectorSplitDirection: nextDir,
      };
    });
  },

  resetPanelLayouts: () => {
    clearPersistedPanelLayouts();
    get().setLayout((prev) => ({
      ...prev,
      inspectorSplitDirection: "auto",
    }));
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(FLUX_PANEL_LAYOUT_RESET_EVENT));
      window.setTimeout(() => {
        clearPersistedPanelLayouts();
      }, 150);
    }
  },

  toggleToolbarGroup: (groupId) => {
    get().setToolbarGroups((prev) => ({
      ...prev,
      [groupId]: !prev[groupId],
    }));
  },

  setToolbarGroupVisible: (groupId, visible) => {
    get().setToolbarGroups((prev) => ({
      ...prev,
      [groupId]: visible,
    }));
  },

  resetToolbarGroups: () => {
    get().setToolbarGroups({ ...DEFAULT_TOOLBAR_GROUPS });
  },

  toggleColumnVisibility: (colId) => {
    get().setVisibleColumns((prev) => {
      const nextVal = !prev[colId];
      if (!nextVal) {
        const remainingCount = TRAFFIC_COLUMNS.filter(
          (c) => c.id !== colId && prev[c.id]
        ).length;
        if (remainingCount === 0) {
          return prev;
        }
      }
      return {
        ...prev,
        [colId]: nextVal,
      };
    });
  },

  setColumnWidth: (colId, width) => {
    const min = COLUMN_MIN_WIDTHS[colId] ?? 48;
    const clamped = Math.max(min, Math.round(width));
    get().setColumnWidthsState((prev) =>
      prev[colId] === clamped ? prev : { ...prev, [colId]: clamped }
    );
  },

  setColumnWidths: (widths) => {
    get().setColumnWidthsState(widths);
  },

  resetColumns: () => {
    get().setVisibleColumns({ ...DEFAULT_VISIBLE_COLUMNS });
    get().setColumnWidthsState({ ...DEFAULT_COLUMN_WIDTHS });
  },

  resetAllUiPreferences: () => {
    get().setLayout({ ...DEFAULT_LAYOUT_PREFS });
    get().setToolbarGroups({ ...DEFAULT_TOOLBAR_GROUPS });
    get().setVisibleColumns({ ...DEFAULT_VISIBLE_COLUMNS });
    get().setColumnWidthsState({ ...DEFAULT_COLUMN_WIDTHS });
    clearPersistedPanelLayouts();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(FLUX_PANEL_LAYOUT_RESET_EVENT));
      window.setTimeout(() => {
        clearPersistedPanelLayouts();
      }, 150);
    }
  },

  setActiveSection: (updater) => {
    set((state) => ({
      activeSection: resolveUpdater(updater, state.activeSection),
    }));
  },
}));
