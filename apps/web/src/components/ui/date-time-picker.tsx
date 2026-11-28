import { CalendarIcon, Clock3Icon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState, type ReactElement } from "react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { weekStartsOn } from "../../timestampFormat";
import { Button } from "./button";
import { Calendar } from "./calendar";
import { Input } from "./input";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";

const pad = (value: number) => String(value).padStart(2, "0");
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const MINUTES = Array.from({ length: 60 }, (_, minute) => minute);

/** Reads `HH:MM` (24-hour), the value format of a native time input. */
function splitTime(value: string): { hour: number; minute: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour < 24 && minute < 60 ? { hour, minute } : null;
}

/** Accepts typed times such as 9, 930, 9:5 or 21:30 and returns `HH:MM`, or null. */
function parseTypedTime(text: string): string | null {
  const trimmed = text.trim().replace(/[.：]/g, ":");
  const match = /^(\d{1,2})(?::(\d{1,2})|(\d{2}))?$/.exec(trimmed);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2] ?? match[3] ?? "0");
  if (hour > 23 || minute > 59) return null;
  return `${pad(hour)}:${pad(minute)}`;
}

/** Reads a `datetime-local` value such as 2026-11-02T15:00. */
function splitDateTime(value: string): { date: Date; time: string } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})$/.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : { date, time: match[4]! };
}

function dateValue(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function nextFullHour(): string {
  return `${pad((new Date().getHours() + 1) % 24)}:00`;
}

function TimeColumn({
  label,
  values,
  selected,
  onSelect,
}: {
  readonly label: string;
  readonly values: ReadonlyArray<number>;
  readonly selected: number | undefined;
  readonly onSelect: (value: number) => void;
}) {
  // Opening the picker starts each column at the chosen value.
  const centerSelected = (node: HTMLDivElement | null) => {
    const active = node?.querySelector<HTMLElement>("[data-selected]");
    // Scroll only this column; scrollIntoView would also move the page under the popup.
    if (node && active) {
      node.scrollTop = active.offsetTop - (node.clientHeight - active.offsetHeight) / 2;
    }
  };
  return (
    <div
      ref={centerSelected}
      role="listbox"
      aria-label={label}
      className="relative flex h-full w-12 flex-col gap-0.5 overflow-y-auto overscroll-contain px-0.5 py-1 [scrollbar-width:none]"
    >
      {values.map((value) => {
        const isSelected = value === selected;
        return (
          <button
            key={value}
            type="button"
            role="option"
            aria-selected={isSelected}
            data-selected={isSelected ? "" : undefined}
            onClick={() => onSelect(value)}
            className={cn(
              "flex h-7 shrink-0 items-center justify-center rounded-md font-mono text-sm tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
              isSelected ? "bg-primary text-primary-foreground" : "text-foreground hover:bg-accent",
            )}
          >
            {pad(value)}
          </button>
        );
      })}
    </div>
  );
}

/** A typed `HH:MM` box over hour and minute columns, always 24-hour. */
function TimeSelector({
  value,
  onChange,
  className,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const parts = splitTime(value);
  // Typed text is a draft until Enter or blur; otherwise the box shows the value.
  const [draft, setDraft] = useState<string | null>(null);
  const commitText = () => {
    const parsed = draft === null ? null : parseTypedTime(draft);
    if (parsed !== null && parsed !== value) onChange(parsed);
    setDraft(null);
  };
  return (
    <div className={cn("flex w-28 flex-col gap-1.5", className)}>
      <Input
        nativeInput
        size="sm"
        font="mono"
        inputMode="numeric"
        placeholder="00:00"
        aria-label={gt("Time", { $context: "time of day" })}
        className="text-center"
        value={draft ?? value}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commitText}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commitText();
          }
        }}
      />
      <div className="flex min-h-0 flex-1 justify-center gap-1 rounded-lg border border-border/60 bg-muted/24">
        <TimeColumn
          label={gt("Hour")}
          values={HOURS}
          selected={parts?.hour}
          onSelect={(hour) => onChange(`${pad(hour)}:${pad(parts?.minute ?? 0)}`)}
        />
        <div aria-hidden className="w-px bg-border/60" />
        <TimeColumn
          label={gt("Minute")}
          values={MINUTES}
          selected={parts?.minute}
          onSelect={(minute) => onChange(`${pad(parts?.hour ?? 9)}:${pad(minute)}`)}
        />
      </div>
    </div>
  );
}

