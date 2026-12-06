import type { ThemeBaseScheme, ThemeTokenKey } from "./themePresets";

export const FLUX_MONACO_THEME = "fluxproxy-active";

type MonacoThemeApplier = (
  baseScheme: ThemeBaseScheme,
  tokens: Record<ThemeTokenKey, string>
) => void;

let activeThemeApplier: MonacoThemeApplier | null = null;
let pendingThemeState: {
  baseScheme: ThemeBaseScheme;
  tokens: Record<ThemeTokenKey, string>;
} | null = null;
let monacoRuntimePromise: Promise<void> | null = null;

export function getMonacoThemeName(_resolvedTheme?: ThemeBaseScheme): string {
  return FLUX_MONACO_THEME;
}

export function registerMonacoThemeApplier(applier: MonacoThemeApplier): void {
  activeThemeApplier = applier;
  if (pendingThemeState) {
    applier(pendingThemeState.baseScheme, pendingThemeState.tokens);
  }
}

export function syncMonacoTheme(
  baseScheme: ThemeBaseScheme,
  tokens: Record<ThemeTokenKey, string>
): void {
  pendingThemeState = { baseScheme, tokens };
  if (activeThemeApplier) {
    activeThemeApplier(baseScheme, tokens);
  }
}

/**
 * Dynamically loads the heavy Monaco runtime (`monaco-editor`, language grammars,
 * web workers, and `@monaco-editor/react` loader config) on first editor open.
 */
export function loadMonacoRuntime(): Promise<void> {
  if (!monacoRuntimePromise) {
    monacoRuntimePromise = import("./monacoRuntime")
      .then(() => undefined)
      .catch((err) => {
        monacoRuntimePromise = null;
        throw err;
      });
  }
  return monacoRuntimePromise;
}
