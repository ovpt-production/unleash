// SPDX-License-Identifier: Apache-2.0
// M328 permanent static guard: enforces 100% data-testid coverage on active Unleash UI surfaces,
// 100% preservation of frozen historical data-testid values, 0 PII/secret patterns, and 0 new static duplicates.

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const GUI_RENDERER_ROOT = path.resolve(import.meta.dirname, "../..");
const SRC_ROOT = path.join(GUI_RENDERER_ROOT, "src");
const REPO_ROOT = path.resolve(GUI_RENDERER_ROOT, "../..");

const FROZEN_STATIC_DATA_TESTIDS: readonly string[] = [
  "accept-step-requirements-hint",
  "action-inbox-close",
  "action-inbox-drawer",
  "action-inbox-empty",
  "action-inbox-feedback",
  "action-inbox-overlay",
  "active-budget-summary",
  "agent-filter-input",
  "agent-hierarchy-graph",
  "agent-revoke-notice",
  "agent-task-resolved-revision",
  "agent-tasks-source-error",
  "agent-tree-scroll",
  "agent-tree-summary-badges",
  "agents-command-feedback",
  "agents-empty-state",
  "agents-error-state",
  "agents-filter-empty-state",
  "agents-mission-command-target",
  "ai-logic-assist-apply",
  "ai-logic-assist-cancel",
  "ai-logic-assist-diff",
  "ai-logic-assist-explanation-badge",
  "ai-logic-assist-fallback",
  "ai-logic-assist-modal",
  "ai-logic-assist-patch-source",
  "ai-logic-assist-readonly",
  "ai-logic-assist-recalculating",
  "ai-logic-assist-trigger",
  "aifm-skill-filtered-out-notice",
  "aifm-skill-missing-notice",
  "aifm-skills-check-timestamp",
  "aifm-skills-empty",
  "aifm-skills-external-cta",
  "aifm-skills-grid",
  "aifm-skills-read-error",
  "aifm-skills-readonly-note",
  "aifm-skills-refresh",
  "aifm-skills-search-empty",
  "aifm-skills-sync-badge",
  "aifm-skills-truncated-notice",
  "aifm-skills-view",
  "aifm-skills-write-failed-warning",
  "aiguard-resolved-banner",
  "aiguard-resume-action",
  "app-boot-fallback",
  "app-live-status",
  "approval-concurrent-notice",
  "approval-examine-last-activity",
  "approval-examine-operation",
  "approval-examine-panel",
  "approval-examine-requested-at",
  "approval-examine-workspace",
  "approval-target-missing-notice",
  "approvals-truncation-warning",
  "assign-scope-no-account",
  "automation-catalog-error",
  "automation-catalog-truncated-warning",
  "automation-draft-uuid-details",
  "automation-evaluation-summary",
  "automation-inline-csv-import",
  "automation-inline-csv-input",
  "automation-inline-csv-status",
  "backup-check-warning",
  "backup-command-lock-banner",
  "backup-integrity-verified",
  "backup-validation-pending-badge",
  "backups-catalog-error",
  "backups-disconnected-hint",
  "budget-allocation-chart",
  "budget-authority-status",
  "budget-chart-source-caption",
  "budget-concurrency-presets",
  "budget-current-limit",
  "budget-preview-limit",
  "budget-profiles-error",
  "budget-profiles-loading",
  "budget-save-all",
  "budget-usd-equivalent",
  "budget-usd-presets",
  "capacity-authority-status",
  "capacity-configured-pill",
  "capacity-gauge-chart",
  "capacity-limit-error",
  "chat-active-skill-banner",
  "chat-dam-open-scribe",
  "chat-dam-publish-status",
  "chat-enterprise-choice-lost",
  "chat-enterprise-model-list",
  "chat-enterprise-model-picker",
  "chat-enterprise-pinned-lost",
  "chat-export-error",
  "chat-history-all-projects-toggle",
  "chat-history-mobile-drawer",
  "chat-history-project-badge",
  "chat-isolated-new-unknowns-banner",
  "chat-j0-quickstart",
  "chat-mission-reply-inline",
  "chat-mission-thread-banner",
  "chat-model-qualified-notice",
  "chat-model-qualify-inline",
  "chat-model-recovery-banner",
  "chat-model-switch-recommended",
  "chat-models-refresh",
  "chat-older-pages-error",
  "chat-open-mission-btn",
  "chat-profile-admin",
  "chat-publish-dam-btn",
  "chat-quick-model-trigger",
  "chat-quickstart-dismiss",
  "chat-quickstart-inline-project-form",
  "chat-quickstart-inline-project-input",
  "chat-quickstart-inline-project-submit",
  "chat-quickstart-step-project",
  "chat-quickstart-step-prompt",
  "chat-quickstart-step-tools",
  "chat-quickstart-toggle",
  "chat-ref-category-filters",
  "chat-ref-confirm-multi",
  "chat-ref-multi-list",
  "chat-skill-issue-banner",
  "chat-suggestion-confirm",
  "chat-suspended-profiles-notice",
  "chat-tracked-unknown-banner",
  "chat-turn-retry-direct",
  "cloud-provider-aiguard-link",
  "cloud-provider-enterprise-locked",
  "codemirror-diff-host",
  "command-palette-dialog",
  "command-palette-footer",
  "command-palette-show-all-groups",
  "command-palette-truncated-notice",
  "comparison-error-pagination",
  "comparison-snapshot-error",
  "connected-home-summary",
  "connection-detail-body",
  "connection-popover-panel",
  "connection-popover-trigger",
  "connection-status-badge",
  "connector-account-unresolved",
  "connector-clear-unresolved-account",
  "connector-connection-remediation",
  "connector-connection-tracker",
  "connector-consent-instructions",
  "connector-consent-link",
  "connector-failure-reason-code",
  "connector-notion-empty-help",
  "connector-refs-error",
  "connector-resources-error",
  "connector-resources-load-more",
  "connector-setup-disabled-reason",
  "connector-sync-inactive-notice",
  "connectors-folder-accounts-error",
  "connectors-folder-accounts-loading",
  "connectors-folder-requires-account",
  "connectors-folder-unresolved-account",
  "connectors-k8s-workspace-note",
  "csv-file-read-error",
  "csv-file-reading-status",
  "csv-grid-pagination",
  "csv-interactive-editor",
  "csv-max-rows-source",
  "csv-raw-text-deferred",
  "csv-restore-error",
  "csv-restored-revision",
  "csv-revision-reload-button",
  "csv-revision-stale-notice",
  "csv-revision-summary",
  "csv-row-undo-banner",
  "csv-run-report",
  "csv-validation-issues",
  "daemon-mode-badge",
  "data-workspace-scope-badge",
  "data-workspace-scope-select",
  "demo-mode-banner",
  "demo-runtime-mode-card",
  "dependency-direct-loading",
  "dependency-direct-missing",
  "dependency-peers-error",
  "diagnostics-report-snapshot-error",
  "diagnostics-reports-error",
  "diagnostics-terminals-error",
  "diff-change-counter",
  "diff-change-nav",
  "diff-column-headers",
  "diff-empty-state",
  "diff-error-state",
  "diff-layout-toggle",
  "diff-unified-view",
  "direct-conversation-error",
  "direct-conversation-wrong-mission",
  "direct-goal-read-error",
  "direct-goal-wrong-project",
  "disconnect-no-extra-detail",
  "discovery-capability-note",
  "discovery-intent-stale",
  "discovery-justification-origin-notice",
  "discovery-receipt-error",
  "discovery-recorded-intent",
  "discovery-results-summary",
  "discovery-return-to-studio",
  "display-diagnostic-ipc-toggle",
  "display-storage-warning",
  "draft-discovery-status",
  "enterprise-budget-summary",
  "enterprise-capacity-back-models",
  "enterprise-capacity-route-view",
  "enterprise-guard-aiguard-link",
  "enterprise-guard-summary",
  "enterprise-inactive-models-list",
  "enterprise-inactive-models-section",
  "enterprise-models-aiguard-link",
  "enterprise-models-default-outside-limit",
  "enterprise-models-error",
  "enterprise-models-error-retry",
  "enterprise-models-fallback-notice",
  "enterprise-models-fallback-partial",
  "enterprise-models-list",
  "enterprise-models-load-more-fallback",
  "enterprise-models-panel",
  "enterprise-models-refresh",
  "enterprise-models-truncated-notice",
  "enterprise-quota-actions",
  "enterprise-quota-summary",
  "evaluation-stale-badge",
  "global-health-connection-details",
  "global-health-enterprise-providers-link",
  "global-health-freshness",
  "global-health-pill",
  "global-health-popover",
  "global-health-reconnect",
  "global-health-refresh",
  "global-health-status-guard",
  "global-health-status-models",
  "global-health-status-unleash",
  "global-health-tone-guard",
  "global-health-tone-models",
  "global-health-tone-unleash",
  "global-health-web-footer",
  "guard-approval-operation-summary",
  "guard-approval-workspace-badge",
  "guard-endpoint-error",
  "guard-isolation-scope",
  "guard-secret-refs-empty",
  "guard-secret-refs-error",
  "guard-secret-refs-loading",
  "guided-applied-banner",
  "guided-draft-status-strip",
  "guided-local-edits-undo",
  "guided-new-draft-confirm-dialog",
  "guided-preview-saved-revision-note",
  "guided-preview-unsaved-warning",
  "guided-preview-validation-required",
  "guided-profiles-error",
  "guided-profiles-truncated-note",
  "guided-project-switch-notice",
  "guided-readonly-banner",
  "guided-receipt-rejected-alert",
  "guided-resume-error",
  "guided-resume-loading",
  "guided-save-hidden-template-blocked",
  "guided-setup-recovery-alert",
  "guided-technical-details",
  "guided-template-hidden-selection",
  "guided-template-readonly-note",
  "guided-validation-diagnostics",
  "guided-validation-error",
  "hector-handoff-banner",
  "hector-handoff-return-link",
  "hierarchy-ancestors-truncated",
  "hierarchy-direct-agent-loading",
  "hierarchy-direct-agent-missing",
  "hierarchy-inspector",
  "hierarchy-search-truncated",
  "human-user-menu",
  "inline-revise-panel",
  "inline-revise-readonly-preview",
  "inspector-agent",
  "inspector-drawer-panel",
  "inspector-event",
  "inspector-toggle-button",
  "integration-oid-error",
  "integration-reads-error",
  "integration-resolved-mission",
  "jump-to-report-reader",
  "knowledge-capability-denied-message",
  "knowledge-connector-reauth-banner",
  "knowledge-demo-diff-note",
  "knowledge-index-unavailable-banner",
  "knowledge-no-connector-message",
  "knowledge-pagination-recovery",
  "knowledge-reauth-done",
  "knowledge-refresh-results",
  "knowledge-retry-index",
  "knowledge-scribe-link",
  "local-provider-k8s-blocked",
  "logout-propagation-notice",
  "maintenance-k8s-managed-notice",
  "maintenance-purge-scope-box",
  "maintenance-retention-details",
  "maintenance-retention-error",
  "managed-models-aifm-notice",
  "markdown-ast-report",
  "missing-invocation-alert",
  "missing-mission-alert",
  "missing-worktree-alert",
  "mission-decisions-readonly-notice",
  "missions-empty-guidance",
  "mobile-drawer-account",
  "mobile-drawer-add-workspace",
  "mobile-drawer-brand",
  "mobile-drawer-confined-scope",
  "mobile-drawer-context",
  "mobile-drawer-context-controls",
  "mobile-drawer-create-project",
  "mobile-drawer-git-folder",
  "mobile-drawer-logout",
  "mobile-drawer-return-link",
  "mobile-drawer-tour-trigger",
  "mobile-drawer-utilities",
  "model-combobox-custom-input",
  "model-combobox-custom-toggle",
  "model-combobox-listbox",
  "model-combobox-search",
  "model-combobox-trigger",
  "model-cost-chart",
  "model-policy-versions-status",
  "native-secret-status",
  "nav-advanced-container",
  "nav-advanced-section",
  "nav-advanced-toggle",
  "nav-primary-section",
  "nav-settings-footer",
  "notion-connectors-error",
  "notion-connectors-loading",
  "oidc-end-session-link",
  "oidc-end-session-notice",
  "overview-activity-chart",
  "overview-activity-empty",
  "overview-blocked-runs-alert",
  "overview-capacity-card",
  "overview-daemon-counters",
  "overview-models-scope",
  "overview-organization",
  "overview-resume-run-meta",
  "ovpt-app-switcher-badge",
  "ovpt-app-switcher-menu",
  "ovpt-app-switcher-trigger",
  "ovpt-guided-tour",
  "ovpt-tour-callout",
  "ovpt-tour-close",
  "ovpt-tour-next",
  "ovpt-tour-popover",
  "ovpt-tour-prev",
  "ovpt-tour-skip",
  "ovpt-tour-spotlight",
  "ovpt-tour-step-counter",
  "ovpt-version-badge",
  "ovpt-version-copy",
  "ovpt-version-popover",
  "ovpt-version-product",
  "ovpt-version-release",
  "ovpt-version-revision",
  "parity-active-stream-bar",
  "parity-command-in-flight-notice",
  "parity-expert-mode-toggle",
  "parity-guided-actions",
  "parity-project-fieldset",
  "parity-raw-catalog",
  "parity-readonly-notice",
  "parity-sensitive-confirm",
  "parity-stream-cursor-badge",
  "parity-stream-notice",
  "persistent-workspace-badge",
  "persistent-workspace-banner",
  "persistent-workspace-c14-pill",
  "persistent-workspace-card",
  "persistent-workspace-dir",
  "persistent-workspace-guard-pill",
  "persistent-workspace-label",
  "persistent-workspace-quick-ctas",
  "persistent-workspace-return-link",
  "persistent-workspace-storage-caption",
  "persistent-workspace-storage-gauge",
  "persistent-workspace-wake-link",
  "project-detail-load-more-goals",
  "project-sources-error",
  "provider-analytics-disclosure",
  "provider-analytics-stale-notice",
  "provider-fleet-chart",
  "provider-fleet-page-scope",
  "provider-missing-scope-project",
  "provider-missing-target",
  "provider-missing-url-profile",
  "provider-profiles-error",
  "provider-profiles-retry",
  "provider-qualified-summary",
  "provider-revoked-target-notice",
  "provider-suspended-profiles",
  "provider-suspended-target-notice",
  "provider-wizard-aiguard-link",
  "provider-wizard-auto-test-default",
  "provider-wizard-back",
  "provider-wizard-cleanup-error",
  "provider-wizard-empty-presets",
  "provider-wizard-endpoint",
  "provider-wizard-enterprise-locked",
  "provider-wizard-modal",
  "provider-wizard-name",
  "provider-wizard-next",
  "provider-wizard-open",
  "provider-wizard-openrouter-free-notice",
  "provider-wizard-pricing-summary",
  "provider-wizard-remote-tls-note",
  "provider-wizard-save",
  "provider-wizard-saving-status",
  "provider-wizard-selected-summary",
  "provider-wizard-step-1",
  "provider-wizard-step-2",
  "provider-wizard-step-3",
  "provider-wizard-step-reset-notice",
  "provider-wizard-step2-error",
  "provider-wizard-test-detect",
  "publish-artifact-dam-btn",
  "publish-prerequisites-hint",
  "publish-version-warning",
  "q20-guide-heading",
  "q20-other-templates",
  "query-refreshing-status",
  "read-only-recovery-card",
  "readonly-models-notice",
  "real-target-eval-warning",
  "real-target-readonly-note",
  "receipt-create-partial-reconcile-note",
  "receipt-inspection-error",
  "receipt-inspection-loading",
  "reconcile-evidence-catalog-error",
  "reconcile-evidence-picker",
  "reconcile-process-mismatch",
  "reconcile-sources-warning",
  "recovery-last-checked",
  "recovery-read-error",
  "recovery-truncation-warning",
  "registry-preview-export-action-hint",
  "registry-preview-export-notice",
  "registry-preview-inline-note",
  "remote-access-disclosure",
  "remote-access-wizard",
  "remote-actor-badge",
  "remote-auth-error",
  "remote-auth-gate",
  "remote-auth-oidc-button",
  "remote-auth-oidc-manual-fallback",
  "remote-auth-oidc-panel",
  "remote-auth-otp-form",
  "remote-auth-password-form",
  "remote-auth-password-toggle",
  "remote-auth-proxy-panel",
  "remote-auth-retry-button",
  "remote-auth-retry-feedback",
  "remote-auth-sso-fallback-notice",
  "remote-auth-sso-loading",
  "remote-auth-submit",
  "remote-auth-theme-toggle",
  "remote-auth-workspace-return-link",
  "remote-copy-feedback",
  "remote-logout-button",
  "remote-mode-limits",
  "remote-proxy-session-note",
  "remote-readonly-banner",
  "remote-select-command",
  "remote-session-controls",
  "remote-unauthenticated-banner",
  "repair-draft-created",
  "repair-target-not-loaded-yet",
  "report-compare-previous",
  "report-dam-open-scribe",
  "report-dam-publish-status",
  "report-demo-create-notice",
  "report-demo-provenance-notice",
  "report-discuss-chat",
  "report-empty-state",
  "report-error-state",
  "report-expand-toggle",
  "report-export-copy-error",
  "report-export-disabled-hint",
  "report-export-download-error",
  "report-export-download-notice",
  "report-export-local-fallback",
  "report-export-ready",
  "report-hector-ingest-status",
  "report-hector-open-mission",
  "report-inspect-timeline",
  "report-reader-subtitle",
  "report-scroll-more-hint",
  "report-send-to-hector",
  "reports-empty-launch-mission",
  "reports-empty-state",
  "reports-window-pagination",
  "resolve-evidence-catalog-error",
  "resolve-evidence-picker",
  "resolve-outcome-helper",
  "restore-backup-confirmation",
  "restore-confirm-cancelled-notice",
  "restored-context-fallback-notice",
  "return-to-report-list",
  "revise-conflict-compare",
  "role-selected-skill-summary",
  "role-selection-ambiguous",
  "role-selection-qualification",
  "role-skill-ineligible-notice",
  "role-skill-required-notice",
  "run-committed-plan",
  "run-foreach-progress",
  "run-start-outcome-unknown",
  "secret-already-revoked-note",
  "secrets-aiguard-providers-link",
  "secrets-error-pagination",
  "secrets-pagination",
  "secrets-partial-note",
  "selected-backup-summary",
  "selected-profile-revoked-notice",
  "session-expired-notice",
  "settings-connectors-draft-banner",
  "settings-connectors-host",
  "settings-flat-nav",
  "setup-preview-panel",
  "shell-context-block-git",
  "shell-context-block-project",
  "shell-context-block-scope",
  "shell-context-popover",
  "shell-context-scope-summary",
  "shell-context-trigger",
  "skill-discovery-requirement-notice",
  "skill-draft-enterprise-notice",
  "skill-draft-handoff-restored",
  "skill-draft-read-error",
  "skill-draft-read-loading",
  "skill-draft-read-mismatch",
  "skill-draft-retry-read",
  "skill-draft-revert-server",
  "skill-global-receipt-notice",
  "skill-inline-discovery-btn",
  "skill-inline-discovery-status",
  "skill-open-discovery-btn",
  "skill-promote-aifm-btn",
  "skill-promote-aifm-link",
  "skill-promote-aifm-status",
  "skill-registry-entry-id",
  "skill-validation-checking-notice",
  "skill-validation-failed-alert",
  "skill-validation-required-notice",
  "skill-validation-verdict-error",
  "skill-verify-and-publish",
  "skip-to-main",
  "stale-lineage-alert",
  "stale-lineage-refresh-error",
  "stale-lineage-refresh-loading",
  "stale-lineage-reset-button",
  "step-id-format-hint",
  "step-revision-format-hint",
  "structured-detail-close",
  "structured-detail-modal",
  "structured-detail-open-event",
  "structured-detail-open-guard",
  "structured-detail-open-run",
  "structured-detail-raw",
  "studio-active-scope",
  "studio-clear-roles-filter",
  "studio-clear-skills-filter",
  "studio-mode-resolving",
  "studio-roles-error-pagination",
  "studio-skills-error-pagination",
  "suite-inbound-return-banner",
  "suite-inbound-return-link",
  "suspend-global-scope-notice",
  "suspend-readonly-notice",
  "suspend-resolved-target",
  "terminal-command-lock-banner",
  "terminal-consultative-notice",
  "terminal-continuous-log",
  "terminal-control-status-badge",
  "terminal-demo-provenance-notice",
  "terminal-dimensions-error",
  "terminal-empty-state",
  "terminal-emulator-fallback-notice",
  "terminal-history-mode-badge",
  "terminal-log-back-live",
  "terminal-target-missing",
  "terminal-url-target-missing",
  "terminals-auto-lease-hint",
  "terminals-empty-choose-project",
  "terminals-open-settings-backups",
  "terminals-pty-input",
  "theme-toggle",
  "timeline-cache-counter",
  "timeline-degraded-recent",
  "timeline-demo-stream-status",
  "timeline-disconnected",
  "timeline-empty",
  "timeline-error",
  "timeline-event-lookup-status",
  "timeline-event-not-found",
  "timeline-filter-input",
  "timeline-implicit-target-badge",
  "timeline-inline-open-detail",
  "timeline-inline-preview",
  "timeline-refreshing",
  "timeline-scroll",
  "timeline-severity-indicator",
  "timeline-waiting",
  "toast-viewport",
  "topbar-action-inbox-badge",
  "topbar-action-inbox-trigger",
  "topbar-add-workspace-trigger",
  "topbar-inline-create-project-form",
  "topbar-inline-project-input",
  "topbar-inline-project-submit",
  "topbar-new-project-trigger",
  "topbar-tour-trigger",
  "topbar-workspace-add-modal",
  "unknown-route-banner",
  "web-auth-probe-theme-toggle",
  "web-logout-error-banner",
  "wizard-submission-tracker",
  "workflow-active-step-callout",
  "workflow-auto-bound-badge",
  "workflow-backup-download-error",
  "workflow-backup-download-started",
  "workflow-clone-button",
  "workflow-collapse-all",
  "workflow-draft-conflict-panel",
  "workflow-drafts-catalog-status",
  "workflow-drafts-receipt-inconclusive",
  "workflow-drafts-runs-empty",
  "workflow-drafts-runs-error",
  "workflow-drafts-runs-loading",
  "workflow-drafts-runs-loadmore-error",
  "workflow-dry-run-button",
  "workflow-dry-run-card",
  "workflow-expand-all",
  "workflow-export-json",
  "workflow-export-markdown",
  "workflow-graph-follow-toggle",
  "workflow-graph-inspector",
  "workflow-import-error",
  "workflow-import-json-toggle",
  "workflow-import-origin",
  "workflow-import-panel",
  "workflow-import-submit",
  "workflow-import-textarea",
  "workflow-inline-csv-error",
  "workflow-inline-csv-import",
  "workflow-inline-csv-input",
  "workflow-inline-csv-valid",
  "workflow-inline-step-logs",
  "workflow-launch-now-btn",
  "workflow-live-steps-strip",
  "workflow-missing-url-version",
  "workflow-mode-automations",
  "workflow-mode-drafts",
  "workflow-one-click-pipeline",
  "workflow-one-click-status",
  "workflow-preserved-local-draft-banner",
  "workflow-published-close-graph",
  "workflow-published-graph-bar",
  "workflow-published-reveal-row",
  "workflow-return-to-chat",
  "workflow-role-not-found",
  "workflow-role-read-error",
  "workflow-run-batch-full-name",
  "workflow-run-batch-phase-note",
  "workflow-run-filters",
  "workflow-run-filters-unavailable-note",
  "workflow-run-flow-chart",
  "workflow-run-flow-coverage-warning",
  "workflow-run-inputs-disclosure",
  "workflow-run-inputs-json",
  "workflow-run-open-by-id",
  "workflow-run-progress-bar",
  "workflow-run-receipt-inconclusive",
  "workflow-run-scope-banner",
  "workflow-run-start-reconciled",
  "workflow-run-state",
  "workflow-runs-empty-choose-project",
  "workflow-scale-summary",
  "workflow-scale-validation-status",
  "workflow-scale-workbench",
  "workflow-selected-hidden-by-filter",
  "workflow-sim-loop-fixtures",
  "workflow-simulation-completion",
  "workflow-simulation-consent-save",
  "workflow-simulation-save-required",
  "workflow-simulation-stale-warning",
  "workflow-simulation-summary",
  "workflow-start-choices-disclosure",
  "workflow-start-intent",
  "workflow-start-template",
  "workflow-step-explorer",
  "workflow-step-list",
  "workflow-step-pagination",
  "workflow-step-search",
  "workflow-tier-gallery",
  "workflow-unified-mode-switch",
  "workflow-url-draft-error",
  "workflow-url-draft-loading",
  "workflow-validate-syntax-button",
  "workflow-validation-report",
  "workflow-version-error",
  "workflow-wizard-modal",
  "workflow-wizard-next",
  "workflow-wizard-open",
  "workflow-wizard-projects-error",
  "workflow-wizard-readonly-notice",
  "workflow-wizard-restored-defaults-notice",
  "workflow-wizard-restored-session-notice",
  "workflow-wizard-save",
  "workflow-wizard-uncertain-outcome",
  "workflow-wizard-unlock-uncertain",
  "workflow-wizard-verify-uncertain",
  "workflow-workbench-loop-fixture-error",
  "workflow-workbench-notice",
  "workflow-workbench-simulation-result",
  "workflow-workspace-scope-badge",
  "workspace-add-declared-mode",
  "workspace-add-demo-note",
  "workspace-add-host-guidance",
  "workspace-add-invalid-project",
  "workspace-add-k8s-blocked",
  "workspace-add-remote-empty",
  "workspace-inline-clone-branch",
  "workspace-inline-clone-form",
  "workspace-inline-clone-status",
  "workspace-inline-clone-submit",
  "workspace-inline-clone-url",
  "workspace-inline-import-input",
  "workspace-inline-import-status",
  "workspace-inline-import-zone",
  "workspace-integrate-one-click",
  "workspace-integrate-retire-after",
  "workspace-nav-target-unavailable",
  "workspace-quick-clone-guide",
  "workspace-quick-import-guide",
  "workspace-retire-switched-primary",
  "workspaces-empty-choose-project",
  "worktree-retire-guard-notice",
  "xterm-container",
];

const FROZEN_STATIC_PROP_TESTIDS: readonly string[] = [
  "agent-revoke-confirm",
  "agents-command-feedback",
  "agents-loading-state",
  "automation-data-command-feedback",
  "automations-command-feedback",
  "backups-command-feedback",
  "chat-probe-feedback",
  "chat-retry-replace-confirm",
  "chat-stop-feedback",
  "command-palette-create-project",
  "command-palette-enterprise-models",
  "command-palette-model-switch",
  "command-palette-open-diff",
  "command-palette-open-terminals",
  "connectors-command-feedback",
  "draft-switch-confirm-dialog",
  "guard-suspend-confirm-dialog",
  "guided-reload-confirm-dialog",
  "hierarchy-command-feedback",
  "hierarchy-interrupt-confirm",
  "knowledge-command-feedback",
  "knowledge-index-feedback",
  "missions-command-feedback",
  "mobile-drawer-language-selector",
  "overview-command-feedback",
  "provider-default-feedback",
  "provider-delete-confirm-dialog",
  "provider-manual-cloud",
  "provider-manual-local",
  "provider-settings-overflow",
  "registry-preview-feedback",
  "remote-auth-language-selector",
  "reports-command-feedback",
  "run-control-feedback",
  "secret-revoke-confirm-dialog",
  "settings-budget-feedback",
  "settings-command-feedback",
  "skill-lifecycle-confirm-dialog",
  "stop-process-confirm-dialog",
  "structured-detail-copy",
  "structured-detail-raw-toggle",
  "studio-command-feedback",
  "studio-draft-feedback",
  "terminals-command-feedback",
  "tier-gallery-replace-confirm",
  "timeline-loading",
  "topbar-language-selector",
  "visual-workflow-confirm-remove",
  "web-auth-probe-language-selector",
  "workflow-created-draft-replace-confirm",
  "workflow-draft-cancel-run-confirm",
  "workflow-drafts-created-replace-confirm",
  "workflow-export-feedback",
  "workflow-import-replace-confirm",
  "workflow-intent-replace-confirm",
  "workflow-preset-replace-confirm",
  "workflow-reset-draft-confirm",
  "workflow-run-cancel-confirm",
  "workflow-subview-leave-confirm",
  "workflow-switch-draft-confirm",
  "workflows-command-feedback",
  "workspace-add-feedback",
  "workspaces-command-feedback",
  "workspaces-retirement-feedback",
  "worktree-retire-confirm-dialog",
];

