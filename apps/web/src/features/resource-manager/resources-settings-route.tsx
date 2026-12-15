import { SystemMonitorPage } from "@/features/system-monitor/system-monitor-page";

/** Direct alias route `/t/:tenantId/settings/resources` opening the Resources tab. */
export function ResourcesSettingsPage() {
  return <SystemMonitorPage defaultTab="resources" />;
}

export default ResourcesSettingsPage;
