// SPDX-License-Identifier: Apache-2.0

import { type ComponentProps, lazy, Suspense, useState } from "react";
import type { DaemonOverviewProjection } from "../ipc/connectedProjections";
import type { WorkspaceChoice } from "../ipc/projectContext";
import type { DiffDocument, MarkdownDocumentAst, TransportAdapter } from "../ipc/types";
import type { Reading } from "../ipc/useIpcRead";
import type { ProjectSummaryItem } from "../spaces/shared";
import type { AgentTreePanel } from "./AgentTreePanel";
import type { ConnectionNoticeState } from "./HomeConnectionNotice";
import { Skeleton } from "./Skeleton";
import { SpaceErrorBoundary } from "./SpaceErrorBoundary";
import type { TimelinePanel } from "./TimelinePanel";
import "../styles/home-diagnostics.css";
import { t, useI18n } from "../i18n";

const HomeDiagnosticsContents = lazy(() =>
  import("./HomeDiagnosticsContents").then((module) => ({
    default: module.HomeDiagnosticsContents,
  })),
);

export type DiagnosticsProps = {
  status: ConnectionNoticeState;
  transport: TransportAdapter;
  refreshSignal: number;
  onRefresh: () => void;
  projectId: string | null;
  project: ProjectSummaryItem | null;
  projects: Reading<ProjectSummaryItem[]>;
  workspace: WorkspaceChoice | null;
  overview: Reading<DaemonOverviewProjection>;
  initialReportAst: MarkdownDocumentAst | null;
  demo: { diff: DiffDocument | null; reportAst: MarkdownDocumentAst | null } | null;
  agentTree: ComponentProps<typeof AgentTreePanel>;
  timeline: Pick<
    ComponentProps<typeof TimelinePanel>,
    "onSelectEvent" | "selectedEventId" | "totalEvents"
  >;
  active?: boolean;
};

export function HomeDiagnostics(props: DiagnosticsProps) {
  useI18n();
  const [opened, setOpened] = useState(false);
  const [isOpen, setIsOpen] = useState(false);

  return (
    <details
      className="shell-inspection home-diagnostics"
      onToggle={(event) => {
        const nextOpen = event.currentTarget.open;
        setIsOpen(nextOpen);
        if (nextOpen) setOpened(true);
      }}
    >
      <summary data-testid="home-diagnostics-disclosure-etat-du-systeme-et-activite">
        {t("ui.components.HomeDiagnostics.etat_du_systeme_et_activite__6af861")}
      </summary>
      {opened ? (
        <SpaceErrorBoundary
          spaceLabel={t("ui.components.HomeDiagnostics.le_diagnostic_systeme_cef1ec")}
          resetKey={`${props.projectId ?? "all"}/${props.workspace?.id ?? "project"}`}
        >
          <Suspense
            fallback={
              <Skeleton
                variant="space"
                label={t("ui.components.HomeDiagnostics.ouverture_du_diagnostic_89adfe")}
              />
            }
          >
            <HomeDiagnosticsContents
              key={`${props.projectId ?? "all"}/${props.workspace?.id ?? "project"}`}
              {...props}
              active={isOpen}
            />
          </Suspense>
        </SpaceErrorBoundary>
      ) : null}
    </details>
  );
}