// Pre-existing frozen static duplicates (mutually exclusive branches / cross-chrome variants).
// New static duplicates are strictly forbidden.
const ALLOWED_FROZEN_STATIC_DUPLICATE_COUNTS: Readonly<Record<string, number>> = {
  "budget-current-limit": 5,
  "chat-quick-model-trigger": 2,
  "connected-home-summary": 2,
  "connection-status-badge": 2,
  "csv-validation-issues": 3,
  "daemon-mode-badge": 2,
  "data-workspace-scope-badge": 3,
  "integration-oid-error": 2,
  "managed-models-aifm-notice": 2,
  "persistent-workspace-badge": 3,
  "project-detail-load-more-goals": 2,
  "provider-analytics-stale-notice": 2,
  "provider-fleet-page-scope": 2,
  "remote-auth-submit": 2,
  "remote-proxy-session-note": 2,
  "revise-conflict-compare": 2,
  "secrets-partial-note": 2,
  "skill-draft-retry-read": 2,
  "step-id-format-hint": 2,
  "terminal-empty-state": 2,
  "terminals-pty-input": 2,
  "timeline-demo-stream-status": 2,
  "timeline-empty": 2,
  "timeline-filter-input": 2,
  "timeline-implicit-target-badge": 2,
  "timeline-scroll": 2,
  "timeline-severity-indicator": 2,
  "workflow-run-filters": 2,
  "workflow-wizard-open": 2,
};

