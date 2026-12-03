import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type BotGlobalDefaults,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import {
  readBotRepoSettings,
  resetBotRepoSettings,
  writeBotRepoSettings,
  type BotRepoSettingsEntry,
} from "../../bot-collab/botCollabClient";
import { useEnvironmentScope } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type Commands = BotGlobalDefaults["repoDefaults"];

function CommandFields(props: {
  readonly draft: Commands;
  readonly disabled: boolean;
  readonly onChange: (draft: Commands) => void;
}) {
  const gt = useGT();
  const field = (label: string, key: keyof Commands, placeholder: string) => (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <Input
        size="sm"
        value={props.draft[key]}
        disabled={props.disabled}
        placeholder={placeholder}
        onChange={(event) => props.onChange({ ...props.draft, [key]: event.currentTarget.value })}
      />
    </label>
  );
  return (
    <>
      {field(gt("Run after a task commits to check it"), "checkCommand", "npm test")}
      {field(gt("Run beside the check"), "prebuildCommand", "npm run build")}
      {field(gt("Run after the check passes"), "installCommand", "npm run build")}
    </>
  );
}

function sameCommands(left: Commands, right: Commands): boolean {
  return (
    left.checkCommand === right.checkCommand &&
    left.installCommand === right.installCommand &&
    left.prebuildCommand === right.prebuildCommand
  );
}

/** An unsaved edit; null shows the server's value, so a refresh never overwrites typing. */
function useCommandDraft(saved: Commands) {
  const [draft, setDraft] = useState<Commands | null>(null);
  const shown = draft ?? saved;
  return {
    shown,
    dirty: !sameCommands(shown, saved),
    setDraft,
    /** Clears the draft only if it is still the version that was saved. */
    clear: (submitted: Commands) =>
      setDraft((current) => (current && sameCommands(current, submitted) ? null : current)),
  };
}

function changedCommands(draft: Commands, saved: Commands): Partial<Commands> {
  return {
    ...(draft.checkCommand === saved.checkCommand ? {} : { checkCommand: draft.checkCommand }),
    ...(draft.installCommand === saved.installCommand
      ? {}
      : { installCommand: draft.installCommand }),
    ...(draft.prebuildCommand === saved.prebuildCommand
      ? {}
      : { prebuildCommand: draft.prebuildCommand }),
  };
}

function GlobalCommandsRow(props: {
  readonly saved: Commands;
  readonly disabled: boolean;
  readonly onSave: (commands: Partial<Commands>) => Promise<boolean>;
}) {
  const gt = useGT();
  const { shown, dirty, setDraft, clear } = useCommandDraft(props.saved);
  const [saving, setSaving] = useState(false);
  const save = () => {
    setSaving(true);
    void props.onSave(changedCommands(shown, props.saved)).then((ok) => {
      setSaving(false);
      if (ok) clear(shown);
    });
  };
  return (
    <div className="flex flex-col gap-3 border-t border-border/60 p-3 first:border-t-0 sm:p-4">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-foreground">{gt("Global default commands")}</span>
        <Button
          type="button"
          size="xs"
          disabled={!dirty || saving || props.disabled}
          onClick={save}
        >
          {saving ? gt("Saving…") : dirty ? gt("Save") : gt("Saved")}
        </Button>
      </div>
      <CommandFields draft={shown} disabled={props.disabled} onChange={setDraft} />
    </div>
  );
}

