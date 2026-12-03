import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const exportCommittedSource = Effect.fn("committedSource.export")(function* (
  repoRoot: string,
  commit: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-committed-" });
  const root = path.join(directory, "source");
  const archive = path.join(directory, "source.tar");
  yield* fs.makeDirectory(root);

  const run = Effect.fnUntraced(function* (command: string, args: ReadonlyArray<string>) {
    const child = yield* spawner.spawn(ChildProcess.make(command, args, { cwd: repoRoot }));
    const [output, exit] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.all)), child.exitCode],
      { concurrency: 2 },
    );
    if (exit !== 0) {
      return yield* Effect.fail(
        `Could not export ${commit.slice(0, 12)}: ${command} exited ${exit}. ${output.trim()}`,
      );
    }
  }, Effect.scoped);
  yield* run("git", ["archive", "--format=tar", "--output", archive, commit]);
  yield* run("tar", ["-xf", archive, "-C", root]);
  yield* fs.remove(archive);
  return root;
});

export const linkInstalledDependencies = Effect.fn("committedSource.linkDependencies")(function* (
  repoRoot: string,
  root: string,
  packageDirs: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realRepoRoot = yield* fs.realPath(repoRoot);
  const [wantedLock, installedLock] = yield* Effect.all([
    fs.readFileString(path.join(root, "pnpm-lock.yaml")),
    fs.readFileString(path.join(realRepoRoot, "node_modules/.pnpm/lock.yaml")),
  ]);
  // pnpm 12 prepends a separate package-manager lock document to the workspace lockfile.
  const workspaceLock = wantedLock
    .split(/^---\s*$/m)
    .at(-1)
    ?.trim();
  if (workspaceLock !== installedLock.trim()) {
    return yield* Effect.fail(
      "The selected commit's lockfile differs from the installed dependencies. A matching dependency install is required to check this commit.",
    );
  }

  const linkEntry = Effect.fnUntraced(function* (from: string, to: string) {
    const resolved = yield* fs.realPath(from).pipe(Effect.orElseSucceed(() => from));
    const relative = path.relative(realRepoRoot, resolved);
    const segments = relative.split(path.sep);
    // Workspace links must resolve to the archived package instead of live source.
    if (
      !path.isAbsolute(relative) &&
      !segments.includes("node_modules") &&
      !segments.includes("..")
    ) {
      const archived = path.join(root, relative);
      if (yield* fs.exists(archived)) yield* fs.symlink(archived, to);
    } else {
      yield* fs.symlink(from, to);
    }
  });
  const linkEntries = Effect.fn("committedSource.linkEntries")(function* (
    original: string,
    destination: string,
  ) {
    yield* fs.makeDirectory(destination, { recursive: true });
    for (const entry of yield* fs.readDirectoryEntries(original)) {
      if (entry.name.startsWith(".") && ![".bin", ".pnpm", ".modules.yaml"].includes(entry.name)) {
        continue;
      }
      const from = path.join(original, entry.name);
      const to = path.join(destination, entry.name);
      if (entry.name.startsWith("@") && entry.type === "Directory") {
        yield* fs.makeDirectory(to);
        for (const pkg of yield* fs.readDirectory(from)) {
          yield* linkEntry(path.join(from, pkg), path.join(to, pkg));
        }
      } else {
        yield* linkEntry(from, to);
      }
    }
  });
  yield* Effect.forEach(
    [".", ...packageDirs],
    (dir) =>
      Effect.gen(function* () {
        const original = path.join(realRepoRoot, dir, "node_modules");
        if (yield* fs.exists(original)) {
          yield* linkEntries(original, path.join(root, dir, "node_modules"));
        }
      }),
    { concurrency: 8, discard: true },
  );
});