const BADGE_CLASSES = new Set([
  "badge",
  "ui-placement-badge",
  "persistent-workspace-pill",
  "persistent-workspace-badge",
  "ui-wizard-step-pill",
  "ui-diff-pill",
  "ui-chart-pill",
  "hierarchy-link-badge",
  "ovpt-version-badge",
  "global-health-pill",
  "status-badge",
  "status-pill",
]);

const ALERT_BANNER_CLASSES = new Set([
  "space-error-box",
  "ovpt-auth-gate__alert",
  "provider-profiles-error-box",
  "remote-unauthenticated-banner",
  "demo-mode-banner",
  "home-connection-notice",
  "persistent-workspace-banner",
  "toast-viewport",
  "ui-toast",
]);

const EMPTY_LOADING_CLASSES = new Set([
  "space-empty-note",
  "catalog-empty",
  "hierarchy-empty-organization",
  "hierarchy-empty-tier",
  "ui-empty-state",
  "ui-fselect-empty",
  "ui-palette-empty",
  "ovpt-auth-gate__loading",
  "skeleton-card",
]);

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "spinbutton",
  "switch",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "tab",
  "tablist",
  "menu",
  "menuitem",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "navigation",
  "main",
  "banner",
  "complementary",
  "tabpanel",
]);

const PRIMITIVE_TESTID_PROPS = new Map<string, string>([
  ["SmartField", "testId"],
  ["EmptyState", "testId"],
  ["QueryStateView", "testId"],
  ["SpaceSubNav", "testId"],
  ["CopyIdButton", "testId"],
  ["PlacementBadge", "testId"],
  ["FilterableSelect", "testIdPrefix"],
]);

