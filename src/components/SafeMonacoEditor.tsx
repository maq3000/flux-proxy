import React, { useMemo } from "react";
import type { EditorProps } from "@monaco-editor/react";
import * as monacoFacade from "../lib/monaco";
import {
  exceedsMonacoRenderLimit,
  getUtf8ByteLength,
} from "../lib/monacoLimits";
import { MonacoSizeGuardNotice } from "./MonacoSizeGuardNotice";

const LazyMonacoEditor = React.lazy(async () => {
  const [{ default: Editor }] = await Promise.all([
    import("@monaco-editor/react"),
    Object.prototype.hasOwnProperty.call(monacoFacade, "loadMonacoRuntime") &&
    typeof monacoFacade.loadMonacoRuntime === "function"
      ? monacoFacade.loadMonacoRuntime()
      : Promise.resolve(),
  ]);
  return { default: Editor };
});

export interface SafeMonacoEditorProps extends Omit<EditorProps, "path"> {
  /** Required stable virtual URI (`MONACO_MODEL_PATHS.*` or `inmemory://fluxproxy/...`) to avoid leaked ITextModels. */
  path: string;
  /** Optional known payload byte size (e.g. from summary/metadata) before string measurement. */
  declaredSizeBytes?: number | null;
  /** Label shown in the fallback size-guard notice when the 2 MiB ceiling is exceeded. */
  payloadLabel?: string;
  onOpenHexViewer?: () => void;
  hexButtonLabel?: string;
  onSaveToDisk?: () => void;
  saveButtonLabel?: string;
  /** Optional custom fallback element when the 2 MiB ceiling is exceeded. */
  fallback?: React.ReactNode;
}

export const SafeMonacoEditor: React.FC<SafeMonacoEditorProps> = ({
  path,
  value,
  declaredSizeBytes,
  payloadLabel,
  onOpenHexViewer,
  hexButtonLabel,
  onSaveToDisk,
  saveButtonLabel,
  fallback,
  ...editorProps
}) => {
  const { oversized, measuredBytes } = useMemo(() => {
    const textBytes = getUtf8ByteLength(value);
    const declared =
      typeof declaredSizeBytes === "number" && Number.isFinite(declaredSizeBytes)
        ? declaredSizeBytes
        : 0;
    return {
      oversized: exceedsMonacoRenderLimit(value, declaredSizeBytes),
      measuredBytes: Math.max(declared, textBytes),
    };
  }, [declaredSizeBytes, value]);

  if (oversized) {
    if (fallback !== undefined) {
      return <>{fallback}</>;
    }
    return (
      <MonacoSizeGuardNotice
        payloadLabel={payloadLabel}
        sizeBytes={measuredBytes > 0 ? measuredBytes : undefined}
        onOpenHexViewer={onOpenHexViewer}
        hexButtonLabel={hexButtonLabel}
        onSaveToDisk={onSaveToDisk}
        saveButtonLabel={saveButtonLabel}
      />
    );
  }

  return (
    <React.Suspense
      fallback={
        <div className="flex h-full w-full items-center justify-center bg-canvas text-xs text-muted">
          Загрузка редактора…
        </div>
      }
    >
      <LazyMonacoEditor {...editorProps} path={path} value={value} />
    </React.Suspense>
  );
};
