import React from "react";
import type { DiffEditorProps } from "@monaco-editor/react";
import * as monacoFacade from "../lib/monaco";

const LazyMonacoDiffEditor = React.lazy(async () => {
  const [{ DiffEditor }] = await Promise.all([
    import("@monaco-editor/react"),
    Object.prototype.hasOwnProperty.call(monacoFacade, "loadMonacoRuntime") &&
    typeof monacoFacade.loadMonacoRuntime === "function"
      ? monacoFacade.loadMonacoRuntime()
      : Promise.resolve(),
  ]);
  return { default: DiffEditor };
});

export interface SafeMonacoDiffEditorProps extends DiffEditorProps {
  originalModelPath: string;
  modifiedModelPath: string;
}

export const SafeMonacoDiffEditor: React.FC<SafeMonacoDiffEditorProps> = (
  props
) => (
  <React.Suspense
    fallback={
      <div className="flex h-full w-full items-center justify-center bg-canvas text-xs text-muted">
        Загрузка Diff-редактора…
      </div>
    }
  >
    <LazyMonacoDiffEditor {...props} />
  </React.Suspense>
);
