import { getChanged, getPreview, getTouched, listAllSessions, listFiles, type SessionRef } from "./api";

/** The query of the hub session list. The sessions stream writes into it. */
export const ALL_SESSIONS_KEY = ["all-sessions"] as const;

export const SESSIONS_STALE_MS = 5000;

// No poll, no refocus read and no mount read once the data is in: the sessions stream keeps this query fresh, and a slow
// read must not overwrite newer stream data. A cold cache fetches once. A pull to refresh still reads it through invalidateQueries.
export const allSessionsQuery = () => ({
  queryKey: ALL_SESSIONS_KEY,
  queryFn: listAllSessions,
  staleTime: Infinity,
  refetchOnWindowFocus: false as const,
  retry: false as const,
});

export const touchedQuery = (host: string, instance: string, session: string) => ({
  queryKey: ["session-touched", host, instance, session] as readonly string[],
  queryFn: () => getTouched(host, instance, session),
  staleTime: SESSIONS_STALE_MS,
  refetchOnWindowFocus: true,
  retry: false as const,
});

export const changedQuery = (host: string, instance: string, session: string) => ({
  queryKey: ["session-changed", host, instance, session] as readonly string[],
  queryFn: () => getChanged(host, instance, session),
  staleTime: SESSIONS_STALE_MS,
  refetchOnWindowFocus: true,
  retry: false as const,
});

export const filesQuery = (ref: SessionRef, path: string, hidden: boolean) => ({
  queryKey: ["session-files", ref.host, ref.instance, ref.session, path, hidden] as const,
  queryFn: () => listFiles(ref, path, hidden),
  staleTime: SESSIONS_STALE_MS,
  refetchOnWindowFocus: true,
  retry: false as const,
});

// One read each time a file opens: no cache is kept once it closes.
export const previewQuery = (ref: SessionRef, path: string, abs = false) => ({
  queryKey: (abs
    ? ["session-preview", ref.host, ref.instance, ref.session, "abs", path]
    : ["session-preview", ref.host, ref.instance, ref.session, path]) as readonly string[],
  queryFn: () => getPreview(ref, path, { abs }),
  staleTime: 0,
  gcTime: 0,
  retry: false as const,
  refetchOnWindowFocus: false,
});
