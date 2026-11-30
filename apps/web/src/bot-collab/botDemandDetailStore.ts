import { create } from "zustand";

/** The demand whose side detail is open, and the Bot conversation it opens over. */
interface BotDemandDetailState {
  readonly open: { readonly homeThreadKey: string; readonly demandKey: string } | null;
  readonly show: (homeThreadKey: string, demandKey: string) => void;
  readonly close: () => void;
}

export const useBotDemandDetailStore = create<BotDemandDetailState>((set) => ({
  open: null,
  show: (homeThreadKey, demandKey) => set({ open: { homeThreadKey, demandKey } }),
  close: () => set({ open: null }),
}));
