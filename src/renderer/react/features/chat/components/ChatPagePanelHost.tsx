import type { ChatPagePanel } from "./ChatPageNavigation";
import { ScheduledTasksPanel } from "../../scheduler/ScheduledTasksPanel";

export function ChatPagePanelHost({
  panel,
  onPickWorkspace,
  onOpenSession,
}: {
  panel: ChatPagePanel;
  onPickWorkspace: () => Promise<{ ok: boolean; path?: string; displayName?: string; error?: string }>;
  onOpenSession: (sessionId: string) => void;
}) {
  switch (panel) {
    case "scheduledTasks": return <ScheduledTasksPanel onPickWorkspace={onPickWorkspace} onOpenSession={onOpenSession} />;
  }
}
