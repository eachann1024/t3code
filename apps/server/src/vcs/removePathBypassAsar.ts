import * as NodeModule from "node:module";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class RemovePathError extends Schema.TaggedError<RemovePathError>()("RemovePathError", {
  path: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

type FsRmFn = (
  path: string,
  options: { recursive: boolean; force: boolean; maxRetries: number; retryDelay: number },
) => Promise<void>;

let cachedBypassRm: FsRmFn | undefined;
let cachedUsesOriginalFs = false;

function getBypassAsarRm(): { readonly rm: FsRmFn; readonly usesOriginalFs: boolean } {
  if (cachedBypassRm === undefined) {
    const req = NodeModule.createRequire(import.meta.url);
    if (typeof process.versions.electron === "string") {
      try {
        const orig = req("original-fs") as { promises?: { rm?: FsRmFn } };
        if (typeof orig?.promises?.rm === "function") {
          cachedBypassRm = orig.promises.rm.bind(orig.promises);
          cachedUsesOriginalFs = true;
        }
      } catch {
        // Fall back to node:fs/promises with process.noAsar toggle below.
      }
    }
    if (cachedBypassRm === undefined) {
      const fsp = req("node:fs/promises") as { rm: FsRmFn };
      cachedBypassRm = fsp.rm.bind(fsp);
    }
  }
  return { rm: cachedBypassRm, usesOriginalFs: cachedUsesOriginalFs };
}

/**
 * Removes a file or directory tree. The server runs inside Electron, whose fs patch treats every
 * `.asar` file (in `node_modules`, app bundles, build caches) as a virtual directory and then
 * cannot delete it; this goes around the patch and surfaces the underlying OS error. Fails with
 * a `RemovePathError` carrying it. A missing path is not an error.
 */
export const removePathBypassAsar = (targetPath: string) =>
  Effect.tryPromise({
    try: async () => {
      const { rm, usesOriginalFs } = getBypassAsarRm();
      const proc = process as NodeJS.Process & { noAsar?: boolean };
      const shouldToggleNoAsar = !usesOriginalFs && typeof process.versions.electron === "string";
      const prevNoAsar = proc.noAsar;
      if (shouldToggleNoAsar) proc.noAsar = true;
      try {
        await rm(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } finally {
        if (shouldToggleNoAsar) proc.noAsar = prevNoAsar;
      }
    },
    catch: (cause) =>
      new RemovePathError({
        path: targetPath,
        detail: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });
