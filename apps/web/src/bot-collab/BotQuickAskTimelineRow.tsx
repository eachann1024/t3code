import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Loader2Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { escalateBotQuickAsk } from "./botCollabClient";
import type { BotTimelineRecord } from "./types";

export function BotQuickAskTimelineRow(props: {
  readonly environmentId: EnvironmentId;
  readonly record: BotTimelineRecord;
}) {
  const { environmentId, record } = props;
  const gt = useGT();
  const [sending, setSending] = useState(false);

  const handleEscalate = async () => {
    if (sending) return;
    setSending(true);
    try {
      await escalateBotQuickAsk(environmentId, {
        botId: record.botId,
        timelineRecordId: record.id,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Failed to send to main"),
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end">
        <div className="min-w-0 max-w-[80%] whitespace-pre-wrap break-words rounded-2xl bg-message p-3 text-sm text-message-foreground">
          {record.title}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        {record.status === "loading" ? (
          <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
            <Loader2Icon className="size-3.5 animate-spin" />
            <span>{gt("Thinking...")}</span>
          </div>
        ) : record.status === "error" ? (
          <>
            <div className="whitespace-pre-wrap text-sm leading-relaxed text-destructive">
              {record.detail ?? gt("Something went wrong.")}
            </div>
            <div>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={sending}
                onClick={() => void handleEscalate()}
              >
                {sending ? gt("Sending...") : gt("Send to main")}
              </Button>
            </div>
          </>
        ) : (
          <>
            {record.detail ? (
              <div className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
                {record.detail}
              </div>
            ) : null}
            {record.status === "escalated" ? (
              <div className="text-xs text-muted-foreground">{gt("Queued for main")}</div>
            ) : record.status === "done" ? (
              <div>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={sending}
                  onClick={() => void handleEscalate()}
                >
                  {sending ? gt("Sending...") : gt("Send to main")}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
