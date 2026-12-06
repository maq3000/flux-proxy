import * as monaco from "monaco-editor/editor/editor.api.js";
import type * as Monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";

// Core editor & diff editor contributions + singleton services (matches internal/common/workers.js
// pulled by jsonMode so no editor contribution or singleton like ICodeLensCache registers lazily
// after StandaloneServices initialization, while keeping ts/css/html language workers excluded)
import "monaco-editor/internal/common/workers.js";
import "monaco-editor/features/find/register.js";

// Language syntax definitions needed by Traffic Inspector, Code Snippets, Scripting & Diff
import "monaco-editor/languages/definitions/csharp/register.js";
import "monaco-editor/languages/definitions/css/register.js";
import "monaco-editor/languages/definitions/dart/register.js";
import "monaco-editor/languages/definitions/go/register.js";
import "monaco-editor/languages/definitions/graphql/register.js";
import "monaco-editor/languages/definitions/html/register.js";
import "monaco-editor/languages/definitions/ini/register.js";
import "monaco-editor/languages/definitions/java/register.js";
import "monaco-editor/languages/definitions/javascript/register.js";
import "monaco-editor/languages/definitions/kotlin/register.js";
import "monaco-editor/languages/definitions/less/register.js";
import "monaco-editor/languages/definitions/markdown/register.js";
import "monaco-editor/languages/definitions/php/register.js";
import "monaco-editor/languages/definitions/powershell/register.js";
import "monaco-editor/languages/definitions/protobuf/register.js";
import "monaco-editor/languages/definitions/python/register.js";
import "monaco-editor/languages/definitions/ruby/register.js";
import "monaco-editor/languages/definitions/rust/register.js";
import "monaco-editor/languages/definitions/scss/register.js";
import "monaco-editor/languages/definitions/shell/register.js";
import "monaco-editor/languages/definitions/sql/register.js";
import "monaco-editor/languages/definitions/swift/register.js";
import "monaco-editor/languages/definitions/typescript/register.js";
import "monaco-editor/languages/definitions/xml/register.js";
import "monaco-editor/languages/definitions/yaml/register.js";

// JSON rich language worker — JS/TS/CSS/HTML fall back to editorWorker without dedicated workers
import "monaco-editor/languages/features/json/register.js";

import {
  FLUX_MONACO_THEME,
  registerMonacoThemeApplier,
} from "./monaco";
import {
  THEME_PRESETS_BY_ID,
  type ThemeBaseScheme,
  type ThemeTokenKey,
} from "./themePresets";

// Enable custom web workers in Electron/Tauri offline environment via ?worker query
// Notice TypeScript's ts.worker is intentionally NOT bundled here: FluxProxy uses Python scripting + HTTP/JSON/cURL,
// and Vite splits workers automatically so the main startup bundle stays small.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore — Vite handles `?worker` suffix natively
import editorWorker from "monaco-editor/editor/editor.worker.js?worker";
// @ts-ignore
import jsonWorker from "monaco-editor/language/json/json.worker.js?worker";

// Configure web workers for Monaco in Vite without external CDN dependency
self.MonacoEnvironment = {
  getWorker(_: unknown, label: string) {
    if (label === "json") {
      return new jsonWorker();
    }
    return new editorWorker();
  },
};

// Register HTTP language if not already registered
if (!monaco.languages.getLanguages().some((lang) => lang.id === "http")) {
  monaco.languages.register({ id: "http" });
  monaco.languages.setMonarchTokensProvider("http", {
    tokenizer: {
      root: [
        // HTTP request line (GET, POST, etc.)
        [
          /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|CONNECT|TRACE)\b/,
          "keyword",
        ],
        // HTTP response status line (HTTP/1.1 200 OK)
        [/^(HTTP\/[0-9.]+)(\s+)(\d{3})(\s.*|$)/, ["keyword", "white", "number", "string"]],
        // Headers: Header-Name: Value
        [/^([a-zA-Z0-9_-]+)(:)(.*)$/, ["type", "delimiter", "string"]],
      ],
    },
  });
}

// Tell @monaco-editor/react to use local bundled monaco instance instead of fetching from CDN
loader.config({ monaco: monaco as unknown as typeof Monaco });

function stripHash(hex: string): string {
  return hex.replace(/^#/, "");
}

function applyMonacoTheme(
  baseScheme: ThemeBaseScheme,
  tokens: Record<ThemeTokenKey, string>
): void {
  monaco.editor.defineTheme(FLUX_MONACO_THEME, {
    base: baseScheme === "dark" ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      { token: "keyword", foreground: stripHash(tokens["--accent-primary"]) },
      { token: "type", foreground: stripHash(tokens["--status-3xx-fg"]) },
      { token: "string", foreground: stripHash(tokens["--status-2xx-fg"]) },
      { token: "number", foreground: stripHash(tokens["--status-4xx-fg"]) },
      { token: "delimiter", foreground: stripHash(tokens["--text-muted"]) },
      { token: "comment", foreground: stripHash(tokens["--text-muted"]) },
    ],
    colors: {
      "editor.background": tokens["--bg-canvas"],
      "editor.foreground": tokens["--text-primary"],
      "editor.lineHighlightBackground": tokens["--bg-surface"],
      "editor.selectionBackground": tokens["--bg-selected"],
      "editor.inactiveSelectionBackground": tokens["--bg-hover"],
      "editorCursor.foreground": tokens["--accent-primary"],
      "editorWidget.background": tokens["--bg-elevated"],
      "editorWidget.border": tokens["--border-strong"],
      "editorGutter.background": tokens["--bg-canvas"],
      "editorLineNumber.foreground": tokens["--text-muted"],
      "editorLineNumber.activeForeground": tokens["--text-secondary"],
    },
  });
  monaco.editor.setTheme(FLUX_MONACO_THEME);
}

// Register default active theme first, then let facade immediately apply any cached user theme
applyMonacoTheme("dark", THEME_PRESETS_BY_ID["default-dark"].tokens);
registerMonacoThemeApplier(applyMonacoTheme);

export { monaco };
