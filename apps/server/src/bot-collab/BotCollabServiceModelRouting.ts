import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import {
  readBotModelRouting,
  resetBotModelRouting,
  saveBotModelRouting,
} from "./BotModelRouting.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { makeBotCollabError } from "./BotCollabServiceShared.ts";

export const makeBotModelRouting = (deps: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly serverConfig: ServerConfig.ServerConfig["Service"];
  readonly modelRoutingWriteLock: Semaphore.Semaphore;
}) => {
  const { fs, pathService, serverConfig, modelRoutingWriteLock } = deps;

  const getModelRouting: BotCollabService["Service"]["getModelRouting"] = Effect.fn(
    "BotCollabService.getModelRouting",
  )(function* () {
    return yield* readBotModelRouting(fs, pathService, serverConfig.stateDir);
  });

  const mapRoutingError = (error: { readonly code: string; readonly detail: string }) =>
    makeBotCollabError(
      error.code === "invalid_routing" ? "invalid_request" : "bot_files_failed",
      error.detail,
    );

  const updateModelRouting: BotCollabService["Service"]["updateModelRouting"] = Effect.fn(
    "BotCollabService.updateModelRouting",
  )(function* (input) {
    return yield* modelRoutingWriteLock.withPermits(1)(
      saveBotModelRouting(fs, pathService, serverConfig.stateDir, input).pipe(
        Effect.mapError(mapRoutingError),
      ),
    );
  });

  const resetModelRouting: BotCollabService["Service"]["resetModelRouting"] = Effect.fn(
    "BotCollabService.resetModelRouting",
  )(function* () {
    return yield* modelRoutingWriteLock.withPermits(1)(
      resetBotModelRouting(fs, pathService, serverConfig.stateDir).pipe(
        Effect.mapError(mapRoutingError),
      ),
    );
  });

  return { getModelRouting, updateModelRouting, resetModelRouting };
};
