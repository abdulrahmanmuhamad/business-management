"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiGet, type ApiRecord, type PageResult } from "./module-client-utils";

type DiscoveryStatus = "loading" | "ready" | "empty" | "exhausted" | "failed" | "stale";

export interface DiscoveryController {
  readonly items: readonly ApiRecord[];
  readonly query: string;
  readonly status: DiscoveryStatus;
  readonly hasMore: boolean;
  readonly setQuery: (value: string) => void;
  readonly search: () => void;
  readonly loadMore: () => void;
  readonly refresh: () => void;
}

function mergeUnique(previous: readonly ApiRecord[], incoming: readonly ApiRecord[]): readonly ApiRecord[] {
  const seen = new Set(previous.map((item) => String(item.id)));
  return [...previous, ...incoming.filter((item) => {
    const id = String(item.id);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  })];
}

export function useDiscovery(endpoint: string, kind: string, limit = 25, enabled = true,
  onFailure?: (error: unknown) => void, retainWhileRefreshing = false): DiscoveryController {
  const [items, setItems] = useState<readonly ApiRecord[]>([]);
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<DiscoveryStatus>("loading");
  const generation = useRef(0);

  const request = useCallback(async (reset: boolean, requestedQuery: string, requestedCursor: string | null) => {
    const current = ++generation.current;
    setStatus("loading");
    if (reset) {
      if (!retainWhileRefreshing) setItems([]);
      setCursor(null);
    }
    const parameters = new URLSearchParams({ kind, limit: String(limit) });
    if (requestedQuery !== "") parameters.set("q", requestedQuery);
    if (requestedCursor !== null) parameters.set("cursor", requestedCursor);
    try {
      const page = await apiGet<PageResult>(`${endpoint}?${parameters.toString()}`);
      if (generation.current !== current) return;
      const incoming = page.items ?? [];
      const next = typeof page.next_cursor === "string" ? page.next_cursor : null;
      setItems((previous) => reset ? mergeUnique([], incoming) : mergeUnique(previous, incoming));
      setCursor(next);
      setStatus(incoming.length === 0 && reset ? "empty" : next === null ? "exhausted" : "ready");
    } catch (error) {
      if (generation.current !== current) return;
      setCursor(null);
      setStatus(reset ? "failed" : "stale");
      onFailure?.(error);
    }
  }, [endpoint, kind, limit, onFailure, retainWhileRefreshing]);

  useEffect(() => {
    generation.current += 1;
    const handle=window.setTimeout(() => {
      setQuery("");
      setAppliedQuery("");
      if (enabled) void request(true, "", null);
      else {
        setItems([]);
        setCursor(null);
        setStatus("exhausted");
      }
    },0);
    return () => { generation.current += 1; window.clearTimeout(handle); };
  }, [enabled, request]);

  return {
    items,
    query,
    status,
    hasMore: cursor !== null,
    setQuery,
    search: () => {
      const normalized = query.trim();
      setAppliedQuery(normalized);
      void request(true, normalized, null);
    },
    loadMore: () => {
      if (cursor !== null && status !== "loading") void request(false, appliedQuery, cursor);
    },
    refresh: () => void request(true, appliedQuery, null)
  };
}

export function DiscoveryControls({ controller, label }: {
  readonly controller: DiscoveryController;
  readonly label: string;
}) {
  const message = controller.status === "loading" ? "Loading results..."
    : controller.status === "empty" ? "No authorized results."
      : controller.status === "exhausted" ? "All matching results loaded."
        : controller.status === "failed" ? "Results unavailable. Retry the search."
          : controller.status === "stale" ? "Results changed. Search again."
            : "More authorized results are available.";
  return (
    <div className="discovery-controls">
      <label className="form-field">
        <span>{label}</span>
        <span className="discovery-controls__row">
          <input value={controller.query} maxLength={100} onChange={(event) => controller.setQuery(event.target.value)} onKeyDown={(event) => {
            if (event.key === "Enter") { event.preventDefault(); controller.search(); }
          }} />
          <button className="module-button module-button--secondary" type="button" disabled={controller.status === "loading"} onClick={controller.search}>Search</button>
        </span>
      </label>
      <div className="discovery-controls__status">
        <small role="status">{message}</small>
        {controller.hasMore ? <button className="module-button module-button--secondary" type="button" disabled={controller.status === "loading"} onClick={() => window.setTimeout(controller.loadMore, 0)}>Load more</button> : null}
        {controller.status === "failed" || controller.status === "stale" ? <button className="module-button module-button--secondary" type="button" onClick={() => window.setTimeout(controller.refresh, 0)}>Retry</button> : null}
      </div>
    </div>
  );
}
