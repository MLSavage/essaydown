import { useState } from "react";
import type { DocumentStore, ModeMutation } from "@essaydown/editor";

export interface Actions {
  /** Why the last action changed nothing, or null after one that went through. */
  readonly error: string | null;
  /** Dispatch a mutation on the store; false, with {@link error} set, when it threw. */
  readonly run: (mutation: ModeMutation) => boolean;
}

/** A panel's one route to the store (task 6.10): a mutation that refuses is reported in the panel. */
export function useActions(store: DocumentStore): Actions {
  const [error, setError] = useState<string | null>(null);
  const run = (mutation: ModeMutation): boolean => {
    try {
      store.getState().dispatch(mutation);
      setError(null);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
  };
  return { error, run };
}
