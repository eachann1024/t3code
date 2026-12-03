import {
  AuthOrchestrationOperateScope,
  type BotGlobalDefaults,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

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
import { SettingsSection } from "./settingsLayout";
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

function commandsKey(commands: Commands): string {
  return JSON.stringify([commands.checkCommand, commands.installCommand, commands.prebuildCommand]);
}

function GlobalCommandsRow(props: {
  readonly saved: Commands;
  readonly disabled: boolean;
  readonly onSave: (commands: Commands) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(props.saved);
  const dirty = !sameCommands(draft, props.saved);
  return (
    <div className="flex flex-col gap-3 border-t border-border/60 p-3 first:border-t-0 sm:p-4">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-foreground">{gt("Global default commands")}</span>
        <Button
          type="button"
          size="xs"
          disabled={!dirty || props.disabled}
          onClick={() => props.onSave(draft)}
        >
          {dirty ? gt("Save") : gt("Saved")}
        </Button>
      </div>
      <CommandFields draft={draft} disabled={props.disabled} onChange={setDraft} />
    </div>
  );
}

function ProjectRow(props: {
  readonly environmentId: EnvironmentId;
  readonly saved: BotRepoSettingsEntry;
  readonly disabled: boolean;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<Commands>(props.saved);
  const [saving, setSaving] = useState(false);
  const dirty = !sameCommands(draft, props.saved);
  const run = async (request: () => Promise<unknown>) => {
    setSaving(true);
    try {
      await request();
      setSaving(false);
      props.onChanged();
    } catch (error) {
      setSaving(false);
      toastManager.add({
        type: "error",
        title: gt("Could not save"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const { repoPath } = props.saved;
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
              onClick={() => void run(() => resetBotRepoSettings(props.environmentId, repoPath))}
            >
              {gt("Follow global again")}
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            disabled={!dirty || saving || props.disabled}
            onClick={() =>
              void run(() =>
                writeBotRepoSettings(props.environmentId, {
                  repoPath,
                  checkCommand: draft.checkCommand,
                  installCommand: draft.installCommand,
                  prebuildCommand: draft.prebuildCommand,
                }),
              )
            }
          >
            {saving ? gt("Saving…") : dirty ? gt("Save") : gt("Saved")}
          </Button>
        </div>
      </div>
      <CommandFields draft={draft} disabled={props.disabled} onChange={setDraft} />
    </div>
  );
}

function ProjectList(props: { readonly environmentId: EnvironmentId; readonly disabled: boolean }) {
  const [rows, setRows] = useState<ReadonlyArray<BotRepoSettingsEntry>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the project list from the server when the list mounts
  useEffect(() => {
    let cancelled = false;
    readBotRepoSettings(props.environmentId).then(
      (loaded) => {
        if (!cancelled) setRows(loaded);
      },
      () => {
        if (!cancelled) setRows([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [props.environmentId]);
  const reload = () => {
    // A failed reload keeps the list on screen.
    void readBotRepoSettings(props.environmentId).then(setRows, () => undefined);
  };
  return rows.map((row) => (
    <ProjectRow
      key={`${row.repoPath}:${commandsKey(row)}:${row.isOverride}`}
      environmentId={props.environmentId}
      saved={row}
      disabled={props.disabled}
      onChanged={reload}
    />
  ));
}

/** Global default commands, then the projects a Bot has worked in. */
export function BotProjectSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly readOnly?: boolean;
  /** The server's saved global commands; null until they load. */
  readonly repoDefaults: Commands | null;
  readonly onSaveDefaults: (commands: Commands) => void;
}) {
  const searchableSetting = useSearchableSetting();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const disabled = props.readOnly === true || !canOperate;
  const defaultsKey = props.repoDefaults ? commandsKey(props.repoDefaults) : "";
  return (
    <SettingsSection {...searchableSetting("bot-projects")}>
      {props.repoDefaults ? (
        <GlobalCommandsRow
          key={defaultsKey}
          saved={props.repoDefaults}
          disabled={disabled}
          onSave={props.onSaveDefaults}
        />
      ) : null}
      {/* Remounts when the global commands change, which changes what projects inherit. */}
      <ProjectList key={defaultsKey} environmentId={props.environmentId} disabled={disabled} />
    </SettingsSection>
  );
}
