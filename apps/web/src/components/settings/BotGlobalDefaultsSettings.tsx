import { useAtomValue } from "@effect/atom-react";
import {
  applyBotGlobalDefaultsPatch,
  AuthOrchestrationReadScope,
  BOT_PATROL_INTERVAL_MAX_HOURS,
  BOT_PATROL_INTERVAL_MIN_HOURS,
  BOT_PATROL_MAX_FIXED_TIMES,
  BOT_STALE_AFTER_DAYS_MAX,
  BOT_STALE_AFTER_DAYS_MIN,
  BOT_WEEKDAY_ORDER_MON_FIRST,
  BOT_MAX_PARALLEL_WORKERS_MAX,
  type BotGlobalDefaults,
  type BotWeekday,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  normalizeBotTimeOfDay,
  normalizeBotTimesList,
  normalizeBotWeekdays,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import {
  readBotGlobalDefaults,
  resetBotGlobalDefaults,
  writeBotGlobalDefaults,
  type BotGlobalDefaultsPatch,
} from "../../bot-collab/botCollabClient";
import { fullWeekdayLabel, shortWeekdayToggleLabel } from "../../bot-collab/botRoutine.logic";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { TimeField } from "../ui/date-time-picker";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const WORK_LIMIT_MAX_MINUTES = 1440;

interface DefaultsState {
  /** The server's last answer, without optimistic edits. */
  readonly confirmed: BotGlobalDefaults | null;
  /** Saves not yet answered, oldest first. */
  readonly pending: ReadonlyArray<BotGlobalDefaultsPatch>;
  readonly resetting: boolean;
  readonly unsupported: boolean;
  readonly loadError: string | null;
}

// Lives outside React so leaving and reopening the page keeps one save queue per environment.
function createDefaultsStore(environmentId: EnvironmentId) {
  let state: DefaultsState = {
    confirmed: null,
    pending: [],
    resetting: false,
    unsupported: false,
    loadError: null,
  };
  const listeners = new Set<() => void>();
  let queue: Promise<unknown> = Promise.resolve();
  /** Bumped by every read and every answered write, so an older read is dropped. */
  let sequence = 0;
  let activeLoad: number | null = null;

  const set = (patch: Partial<DefaultsState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const load = () => {
    if (activeLoad === sequence) return;
    const request = ++sequence;
    activeLoad = request;
    void readBotGlobalDefaults(environmentId).then(
      (response) => {
        if (request !== sequence) return;
        activeLoad = null;
        if (response === "unsupported") {
          set({ confirmed: null, unsupported: true, loadError: null });
          return;
        }
        set({ confirmed: response.globalDefaults, unsupported: false, loadError: null });
      },
      (error: unknown) => {
        if (request !== sequence) return;
        activeLoad = null;
        set({ loadError: error instanceof Error ? error.message : String(error) });
      },
    );
  };

  /** Runs writes one at a time. Resolves to whether this one was saved. */
  const enqueue = (
    write: () => Promise<BotGlobalDefaults>,
    settle: () => Partial<DefaultsState>,
    onError: (error: unknown) => void,
  ): Promise<boolean> => {
    const result = queue.then(write).then(
      (confirmed) => {
        sequence += 1;
        set({ ...settle(), confirmed, loadError: null });
        return true;
      },
      (error: unknown) => {
        sequence += 1;
        // Dropping only this change keeps the edits made after it on screen.
        set(settle());
        onError(error);
        load();
        return false;
      },
    );
    queue = result;
    return result;
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    load,
    save: (patch: BotGlobalDefaultsPatch, onError: (error: unknown) => void) => {
      set({ pending: [...state.pending, patch] });
      return enqueue(
        () => writeBotGlobalDefaults(environmentId, patch),
        () => ({ pending: state.pending.filter((entry) => entry !== patch) }),
        onError,
      );
    },
    reset: (onError: (error: unknown) => void) => {
      set({ resetting: true });
      return enqueue(
        () => resetBotGlobalDefaults(environmentId),
        () => ({ resetting: false }),
        onError,
      );
    },
  };
}

const defaultsStores = new Map<EnvironmentId, ReturnType<typeof createDefaultsStore>>();

function defaultsStoreFor(environmentId: EnvironmentId) {
  let store = defaultsStores.get(environmentId);
  if (!store) {
    store = createDefaultsStore(environmentId);
    defaultsStores.set(environmentId, store);
  }
  return store;
}

/** The server's global Bot defaults, saved one patch at a time in the order they were made. */
export function useBotGlobalDefaults(environmentId: EnvironmentId) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const store = defaultsStoreFor(environmentId);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads this environment's defaults from the server each time the page opens
  useEffect(() => {
    if (canRead) store.load();
  }, [canRead, store]);

  const onError = (error: unknown) => {
    toastManager.add({
      type: "error",
      title: gt("Could not save"),
      description: error instanceof Error ? error.message : String(error),
    });
  };

  return {
    canRead,
    // The patch merges each group one level deep, so partial groups are safe here.
    defaults: state.confirmed
      ? state.pending.reduce<BotGlobalDefaults>(
          (current, patch) =>
            applyBotGlobalDefaultsPatch(current, patch as Partial<BotGlobalDefaults>),
          state.confirmed,
        )
      : null,
    confirmed: state.confirmed,
    loadError: state.loadError,
    unsupported: state.unsupported,
    resetting: state.resetting,
    retry: store.load,
    save: (patch: BotGlobalDefaultsPatch) => store.save(patch, onError),
    reset: () => store.reset(onError),
  };
}

function GlobalModelPicker({
  environmentId,
  value,
  placeholderLabel,
  ariaLabel,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly value: ModelSelection | null;
  readonly placeholderLabel: string;
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly onChange: (model: ModelSelection | null) => void;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const shownInstanceId =
    value?.instanceId ?? instanceEntries[0]?.instanceId ?? ("" as ProviderInstanceId);
  const shownModel = value?.model ?? "";
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === shownInstanceId);

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
      <ProviderModelPicker
        environmentId={environmentId}
        disabled={disabled}
        activeInstanceId={shownInstanceId}
        model={shownModel}
        lockedProvider={null}
        instanceEntries={instanceEntries}
        modelOptionsByInstance={getCustomModelOptionsByInstance(
          settings,
          providers,
          shownInstanceId,
          shownModel,
        )}
        isComposerOwned={false}
        triggerAriaLabel={ariaLabel}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        {...(value === null ? { triggerLabel: placeholderLabel } : {})}
        onInstanceModelChange={(instanceId, model) => {
          if (value && instanceId === value.instanceId && model === value.model) return;
          onChange(createModelSelection(instanceId, model));
        }}
      />
      {value !== null && activeEntry ? (
        <TraitsPicker
          provider={activeEntry.driverKind}
          models={activeEntry.models}
          model={value.model}
          modelOptions={value.options ?? []}
          allowPromptInjectedEffort={false}
          disabled={disabled}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(options) =>
            onChange(createModelSelection(value.instanceId, value.model, options))
          }
        />
      ) : null}
      {value !== null ? (
        <SettingResetButton
          ariaLabel={placeholderLabel}
          tooltip={placeholderLabel}
          disabled={disabled}
          onClick={() => onChange(null)}
        />
      ) : null}
    </div>
  );
}