function ProjectRow(props: {
  readonly environmentId: EnvironmentId;
  readonly saved: BotRepoSettingsEntry;
  /** The global commands a project follows; null when the server has none. */
  readonly repoDefaults: Commands | null;
  readonly disabled: boolean;
  readonly onWritten: (entry: BotRepoSettingsEntry) => void;
}) {
  const gt = useGT();
  const { shown, dirty, setDraft, clear } = useCommandDraft(props.saved);
  const [saving, setSaving] = useState(false);
  const { repoPath } = props.saved;
  const run = (request: () => Promise<BotRepoSettingsEntry>) => {
    const submitted = shown;
    setSaving(true);
    void request().then(
      (entry) => {
        setSaving(false);
        props.onWritten(entry);
        clear(submitted);
      },
      (error: unknown) => {
        setSaving(false);
        toastManager.add({
          type: "error",
          title: gt("Could not save"),
          description: error instanceof Error ? error.message : String(error),
        });
      },
    );
  };
  const save = () =>
    run(async () => {
      const written = await writeBotRepoSettings(props.environmentId, {
        repoPath,
        checkCommand: shown.checkCommand,
        installCommand: shown.installCommand,
        prebuildCommand: shown.prebuildCommand,
      });
      // Only servers with global defaults have exceptions to them.
      return { ...written, repoPath, isOverride: props.repoDefaults !== null };
    });
  const followGlobal = () =>
    run(async () => {
      await resetBotRepoSettings(props.environmentId, repoPath);
      return { ...props.saved, ...props.repoDefaults, isOverride: false };
    });
  return (
    <div className="flex flex-col gap-3 border-t border-border/60 p-3 first:border-t-0 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate font-mono text-xs text-foreground">{repoPath}</span>
          {props.saved.isOverride ? (
            <Badge variant="outline" size="sm">
              {gt("Exception", { $context: "project that overrides the global commands" })}
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {props.saved.isOverride ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={saving || props.disabled}
              onClick={followGlobal}
            >
              {gt("Follow global again")}
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            disabled={!dirty || saving || props.disabled}
            onClick={save}
          >
            {saving ? gt("Saving…") : dirty ? gt("Save") : gt("Saved")}
          </Button>
        </div>
      </div>
      <CommandFields draft={shown} disabled={props.disabled} onChange={setDraft} />
    </div>
  );
}

function ProjectList(props: {
  readonly environmentId: EnvironmentId;
  readonly repoDefaults: Commands | null;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const [rows, setRows] = useState<ReadonlyArray<BotRepoSettingsEntry> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** Bumped by every read and write, so an older list response is dropped. */
  const sequenceRef = useRef(0);
  // Reread after a retry or write, and when the global commands that projects inherit change.
  const requestKey = JSON.stringify([environmentId, props.repoDefaults, attempt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the project list from the server whenever the request key changes
  useEffect(() => {
    const request = ++sequenceRef.current;
    const [target] = JSON.parse(requestKey) as [EnvironmentId];
    readBotRepoSettings(target).then(
      (loaded) => {
        if (request !== sequenceRef.current) return;
        setRows(loaded);
        setLoadError(null);
      },
      (error: unknown) => {
        if (request !== sequenceRef.current) return;
        setLoadError(error instanceof Error ? error.message : String(error));
      },
    );
  }, [requestKey]);

  const onWritten = (entry: BotRepoSettingsEntry) => {
    setRows((current) =>
      current ? current.map((row) => (row.repoPath === entry.repoPath ? entry : row)) : current,
    );
    // The write outdates any list read still in flight, so read once more.
    sequenceRef.current += 1;
    setAttempt((current) => current + 1);
  };

  return (
    <>
      {loadError !== null ? (
        <SettingsRow
          title={gt("Could not load Bot projects")}
          description={loadError}
          control={
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setAttempt((current) => current + 1)}
            >
              {gt("Retry")}
            </Button>
          }
        />
      ) : rows === null ? (
        <SettingsRow title={gt("Loading Bot projects…")} />
      ) : rows.length === 0 ? (
        <SettingsRow title={gt("No Bot projects yet")} />
      ) : null}
      {rows?.map((row) => (
        <ProjectRow
          key={row.repoPath}
          environmentId={environmentId}
          saved={row}
          repoDefaults={props.repoDefaults}
          disabled={props.disabled}
          onWritten={onWritten}
        />
      ))}
    </>
  );
}

/** Global default commands, then the projects a Bot has worked in. */
export function BotProjectSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly readOnly?: boolean;
  /** The server's saved global commands; null until they load, or when it has none. */
  readonly repoDefaults: Commands | null;
  readonly onSaveDefaults: (commands: Partial<Commands>) => Promise<boolean>;
}) {
  const searchableSetting = useSearchableSetting();
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const disabled = props.readOnly === true || !canOperate;
  const gt = useGT();
  return (
    <SettingsSection {...searchableSetting("bot-projects")}>
      {props.repoDefaults ? (
        <GlobalCommandsRow
          saved={props.repoDefaults}
          disabled={disabled}
          onSave={props.onSaveDefaults}
        />
      ) : null}
      {canRead ? (
        <ProjectList
          environmentId={props.environmentId}
          repoDefaults={props.repoDefaults}
          disabled={disabled}
        />
      ) : (
        <SettingsRow
          title={gt("Limited permissions")}
          description={gt("This session lacks permission to view Bot settings.")}
        />
      )}
    </SettingsSection>
  );
}
