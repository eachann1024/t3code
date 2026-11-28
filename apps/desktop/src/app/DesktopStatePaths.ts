import {
  FORK_DEFAULT_BASE_DIR_NAME,
  FORK_OFFICIAL_HOME_DIR_NAME,
  assertSafeForkBaseDir,
  normalizeForkConfiguredPath,
} from "@t3tools/shared/forkBrand";
import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;
export type ResolvePath = (...segments: string[]) => string;

function normalizeConfiguredBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly resolvePath: ResolvePath;
  readonly t3Home: Option.Option<string>;
}): Option.Option<string> {
  if (Option.isNone(input.t3Home)) {
    return Option.none();
  }
  const normalized = normalizeForkConfiguredPath(input.t3Home.value, {
    homeDirectory: input.homeDirectory,
    joinPath: input.joinPath,
    resolvePath: input.resolvePath,
  });
  return normalized !== null ? Option.some(normalized) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly resolvePath?: ResolvePath;
  readonly t3Home: Option.Option<string>;
  readonly isForkPackaged?: boolean;
}): string {
  const resolvePath = input.resolvePath ?? input.joinPath;
  const helpers = {
    homeDirectory: input.homeDirectory,
    joinPath: input.joinPath,
    resolvePath,
  };
  const configured = normalizeConfiguredBaseDir({
    ...helpers,
    t3Home: input.t3Home,
  });
  if (input.isForkPackaged) {
    return Option.match(configured, {
      onNone: () =>
        normalizeForkConfiguredPath(
          input.joinPath(input.homeDirectory, FORK_DEFAULT_BASE_DIR_NAME),
          helpers,
        ) ?? input.joinPath(input.homeDirectory, FORK_DEFAULT_BASE_DIR_NAME),
      onSome: (candidate) => assertSafeForkBaseDir(candidate, helpers),
    });
  }
  return Option.getOrElse(configured, () =>
    input.joinPath(input.homeDirectory, FORK_OFFICIAL_HOME_DIR_NAME),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly resolvePath?: ResolvePath;
  readonly t3Home: Option.Option<string>;
  readonly homeDirectory?: string;
}): string {
  const resolvePath = input.resolvePath ?? input.joinPath;
  const configured = normalizeConfiguredBaseDir({
    homeDirectory: input.homeDirectory ?? input.baseDir,
    joinPath: input.joinPath,
    resolvePath,
    t3Home: input.t3Home,
  });
  const useDevSubdir = input.isDevelopment && Option.isNone(configured);
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