function WeekdayToggles({
  ariaLabel,
  days,
  disabled,
  onChange,
}: {
  readonly ariaLabel: string;
  readonly days: ReadonlyArray<BotWeekday>;
  readonly disabled: boolean;
  readonly onChange: (days: ReadonlyArray<BotWeekday>) => void;
}) {
  const messages = useMessages();
  return (
    <ToggleGroup
      multiple
      variant="segmented"
      aria-label={ariaLabel}
      disabled={disabled}
      value={days.map(String)}
      onValueChange={(values) =>
        onChange(
          normalizeBotWeekdays(
            BOT_WEEKDAY_ORDER_MON_FIRST.filter((day) => values.includes(String(day))),
          ),
        )
      }
    >
      {BOT_WEEKDAY_ORDER_MON_FIRST.map((day) => (
        <Toggle key={day} value={String(day)} aria-label={fullWeekdayLabel(day, messages)}>
          {shortWeekdayToggleLabel(day, messages)}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

/** Saves on blur or Enter. Callers key it by `value` so a server change replaces the draft. */
function NumberField({
  value,
  min,
  max,
  disabled,
  ariaLabel,
  onCommit,
}: {
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly disabled: boolean;
  readonly ariaLabel: string;
  readonly onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  return (
    <Input
      nativeInput
      type="number"
      size="sm"
      font="mono"
      className="w-20 text-center"
      min={min}
      max={max}
      step={1}
      disabled={disabled}
      aria-label={ariaLabel}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      onBlur={() => {
        const parsed = Number(draft);
        const next =
          draft.trim() === "" || !Number.isFinite(parsed)
            ? value
            : Math.min(max, Math.max(min, Math.round(parsed)));
        setDraft(String(next));
        if (next !== value) onCommit(next);
      }}
    />
  );
}

function PatrolTimes({
  times,
  disabled,
  onChange,
}: {
  readonly times: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onChange: (times: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [newTime, setNewTime] = useState("21:00");
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {times.map((time) => (
        <Button
          key={time}
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          aria-label={gt("Remove {time}", { time })}
          onClick={() => onChange(times.filter((entry) => entry !== time))}
        >
          {time}
          <XIcon className="size-3" />
        </Button>
      ))}
      <TimeField
        size="sm"
        className="w-24"
        disabled={disabled}
        aria-label={gt("New patrol time")}
        value={newTime}
        onChange={setNewTime}
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || times.length >= BOT_PATROL_MAX_FIXED_TIMES}
        onClick={() => {
          const normalized = normalizeBotTimeOfDay(newTime);
          if (!normalized || times.includes(normalized)) return;
          onChange(normalizeBotTimesList([...times, normalized]));
        }}
      >
        {gt("Add")}
      </Button>
    </div>
  );
}

export function BotGlobalDefaultsSettings({
  environmentId,
  store,
  readOnly: viewOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly store: ReturnType<typeof useBotGlobalDefaults>;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { defaults, save } = store;
  const section = searchableSetting("bot-global-defaults");
  const [confirmingReset, setConfirmingReset] = useState(false);
  const readOnly = viewOnly || store.resetting;

  if (!defaults) {
    return (
      <SettingsSection {...section}>
        {!store.canRead ? (
          <SettingsRow
            title={gt("Limited permissions")}
            description={gt("This session lacks permission to view Bot settings.")}
          />
        ) : store.unsupported ? (
          <SettingsRow title={gt("Update the server to use global defaults")} />
        ) : store.loadError ? (
          <SettingsRow
            title={gt("Could not load Bot defaults")}
            description={store.loadError}
            control={
              <Button type="button" size="xs" variant="outline" onClick={store.retry}>
                {gt("Retry")}
              </Button>
            }
          />
        ) : (
          <SettingsRow title={gt("Loading Bot defaults…")} />
        )}
      </SettingsSection>
    );
  }

  const { patrol, tidy, staleItems, wrapUp } = defaults;
  const savePatrol = (patch: Partial<BotGlobalDefaults["patrol"]>) => void save({ patrol: patch });
  const saveTidy = (patch: Partial<BotGlobalDefaults["tidy"]>) => void save({ tidy: patch });
  const patrolDisabled = readOnly || !patrol.on;
  const tidyDisabled = readOnly || !tidy.on;

  return (
    <SettingsSection
      {...section}
      headerAction={
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={readOnly}
          onClick={() => setConfirmingReset(true)}
        >
          {store.resetting ? gt("Restoring…") : gt("Restore built-in defaults")}
        </Button>
      }
    >
      <SettingsRow
        {...searchableSetting("bot-worker-model")}
        control={
          <GlobalModelPicker
            environmentId={environmentId}
            value={defaults.workerModelSelection}
            placeholderLabel={gt("Follow each Bot's own model")}
            ariaLabel={searchableSetting("bot-worker-model").title}
            disabled={readOnly}
            onChange={(workerModelSelection) => void save({ workerModelSelection })}
          />
        }
      />

      <SettingsRow
        {...searchableSetting("bot-patrol")}
        control={
          <Switch
            aria-label={searchableSetting("bot-patrol").title}
            checked={patrol.on}
            disabled={readOnly}
            onCheckedChange={(on) => savePatrol({ on })}
          />
        }
      />
      <SettingsRow
        title={gt("Patrol schedule mode")}
        control={
          <ToggleGroup
            variant="segmented"
            aria-label={gt("Patrol schedule mode")}
            disabled={patrolDisabled}
            value={[patrol.mode]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "interval" || next === "times") savePatrol({ mode: next });
            }}
          >
            <Toggle value="interval">{gt("At intervals")}</Toggle>
            <Toggle value="times">{gt("Fixed times")}</Toggle>
          </ToggleGroup>
        }
      />
      {patrol.mode === "interval" ? (
        <>
          <SettingsRow
            title={gt("Interval in hours")}
            control={
              <NumberField
                key={patrol.intervalHours}
                value={patrol.intervalHours}
                min={BOT_PATROL_INTERVAL_MIN_HOURS}
                max={BOT_PATROL_INTERVAL_MAX_HOURS}
                disabled={patrolDisabled}
                ariaLabel={gt("Interval in hours")}
                onCommit={(intervalHours) => savePatrol({ intervalHours })}
              />
            }
          />
          <SettingsRow
            title={gt("Patrol hours")}
            control={
              <div className="flex items-center gap-2">
                <TimeField
                  size="sm"
                  className="w-24"
                  disabled={patrolDisabled}
                  aria-label={gt("Start time")}
                  value={patrol.from}
                  onChange={(from) => savePatrol({ from })}
                />
                <span>–</span>
                <TimeField
                  size="sm"
                  className="w-24"
                  disabled={patrolDisabled}
                  aria-label={gt("End time")}
                  value={patrol.to}
                  onChange={(to) => savePatrol({ to })}
                />
              </div>
            }
          />
        </>
      ) : (
        <SettingsRow
          title={gt("Fixed times")}
          control={
            <PatrolTimes
              times={patrol.times}
              disabled={patrolDisabled}
              onChange={(times) => savePatrol({ times })}
            />
          }
        />
      )}
      <SettingsRow
        title={gt("Patrol days")}
        control={
          <WeekdayToggles
            ariaLabel={gt("Patrol days")}
            days={patrol.days}
            disabled={patrolDisabled}
            onChange={(days) => savePatrol({ days })}
          />
        }
      />

      <SettingsRow
        {...searchableSetting("bot-memory-upkeep")}
        control={
          <Switch
            aria-label={searchableSetting("bot-memory-upkeep").title}
            checked={tidy.on}
            disabled={readOnly}
            onCheckedChange={(on) => saveTidy({ on })}
          />
        }
      />
      <SettingsRow
        title={gt("Memory upkeep time")}
        control={
          <TimeField
            size="sm"
            className="w-24"
            disabled={tidyDisabled}
            aria-label={gt("Memory upkeep time")}
            value={tidy.timeOfDay}
            onChange={(timeOfDay) => saveTidy({ timeOfDay })}
          />
        }
      />
      <SettingsRow
        title={gt("Memory upkeep days")}
        control={
          <WeekdayToggles
            ariaLabel={gt("Memory upkeep days")}
            days={tidy.days}
            disabled={tidyDisabled}
            onChange={(days) => saveTidy({ days })}
          />
        }
      />
      <SettingsRow
        title={gt("Memory upkeep model")}
        control={
          <GlobalModelPicker
            environmentId={environmentId}
            value={tidy.modelSelection}
            placeholderLabel={gt("Follow each Bot's own model")}
            ariaLabel={gt("Memory upkeep model")}
            disabled={tidyDisabled}
            onChange={(modelSelection) => saveTidy({ modelSelection })}
          />
        }
      />

      <SettingsRow
        {...searchableSetting("bot-stale-items")}
        control={
          <Switch
            aria-label={searchableSetting("bot-stale-items").title}
            checked={staleItems.on}
            disabled={readOnly}
            onCheckedChange={(on) => void save({ staleItems: { on } })}
          />
        }
      />
      <SettingsRow
        title={gt("Days without movement before marking stale")}
        control={
          <NumberField
            key={staleItems.days}
            value={staleItems.days}
            min={BOT_STALE_AFTER_DAYS_MIN}
            max={BOT_STALE_AFTER_DAYS_MAX}
            disabled={readOnly || !staleItems.on}
            ariaLabel={gt("Days without movement before marking stale")}
            onCommit={(days) => void save({ staleItems: { days } })}
          />
        }
      />

      <SettingsRow
        {...searchableSetting("bot-auto-wrap-up")}
        control={
          <Switch
            aria-label={searchableSetting("bot-auto-wrap-up").title}
            checked={wrapUp.on}
            disabled={readOnly}
            onCheckedChange={(on) => void save({ wrapUp: { on } })}
          />
        }
      />

      <SettingsRow
        {...searchableSetting("bot-work-limit")}
        description={gt("Minutes of work before a worker wakes this Bot; 0 turns it off")}
        control={
          <NumberField
            key={defaults.workLimitMinutes}
            value={defaults.workLimitMinutes}
            min={0}
            max={WORK_LIMIT_MAX_MINUTES}
            disabled={readOnly}
            ariaLabel={searchableSetting("bot-work-limit").title}
            onCommit={(workLimitMinutes) => void save({ workLimitMinutes })}
          />
        }
      />

      <SettingsRow
        {...searchableSetting("bot-max-parallel")}
        description={gt("Workers that may work at once; the rest wait their turn")}
        control={
          <NumberField
            key={defaults.maxParallelWorkers}
            value={defaults.maxParallelWorkers}
            min={1}
            max={BOT_MAX_PARALLEL_WORKERS_MAX}
            disabled={readOnly}
            ariaLabel={searchableSetting("bot-max-parallel").title}
            onCommit={(maxParallelWorkers) => save({ maxParallelWorkers })}
          />
        }
      />
      <AlertDialog open={confirmingReset} onOpenChange={setConfirmingReset}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt("Restore built-in defaults?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt(
                "This restores the 6 general settings: worker model, patrol, memory upkeep, expired item cleanup, auto wrap-up and work time limit. Project commands are not affected.",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              disabled={readOnly}
              onClick={() => {
                setConfirmingReset(false);
                void store.reset();
              }}
            >
              {gt("Restore built-in defaults")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}
