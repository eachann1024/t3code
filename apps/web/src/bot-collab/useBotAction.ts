import { useGT } from "gt-react";
import { useRef, useState } from "react";

import { toastManager } from "../components/ui/toast";

/** Runs one owner action against the server; a second click waits for the first and a failure says why. */
export function useBotAction(errorTitle?: string) {
  const gt = useGT();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: errorTitle ?? gt("Failed to update bot"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
    pending.current = false;
    setBusy(false);
  };
  return { busy, run };
}
