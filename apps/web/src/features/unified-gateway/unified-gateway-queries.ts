import { queryOptions } from "@tanstack/react-query";

import {
  desktopUnifiedGateway,
  type DesktopUnifiedGatewayMetrics,
  type DesktopUnifiedGatewayModelEntry,
  type DesktopUnifiedGatewayStatus,
} from "@/app/desktop-shell";

export const unifiedGatewayKeys = {
  all: ["unified-gateway"] as const,
  status: () => ["unified-gateway", "status"] as const,
  models: () => ["unified-gateway", "models"] as const,
  metrics: () => ["unified-gateway", "metrics"] as const,
};

export function unifiedGatewayStatusQueryOptions() {
  return queryOptions<DesktopUnifiedGatewayStatus | null>({
    queryKey: unifiedGatewayKeys.status(),
    queryFn: async () => {
      const api = desktopUnifiedGateway();
      if (!api) return null;
      return api.getStatus();
    },
    refetchInterval: (query) => {
      if (typeof document !== "undefined" && document.hidden) return false;
      const data = query.state.data;
      if (!data) return false;
      return data.running ? 2_500 : 8_000;
    },
    refetchIntervalInBackground: false,
    retry: false,
  });
}

export function unifiedGatewayModelsQueryOptions() {
  return queryOptions<readonly DesktopUnifiedGatewayModelEntry[]>({
    queryKey: unifiedGatewayKeys.models(),
    queryFn: async () => {
      const api = desktopUnifiedGateway();
      if (!api) return [];
      const models = await api.listModels();
      return Array.isArray(models) ? models : [];
    },
    refetchInterval: () => {
      if (typeof document !== "undefined" && document.hidden) return false;
      return 5_000;
    },
    refetchIntervalInBackground: false,
    retry: false,
  });
}

export function unifiedGatewayMetricsQueryOptions() {
  return queryOptions<DesktopUnifiedGatewayMetrics | null>({
    queryKey: unifiedGatewayKeys.metrics(),
    queryFn: async () => {
      const api = desktopUnifiedGateway();
      if (!api) return null;
      return api.getMetrics();
    },
    refetchInterval: () => {
      if (typeof document !== "undefined" && document.hidden) return false;
      return 5_000;
    },
    refetchIntervalInBackground: false,
    retry: false,
  });
}