const triggerSizeClassName = {
  sm: "h-8 sm:h-7 text-sm",
  default: "",
} as const;

/**
 * A 24-hour time picker matching the app's controls. The value is `HH:MM`, like a native time
 * input, or empty when nothing is chosen.
 */
export function TimeField({
  value,
  onChange,
  id,
  disabled,
  size = "default",
  className,
  placeholder = "--:--",
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly id?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly size?: keyof typeof triggerSizeClassName;
  readonly className?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly "aria-label"?: string | undefined;
  readonly "aria-describedby"?: string | undefined;
}): ReactElement {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const valid = splitTime(value) !== null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            id={id}
            variant="outline"
            disabled={disabled}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            className={cn(
              "justify-between gap-2 px-[calc(--spacing(2.5)-1px)] font-mono font-normal tabular-nums",
              triggerSizeClassName[size],
              !valid && "text-muted-foreground",
              className,
            )}
          />
        }
      >
        {valid ? value : placeholder}
        <Clock3Icon className="size-3.5 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverPopup align="start" padding="none" aria-label={gt("Choose time")}>
        <div className="flex h-64 flex-col gap-2 p-2">
          <TimeSelector value={value} onChange={onChange} className="min-h-0 flex-1" />
          <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
            <T context="close the time picker">Done</T>
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/**
 * A date and 24-hour time picker matching the app's controls. The value is a `datetime-local`
 * string in the browser's zone, such as 2026-11-02T15:00, or empty.
 */
export function DateTimeField({
  value,
  onChange,
  id,
  disabled,
  className,
  disabledDays,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly id?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  readonly disabledDays?: { readonly before: Date } | undefined;
}): ReactElement {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [open, setOpen] = useState(false);
  const parts = splitDateTime(value);
  const [month, setMonth] = useState<Date>(() => parts?.date ?? new Date());
  // Re-center only when the popup opens, so paging months does not snap back.
  const changeOpen = (next: boolean) => {
    if (next) setMonth(parts?.date ?? new Date());
    setOpen(next);
  };

  const label = parts
    ? new Intl.DateTimeFormat(locale, {
        year: "numeric",
        month: "short",
        day: "numeric",
        weekday: "short",
      }).format(parts.date)
    : null;
  const setDate = (date: Date) => onChange(`${dateValue(date)}T${parts?.time ?? nextFullHour()}`);
  const setTime = (time: string) => onChange(`${dateValue(parts?.date ?? new Date())}T${time}`);

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        render={
          <Button
            id={id}
            variant="outline"
            disabled={disabled}
            className={cn(
              "justify-between gap-2 font-normal",
              !parts && "text-muted-foreground",
              className,
            )}
          />
        }
      >
        <span className="flex min-w-0 items-center gap-2 truncate">
          {parts ? (
            <>
              <span className="truncate">{label}</span>
              <span className="font-mono tabular-nums">{parts.time}</span>
            </>
          ) : (
            <T>Choose date and time</T>
          )}
        </span>
        <CalendarIcon className="size-4 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverPopup align="start" padding="none" aria-label={gt("Choose date and time")}>
        <div className="flex flex-col gap-2 p-2">
          <div className="flex gap-2">
            <Calendar
              mode="single"
              required
              selected={parts?.date}
              month={month}
              onMonthChange={setMonth}
              {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
              {...(disabledDays === undefined ? {} : { disabled: disabledDays })}
              onSelect={(selected: Date | undefined) => {
                if (selected) setDate(selected);
              }}
            />
            <div aria-hidden className="w-px bg-border/60" />
            <TimeSelector
              value={parts?.time ?? ""}
              onChange={setTime}
              className="h-[calc(--spacing(9)*7+--spacing(2))] max-sm:h-[calc(--spacing(10)*7+--spacing(2))]"
            />
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
            <div className="flex items-center gap-1">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  const today = new Date();
                  setDate(today);
                  setMonth(today);
                }}
              >
                <T context="jump the date picker to today's date">Today</T>
              </Button>
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={value === ""}
                onClick={() => onChange("")}
              >
                <T context="clear the chosen date and time">Clear</T>
              </Button>
            </div>
            <Button size="xs" variant="secondary" onClick={() => setOpen(false)}>
              <T context="close the date picker">Done</T>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
