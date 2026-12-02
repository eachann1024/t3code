import { cn } from "~/lib/utils";

export type BotTakeoverBeaconTone = "needs_you" | "working" | "accepted" | "idle";

const STATIC_TONE_CLASS: Record<Exclude<BotTakeoverBeaconTone, "needs_you">, string> = {
  working: "bg-info",
  accepted: "bg-success",
  idle: "bg-muted-foreground/40",
};

export function BotTakeoverBeacon({
  tone,
  size = "sm",
  className,
}: {
  readonly tone: BotTakeoverBeaconTone;
  readonly size?: "sm" | "md";
  readonly className?: string | undefined;
}) {
  const sizeClass = size === "md" ? "size-2" : "size-1.5";
  if (tone === "needs_you") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "relative inline-flex shrink-0 items-center justify-center",
          sizeClass,
          className,
        )}
      >
        <span className="absolute inset-0 animate-bot-takeover-ping rounded-full bg-warning/75 motion-reduce:animate-none" />
        <span className={cn("relative rounded-full bg-warning", sizeClass)} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn("shrink-0 rounded-full", sizeClass, STATIC_TONE_CLASS[tone], className)}
    />
  );
}