const PII_STATIC_RE =
  /(@[a-z0-9.-]+\.[a-z]{2,}|eyJ[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{10,}|Bearer\s+)/i;
const PII_DYNAMIC_VAR_RE =
  /\b(email|userEmail|mail|password|passwd|secret|apiKey|api_key|token|jwt|bearer|accessToken|refreshToken|cookie|ssn|phone|phoneNumber|privateKey|clientSecret|sub|subject|username|userName|fullName|displayName|actorEmail|rawToken)\b/i;

function walkActiveTsx(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === "__tests__" ||
      entry.name === "generated" ||
      entry.name === "generated-gui"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkActiveTsx(full, acc);
    } else if (/\.(tsx|jsx)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function getAttrMap(
  node: ts.JsxOpeningLikeElement,
  sf: ts.SourceFile,
): Map<string, ts.JsxAttributeValue | true> {
  const map = new Map<string, ts.JsxAttributeValue | true>();
  for (const prop of node.attributes.properties) {
    if (ts.isJsxAttribute(prop)) {
      map.set(prop.name.getText(sf), prop.initializer ?? true);
    }
  }
  return map;
}

function evalAttr(
  init: ts.JsxAttributeValue | true | undefined,
  sf: ts.SourceFile,
): { readonly raw: string; readonly staticValue: string | null; readonly isDynamic: boolean } {
  if (!init || init === true) return { raw: "true", staticValue: "true", isDynamic: false };
  if (ts.isStringLiteral(init)) {
    return { raw: init.text, staticValue: init.text, isDynamic: false };
  }
  if (ts.isJsxExpression(init) && init.expression) {
    const expr = init.expression;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return { raw: expr.text, staticValue: expr.text, isDynamic: false };
    }
    return {
      raw: expr.getText(sf).replace(/\s+/g, " ").trim(),
      staticValue: null,
      isDynamic: true,
    };
  }
  return { raw: init.getText(sf), staticValue: null, isDynamic: true };
}

function hasChildRacDialog(
  node: ts.JsxOpeningLikeElement,
  sf: ts.SourceFile,
  localRacMap: Map<string, string>,
): boolean {
  const parent = node.parent;
  if (!ts.isJsxElement(parent)) return false;
  let found = false;
  const scan = (n: ts.Node): void => {
    if (found) return;
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      if (localRacMap.get(n.tagName.getText(sf)) === "Dialog") {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, scan);
  };
  for (const ch of parent.children) scan(ch);
  return found;
}

function requiresDataTestId(
  node: ts.JsxOpeningLikeElement,
  sf: ts.SourceFile,
  localRacMap: Map<string, string>,
): boolean {
  const tag = node.tagName.getText(sf);
  const attrs = getAttrMap(node, sf);
  const racOrig = localRacMap.get(tag) ?? null;

  if (racOrig) {
    if (
      [
        "Button",
        "Link",
        "Input",
        "SearchField",
        "Switch",
        "Checkbox",
        "ComboBox",
        "ListBox",
        "ListBoxItem",
        "Select",
        "Tab",
        "TabList",
        "TabPanel",
        "Menu",
        "MenuItem",
        "Dialog",
      ].includes(racOrig)
    ) {
      return true;
    }
    if (racOrig === "Popover") {
      return !hasChildRacDialog(node, sf, localRacMap);
    }
    return false;
  }

  if (!/^[a-z]/.test(tag)) return false;

  const typeVal = attrs.has("type") ? evalAttr(attrs.get("type"), sf).staticValue : null;
  if (tag === "input") return typeVal !== "hidden";
  if (
    [
      "button",
      "a",
      "textarea",
      "select",
      "summary",
      "form",
      "main",
      "nav",
      "header",
      "aside",
    ].includes(tag)
  ) {
    return true;
  }

  const ariaModal = attrs.has("aria-modal")
    ? evalAttr(attrs.get("aria-modal"), sf).staticValue
    : null;
  if (ariaModal === "true") return true;

  const roleVal = attrs.has("role") ? evalAttr(attrs.get("role"), sf).staticValue : null;
  if (roleVal && INTERACTIVE_ROLES.has(roleVal)) return true;

  const ariaLive = attrs.has("aria-live") ? evalAttr(attrs.get("aria-live"), sf).staticValue : null;
  if (ariaLive === "polite" || ariaLive === "assertive") return true;

  if (attrs.has("onClick")) return true;

  const classInit = attrs.get("className");
  if (classInit && classInit !== true) {
    const raw = ts.isStringLiteral(classInit) ? classInit.text : classInit.getText(sf);
    const tokens = raw.match(/[a-zA-Z0-9_-]+/g) ?? [];
    for (const tok of tokens) {
      if (
        ALERT_BANNER_CLASSES.has(tok) ||
        EMPTY_LOADING_CLASSES.has(tok) ||
        BADGE_CLASSES.has(tok)
      ) {
        return true;
      }
    }
  }
  return false;
}

describe("M328 permanent data-testid coverage & integrity guard", () => {
  it("enforces 100% data-testid coverage, frozen preservation, 0 PII, and 0 new static duplicates", () => {
    const files = walkActiveTsx(SRC_ROOT).sort();
    expect(files.length).toBeGreaterThan(100);

    const missingDom: string[] = [];
    const missingPrimitiveProps: string[] = [];
    const piiViolations: string[] = [];
    const seenDirectStaticCounts = new Map<string, number>();
    const seenPropStaticValues = new Set<string>();

    for (const full of files) {
      const rel = path.relative(GUI_RENDERER_ROOT, full).replace(/\\/g, "/");
      const src = fs.readFileSync(full, "utf8");
      const sf = ts.createSourceFile(full, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const localRacMap = new Map<string, string>();

      const collectImports = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          if (
            node.moduleSpecifier.text === "react-aria-components" &&
            node.importClause?.namedBindings &&
            ts.isNamedImports(node.importClause.namedBindings)
          ) {
            for (const el of node.importClause.namedBindings.elements) {
              const orig = el.propertyName ? el.propertyName.text : el.name.text;
              localRacMap.set(el.name.text, orig);
            }
          }
        }
        ts.forEachChild(node, collectImports);
      };
      collectImports(sf);

      const visit = (node: ts.Node): void => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const tag = node.tagName.getText(sf);
          const attrs = getAttrMap(node, sf);
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

          if (attrs.has("data-testid")) {
            const val = evalAttr(attrs.get("data-testid"), sf);
            const rawText = val.isDynamic ? val.raw : (val.staticValue ?? "");
            if (!val.isDynamic && val.staticValue) {
              seenDirectStaticCounts.set(
                val.staticValue,
                (seenDirectStaticCounts.get(val.staticValue) ?? 0) + 1,
              );
            }
            if (PII_STATIC_RE.test(rawText)) {
              piiViolations.push(
                `${rel}:${String(line)} static PII/secret in data-testid: ${rawText}`,
              );
            }
            if (val.isDynamic) {
              const exprs = rawText.includes("${")
                ? [...rawText.matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1] ?? "")
                : [rawText];
              for (const expr of exprs) {
                if (PII_DYNAMIC_VAR_RE.test(expr)) {
                  piiViolations.push(
                    `${rel}:${String(line)} dynamic PII/secret in data-testid: ${rawText}`,
                  );
                }
              }
            }
          }

          for (const propName of ["testId", "copyTestId", "rawTestId"]) {
            if (attrs.has(propName)) {
              const v = evalAttr(attrs.get(propName), sf);
              if (!v.isDynamic && v.staticValue) seenPropStaticValues.add(v.staticValue);
            }
          }

          if (requiresDataTestId(node, sf, localRacMap) && !attrs.has("data-testid")) {
            missingDom.push(`${rel}:${String(line)} <${tag}>`);
          }

          const requiredProp = PRIMITIVE_TESTID_PROPS.get(tag);
          if (requiredProp && !attrs.has(requiredProp)) {
            missingPrimitiveProps.push(`${rel}:${String(line)} <${tag}> missing ${requiredProp}`);
          }
        }

        if (
          ts.isPropertyAssignment(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "testId" &&
          (ts.isStringLiteral(node.initializer) ||
            ts.isNoSubstitutionTemplateLiteral(node.initializer))
        ) {
          seenPropStaticValues.add(node.initializer.text);
        }

        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    // Check apps/gui-renderer/index.html boot fallback links & noscript alerts
    const indexHtml = fs.readFileSync(path.join(GUI_RENDERER_ROOT, "index.html"), "utf8");
    for (const m of indexHtml.matchAll(/<(main|a|p)\b([^>]*)>/g)) {
      const tag = m[1];
      const attrsStr = m[2] ?? "";
      const dt = attrsStr.match(/data-testid\s*=\s*"([^"]+)"/);
      if (dt?.[1]) {
        seenDirectStaticCounts.set(dt[1], (seenDirectStaticCounts.get(dt[1]) ?? 0) + 1);
      }
      const isTarget =
        tag === "main" ||
        tag === "a" ||
        (tag === "p" && /role\s*=\s*"(alert|status)"/.test(attrsStr));
      if (isTarget && !dt) {
        missingDom.push(`index.html <${tag}>`);
      }
    }

    // Check crates/unleash-web/src/server.rs OIDC error fallback HTML (when present in workspace)
    const serverRsPath = path.join(REPO_ROOT, "crates/unleash-web/src/server.rs");
    if (fs.existsSync(serverRsPath)) {
      const serverRs = fs.readFileSync(serverRsPath, "utf8");
      expect(serverRs).toContain(String.raw`data-testid=\"oidc-error-page\"`);
      expect(serverRs).toContain(String.raw`data-testid=\"oidc-error-badge\"`);
      expect(serverRs).toContain(String.raw`data-testid=\"oidc-error-return-link\"`);
    }

    // 1. 100% coverage
    expect(
      missingDom,
      `Missing data-testid on DOM/RAC elements: ${missingDom.slice(0, 15).join(", ")}`,
    ).toEqual([]);
    expect(
      missingPrimitiveProps,
      `Missing testId prop on reusable primitives: ${missingPrimitiveProps.slice(0, 15).join(", ")}`,
    ).toEqual([]);

    // 2. 100% preservation of frozen historical data-testid values
    const droppedDirectFrozen = FROZEN_STATIC_DATA_TESTIDS.filter(
      (id) => !seenDirectStaticCounts.has(id),
    );
    const droppedPropFrozen = FROZEN_STATIC_PROP_TESTIDS.filter(
      (id) => !seenPropStaticValues.has(id),
    );
    expect(
      droppedDirectFrozen,
      `Dropped frozen data-testid: ${droppedDirectFrozen.join(", ")}`,
    ).toEqual([]);
    expect(
      droppedPropFrozen,
      `Dropped frozen prop testId: ${droppedPropFrozen.join(", ")}`,
    ).toEqual([]);

    // 3. Zero PII / secret leaks
    expect(piiViolations).toEqual([]);

    // 4. Zero new static duplicate data-testid
    const unexpectedDuplicates: string[] = [];
    for (const [id, count] of seenDirectStaticCounts.entries()) {
      const allowed = ALLOWED_FROZEN_STATIC_DUPLICATE_COUNTS[id] ?? 1;
      if (count > allowed) {
        unexpectedDuplicates.push(`${id} (count=${String(count)}, allowed=${String(allowed)})`);
      }
    }
    expect(
      unexpectedDuplicates,
      `Unexpected static duplicate data-testid: ${unexpectedDuplicates.join(", ")}`,
    ).toEqual([]);
  });
});
