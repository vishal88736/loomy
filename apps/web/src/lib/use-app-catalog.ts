"use client";
/** Share one owner-scoped catalog request across Apps and every visible workflow card. */
import { useQuery } from "@tanstack/react-query";
import type { CatalogEntry } from "@loomy/contracts";
import type { ApiClient } from "./api";

export function useAppCatalog(api: ApiClient) {
  return useQuery({
    queryKey: ["app-catalog"],
    queryFn: ({ signal }) => api.json<CatalogEntry[]>("/catalog", { signal }),
    staleTime: 15_000,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    retry: false,
  });
}
