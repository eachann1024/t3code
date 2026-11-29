import { useGT } from "gt-react";
import { useState } from "react";

import { toastManager } from "../components/ui/toast";

/** Runs one owner action against the server; a second click waits for the first and a failure says why. */
export function useBotAction() {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Failed to update bot"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
    setBusy(false);
  };
  return { busy, run };
}
