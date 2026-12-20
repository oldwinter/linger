import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { WorkItemCreateDialog } from "@/features/work-items/work-item-create-dialog";
import { commonMessages as c } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { commitmentMessages as m } from "./commitments.messages";
import {
  collect,
  isFollowUp,
  ledgerKey,
  mergeMention,
  readLedger,
  reconcileLedger,
  saveLedger,
  type Commitment,
} from "./ledger";
import { RecordCard } from "./record";
import { SourcePicker } from "./source-picker";

const views = ["review", "mine", "waiting", "archive"] as const;
type View = (typeof views)[number];
const empty = {
  review: m.emptyReview,
  mine: m.emptyMine,
  waiting: m.emptyWaiting,
  archive: m.emptyArchive,
};

function viewOf(row: Commitment): View {
  return row.status === "active"
    ? row.lane
    : row.status === "review"
      ? "review"
      : "archive";
}

function read(key: string) {
  try {
    return readLedger(key);
  } catch {
    return null;
  }
}

export default function CommitmentDialog({
  accountId,
  actorId,
  tenantId,
  rooms,
  onClose,
}: {
  accountId: string;
  actorId: string;
  tenantId: string;
  rooms: TeamHubRoomListItem[];
  onClose: () => void;
}) {
  const t = useT();
  const key = ledgerKey(accountId, tenantId, actorId);
  const [saved, setSaved] = useState(() => read(key));
  const [unsaved, setUnsaved] = useState<Commitment[]>();
  const rows = unsaved ?? saved ?? [];
  const [view, setView] = useState<View>(() =>
    rows.find((r) => r.status === "review")
      ? "review"
      : rows[0]
        ? viewOf(rows[0])
        : "review",
  );
  const [picker, setPicker] = useState<"scan" | Commitment>();
  const [task, setTask] = useState<Commitment>();
  const [notice, setNotice] = useState(false);
  const visible = rows.filter((r) => viewOf(r) === view);
  function save(next: Commitment[]) {
    if (!saved) return;
    setNotice(false);
    try {
      saveLedger(key, saved, next);
      setSaved(next);
      setUnsaved(undefined);
    } catch {
      setUnsaved(next);
    }
  }
  function retrySave() {
    if (!saved || !unsaved) return;
    const latest = read(key);
    if (!latest) return;
    const merged =
      JSON.stringify(latest) === JSON.stringify(saved)
        ? unsaved
        : reconcileLedger(saved, latest, unsaved);
    setNotice(false);
    try {
      saveLedger(key, latest, merged);
      setSaved(merged);
      setUnsaved(undefined);
    } catch {
      setSaved(latest);
      setUnsaved(merged);
    }
  }
  function update(next: Commitment) {
    save(rows.map((r) => (r.id === next.id ? next : r)));
    if (visible.length <= 1 || view === "archive") setView(viewOf(next));
  }
  return (
    <>
      <ModalDialog
        onClose={onClose}
        onCancel={picker ? () => setPicker(undefined) : onClose}
        title={t(m.title)}
        headerActions={
          saved && !picker ? (
            <Button
              size="compact"
              tone="primary"
              onClick={() => setPicker("scan")}
            >
              {t(m.find)}
            </Button>
          ) : undefined
        }
        description={t(m.privacy)}
        size="lg"
      >
        <div className="space-y-4 px-4 py-4 text-sm text-foreground sm:px-5">
          {!saved ? (
            <div role="alert">
              {t(m.storageFailed)}{" "}
              <Button size="compact" onClick={() => setSaved(read(key))}>
                {t(c.retry)}
              </Button>
            </div>
          ) : picker ? (
            <SourcePicker
              tenantId={tenantId}
              actorId={actorId}
              rooms={rooms}
              replyTo={picker === "scan" ? undefined : picker}
              onCancel={() => setPicker(undefined)}
              onDrafts={(drafts) => {
                save(collect(rows, drafts));
                setPicker(undefined);
                setView("review");
                setNotice(true);
              }}
              onReply={(evidence) => {
                if (
                  picker !== "scan" &&
                  isFollowUp(picker, evidence, actorId)
                ) {
                  update({ ...picker, evidence });
                  setPicker(undefined);
                }
              }}
            />
          ) : (
            <>
              <div className="grid grid-cols-2 gap-1 sm:flex sm:flex-wrap">
                {views.map((tab) => (
                  <Button
                    key={tab}
                    size="compact"
                    aria-pressed={view === tab}
                    tone={view === tab ? "subtle" : "ghost"}
                    onClick={() => {
                      setView(tab);
                      setNotice(false);
                    }}
                  >
                    {t(m[tab])}{" "}
                    <span className="ml-1 tabular-nums text-muted-foreground">
                      {rows.filter((r) => viewOf(r) === tab).length}
                    </span>
                  </Button>
                ))}
              </div>
              {unsaved && (
                <div role="alert">
                  {t(m.saveFailed)}{" "}
                  <Button size="compact" onClick={retrySave}>
                    {t(m.retrySave)}
                  </Button>
                </div>
              )}
              {notice && (
                <p role="status" className="text-xs text-muted-foreground">
                  {t(m.found)}
                </p>
              )}
              {visible.length === 0 ? (
                <p className="mx-auto max-w-sm py-8 text-center text-muted-foreground">
                  {t(empty[view])}
                </p>
              ) : (
                <div>
                  {visible.map((row) => (
                    <RecordCard
                      key={row.id}
                      row={row}
                      rows={rows}
                      tenantId={tenantId}
                      onClose={onClose}
                      update={update}
                      onTask={() => setTask(row)}
                      onLink={() => setPicker(row)}
                      onMerge={(id) => {
                        save(mergeMention(rows, row.id, id));
                        const target = rows.find((r) => r.id === id);
                        if (target) setView(viewOf(target));
                      }}
                      onForget={() => save(rows.filter((r) => r.id !== row.id))}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </ModalDialog>
      {task &&
        task.lane === "mine" &&
        task.status === "active" &&
        !task.taskId && (
          <WorkItemCreateDialog
            tenantId={tenantId}
            rooms={rooms}
            assigneeActorIds={[actorId]}
            initial={{
              title: task.action,
              description: task.due ? t(m.taskDue, { date: task.due }) : "",
              originRoomId: "",
            }}
            onClose={() => setTask(undefined)}
            onCreated={(item) => update({ ...task, taskId: item.id })}
          />
        )}
    </>
  );
}
