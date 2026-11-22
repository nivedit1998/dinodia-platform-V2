"use client";

import { useCallback, useState } from "react";
import { useSearchParams } from "next/navigation";

/**
 * A string kept in the page URL (?key=value) so filters and selections survive
 * refresh, can be shared as a link and do not add Back-button entries.
 * Callers must render inside a <Suspense> boundary (useSearchParams).
 */
export function useQueryState(key: string, fallback = ""): [string, (next: string) => void] {
  const params = useSearchParams();
  const [value, setValue] = useState(params.get(key) ?? fallback);
  const update = useCallback((next: string) => {
    setValue(next);
    const url = new URL(window.location.href);
    if (next && next !== fallback) url.searchParams.set(key, next); else url.searchParams.delete(key);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }, [key, fallback]);
  return [value, update];
}
