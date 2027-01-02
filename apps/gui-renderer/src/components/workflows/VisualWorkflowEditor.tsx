// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import {
  InlineConfirmDialog,
  asOptionalRecord,
  decodeRecordList,
  readNumber,
  readOptionalNumber,
  readString,
} from "../../spaces/shared";
import { SmartField } from "../SmartField";
import { WorkflowGraph } from "./WorkflowGraph";
import { flattenWorkflowSteps } from "./workflowTierPresets";
import { buildWorkflowGraph, parseWorkflowSource, workflowLabel } from "./workflowGraphModel";
import {
  appendWorkflowNode,
  canAddWorkflowBranch,
  editWorkflowNode,
  isWorkflowDraftPlaceholder,
  moveWorkflowNode,
  nextWorkflowNodeId,
  removeWorkflowNode,
  workflowDraftPlaceholder,
  workflowNodeAt,
  type WorkflowActionOption,
  type WorkflowDocument,
} from "./visualWorkflowEditorModel";
import { WorkflowGuardFields, WorkflowInputFields, WorkflowTextField } from "./WorkflowNodeFields";
import { WorkflowRoleContract } from "./WorkflowRoleContract";
import "./visualWorkflowEditor.css";
import { t, useI18n } from "../../i18n";

const categories = [
  [
    "action",
    "ui.components.workflows.VisualWorkflowEditor.cat_action_label",
    "ui.components.workflows.VisualWorkflowEditor.cat_action_desc",
  ],
  [
    "task",
    "ui.components.workflows.VisualWorkflowEditor.cat_task_label",
    "ui.components.workflows.VisualWorkflowEditor.cat_task_desc",
  ],
  [
    "choice",
    "ui.components.workflows.VisualWorkflowEditor.cat_choice_label",
    "ui.components.workflows.VisualWorkflowEditor.cat_choice_desc",
  ],
  [
    "parallel",
    "ui.components.workflows.VisualWorkflowEditor.cat_parallel_label",
    "ui.components.workflows.VisualWorkflowEditor.cat_parallel_desc",
  ],
  [
    "repeat",
    "ui.components.workflows.VisualWorkflowEditor.cat_repeat_label",
    "ui.components.workflows.VisualWorkflowEditor.cat_repeat_desc",
  ],
  [
    "for_each",
    "ui.components.workflows.VisualWorkflowEditor.cat_for_each_label",
    "ui.components.workflows.VisualWorkflowEditor.cat_for_each_desc",
  ],
  [
    "fail",
    "ui.components.workflows.VisualWorkflowEditor.cat_fail_label",
    "ui.components.workflows.VisualWorkflowEditor.cat_fail_desc",
  ],
] as const;

type RoleRegistryEntry = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly namespace: string;
  readonly scopeKind: string;
  readonly versionId: string;
  readonly choiceKey: string;
};

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  global: "Global",
  get project() {
    return t("ui.components.WorkflowRunPanel.projet_a9de3a");
  },
  get repository() {
    return t("ui.components.workflows.VisualWorkflowEditor.depot_4c1c61");
  },
};

function decodeRoleSearchPage(value: unknown): {
  readonly items: readonly RoleRegistryEntry[];
  readonly nextCursor: string | null;
} {
  const page = asOptionalRecord(value);
  const nextCursor =
    typeof page?.next_cursor === "string" && page.next_cursor.length > 0 ? page.next_cursor : null;
  const items = decodeRecordList(value, ["items", "roles", "skills"]).flatMap((row) => {
    const id = readString(row, "id", readString(row, "role_id", readString(row, "skill_id")));
    if (!id) return [];
    const version = readNumber(row, "version", 0);
    const status = readString(row, "status");
    const namespace = readString(row, "namespace");
    const scopeKind = readString(row, "scope_kind");
    const versionId = readString(row, "version_id");
    const choiceKey =
      versionId ||
      (scopeKind || namespace
        ? `${scopeKind}:${namespace}:${id}@${String(version)}`
        : `${id}@${String(version)}`);
    return [{ id, version, status, namespace, scopeKind, versionId, choiceKey }];
  });
  return { items, nextCursor };
}

function collectOtherStepIds(
  document: WorkflowDocument | null,
  excludedPath: string | null,
): Set<string> {
  const ids = new Set<string>();
  function visit(value: unknown, currentPath: string) {
    if (Array.isArray(value)) {
      value.forEach((child, index) => {
        visit(child, `${currentPath}/${String(index)}`);
      });
      return;
    }
    const rec = asOptionalRecord(value);
    if (!rec) return;
    if (
      typeof rec.id === "string" &&
      typeof rec.kind === "string" &&
      currentPath !== excludedPath
    ) {
      ids.add(rec.id);
    }
    if (Array.isArray(rec.steps)) visit(rec.steps, `${currentPath}/steps`);
    if (Array.isArray(rec.branches)) visit(rec.branches, `${currentPath}/branches`);
    if (Array.isArray(rec.cases)) {
      rec.cases.forEach((entry, index) => {
        const item = asOptionalRecord(entry);
        if (item?.then) visit(item.then, `${currentPath}/cases/${String(index)}/then`);
      });
    }
    if (rec.otherwise) visit(rec.otherwise, `${currentPath}/otherwise`);
    if (rec.body) visit(rec.body, `${currentPath}/body`);
    if (rec.after_batch) visit(rec.after_batch, `${currentPath}/after_batch`);
  }
  if (document?.body) visit(document.body, "/body");
  return ids;
}

export function VisualWorkflowEditor({
  source,
  onSourceChange,
  transport,
  projectId,
  actionCatalogue = [],
  disabled = false,
  validated = false,
  selectedPath: controlledSelectedPath,
  onSelectedPathChange,
  onOpenAdvanced,
}: {
  source: string;
  onSourceChange: (source: string) => void;
  transport: TransportAdapter;
  projectId: string | null;
  actionCatalogue?: readonly WorkflowActionOption[];
  disabled?: boolean;
  validated?: boolean;
  selectedPath?: string | null;
  onSelectedPathChange?: (path: string | null) => void;
  onOpenAdvanced?: () => void;
}) {
  useI18n();
  const document = useMemo(() => parseWorkflowSource(source), [source]);
  const [uncontrolledPath, setUncontrolledPath] = useState<string | null>(null);
  const selectedPath =
    controlledSelectedPath !== undefined ? controlledSelectedPath : uncontrolledPath;
  const graph = useMemo(
    () => buildWorkflowGraph(document, validated ? "valid" : "draft", selectedPath),
    [document, validated, selectedPath],
  );
  const [confirmRemoveTarget, setConfirmRemoveTarget] = useState<{
    readonly path: string;
    readonly nodeId: string;
  } | null>(null);
  const setSelectedPath = useCallback(
    (next: string | null) => {
      setConfirmRemoveTarget(null);
      if (onSelectedPathChange) onSelectedPathChange(next);
      else setUncontrolledPath(next);
    },
    [onSelectedPathChange],
  );
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState("");
  const editorRef = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLElement>(null);
  const pickerTrigger = useRef<HTMLElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const focusInspector = useRef(false);
  const closePicker = useCallback(() => {
    setAdding(false);
    pickerTrigger.current?.focus();
  }, []);
  function openPicker(trigger: Element) {
    pickerTrigger.current = trigger instanceof HTMLElement ? trigger : null;
    setAdding(true);
  }
  const restoreNodeFocus = useCallback(() => {
    const candidates = panel.current
      ?.closest(".visual-workflow-editor")
      ?.querySelectorAll<HTMLElement>("[data-workflow-node]");
    const selected = candidates
      ? Array.from(candidates).find((element) => element.dataset.workflowNode === selectedPath)
      : null;
    (selected ?? returnFocus.current)?.focus();
  }, [selectedPath]);
  useLayoutEffect(() => {
    if (adding) picker.current?.focus();
    else if (focusInspector.current) {
      focusInspector.current = false;
      panel.current?.focus({ preventScroll: true });
    }
  }, [adding, selectedPath]);
  useEffect(() => {
    const root = editorRef.current;
    if ((!adding && !selectedPath) || !root) return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (!(event.target instanceof Node) || !root.contains(event.target)) return;
      if (
        event.target instanceof Element &&
        (event.target.getAttribute("aria-expanded") === "true" ||
          event.target.closest('[role="listbox"]'))
      ) {
        return;
      }
      event.stopPropagation();
      if (adding) {
        closePicker();
        return;
      }
      setConfirmRemoveTarget(null);
      setSelectedPath(null);
      restoreNodeFocus();
    };
    root.addEventListener("keydown", close);
    return () => {
      root.removeEventListener("keydown", close);
    };
  }, [adding, closePicker, selectedPath, setSelectedPath, restoreNodeFocus]);
  const [roleSearch, setRoleSearch] = useState("");
  const [roleCursors, setRoleCursors] = useState<readonly string[]>([]);
  const [rolesAttempt, setRolesAttempt] = useState(0);
  const [selectedRoleChoice, setSelectedRoleChoice] = useState<{
    readonly bindingKey: string;
    readonly entry: RoleRegistryEntry;
  } | null>(null);
  const [seenRolesByChoice, setSeenRolesByChoice] = useState<
    ReadonlyMap<string, RoleRegistryEntry>
  >(() => new Map());
  const [crossPageMatches, setCrossPageMatches] = useState<{
    readonly key: string;
    readonly entries: readonly RoleRegistryEntry[];
  }>({ key: "", entries: [] });
  const activeRoleCursor = roleCursors.at(-1) ?? null;
  const query = useMemo<GuiQueryInput | null>(
    () =>
      projectId
        ? {
            project_id: projectId,
            payload: {
              query: roleSearch.trim(),
              status: "published",
              page_size: 100,
              ...(activeRoleCursor ? { opaque_cursor: activeRoleCursor } : {}),
            },
          }
        : null,
    [projectId, roleSearch, activeRoleCursor],
  );
  const rolesRead = useIpcRead(transport, "SearchRoles", query, decodeRoleSearchPage, rolesAttempt);
  const rolePage = rolesRead.state === "ready" ? rolesRead.data : null;
  const roles = useMemo(() => rolePage?.items ?? [], [rolePage]);
  const nextRoleCursor = rolePage?.nextCursor ?? null;

  // AUI-0896 : accumule les rôles vus sur les pages parcourues pour détecter les homonymes multi-pages
  useEffect(() => {
    if (roles.length === 0) return;
    setSeenRolesByChoice((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const entry of roles) {
        if (!next.has(entry.choiceKey)) {
          next.set(entry.choiceKey, entry);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [roles]);

  useEffect(() => {
    setSeenRolesByChoice(new Map());
    setCrossPageMatches({ key: "", entries: [] });
  }, [projectId]);
  const node = document && selectedPath ? workflowNodeAt(document, selectedPath) : null;
  const currentNodeId = readString(node ?? {}, "id");
  const otherStepIds = useMemo(
    () => collectOtherStepIds(document, selectedPath),
    [document, selectedPath],
  );
  const isPlaceholder = isWorkflowDraftPlaceholder(node);
  const operations = actionCatalogue.map((entry) => ({
    value: `${entry.id}@${String(entry.version)}`,
    label: workflowLabel(entry.id),
    keywords: [entry.id],
    description: t("ui.components.workflows.VisualWorkflowEditor.version_p0_p1_14d284", {
      p0: String(entry.version),
      p1: entry.executionLabel,
    }),
    unavailableReason: entry.unavailableReason,
  }));
  const currentOperation = asOptionalRecord(node?.operation) ?? {};
  const operationId = readString(currentOperation, "id");
  const operationVersion = readNumber(currentOperation, "version", 1);
  const operationKey = `${operationId}@${String(operationVersion)}`;
  const selectedOperation = operations.find(({ value }) => value === operationKey);
  const references = (graph?.availableResults ?? []).map((id) => ({
    value: "/results/" + id + "/outputs",
    label: t("ui.components.workflows.VisualWorkflowEditor.sortie_de_af5d92") + workflowLabel(id),
  }));
  const bindings = asOptionalRecord(document?.bindings) ?? {};
  const binding = readString(node ?? {}, "binding");
  const role = asOptionalRecord(asOptionalRecord(bindings[binding])?.role);
  const roleId = readString(role ?? {}, "id");
  const roleVersion = readNumber(role ?? {}, "version", 0);

  // AUI-0896 : vérifie sur les pages suivantes si le rôle sélectionné possède des homonymes dans d’autres portées
  useEffect(() => {
    if (
      !projectId ||
      !roleId ||
      roleVersion <= 0 ||
      (!nextRoleCursor && roleCursors.length === 0)
    ) {
      return;
    }
    const checkKey = `${projectId}:${roleId}@${String(roleVersion)}`;
    if (crossPageMatches.key === checkKey) {
      return;
    }
    const state = { cancelled: false };
    void (async () => {
      const found = new Map<string, RoleRegistryEntry>();
      for (const entry of roles) {
        if (entry.id === roleId && entry.version === roleVersion) {
          found.set(entry.choiceKey, entry);
        }
      }
      let cursor: string | null = nextRoleCursor;
      let pages = 0;
      try {
        while (cursor && pages < 10) {
          const resp = await transport.executeQuery("SearchRoles", {
            project_id: projectId,
            payload: {
              query: roleId,
              status: "published",
              page_size: 100,
              opaque_cursor: cursor,
            },
          });
          if (state.cancelled) return;
          const decoded = decodeRoleSearchPage(resp.result);
          for (const entry of decoded.items) {
            if (entry.id === roleId && entry.version === roleVersion) {
              found.set(entry.choiceKey, entry);
            }
          }
          pages += 1;
          if (!decoded.nextCursor || decoded.nextCursor === cursor) break;
          cursor = decoded.nextCursor;
        }
      } catch {
        // Ignore transient lookup failures; page-level detection remains active
      }
      if (!state.cancelled) {
        setCrossPageMatches({ key: checkKey, entries: Array.from(found.values()) });
      }
    })();
    return () => {
      state.cancelled = true;
    };
  }, [
    crossPageMatches.key,
    nextRoleCursor,
    projectId,
    roleCursors.length,
    roleId,
    roleVersion,
    roles,
    transport,
  ]);

  const knownRolePool = useMemo(() => {
    const merged = new Map<string, RoleRegistryEntry>();
    for (const entry of seenRolesByChoice.values()) {
      merged.set(entry.choiceKey, entry);
    }
    for (const entry of roles) {
      merged.set(entry.choiceKey, entry);
    }
    if (crossPageMatches.key === `${projectId ?? ""}:${roleId}@${String(roleVersion)}`) {
      for (const entry of crossPageMatches.entries) {
        merged.set(entry.choiceKey, entry);
      }
    }
    return Array.from(merged.values());
  }, [crossPageMatches, projectId, roleId, roleVersion, roles, seenRolesByChoice]);

  const roleKeyCounts = new Map<string, number>();
  for (const entry of knownRolePool) {
    const pairKey = `${entry.id}@${String(entry.version)}`;
    roleKeyCounts.set(pairKey, (roleKeyCounts.get(pairKey) ?? 0) + 1);
  }
  const homonymScopesForSelected = useMemo(() => {
    if (!roleId || roleVersion <= 0) return [] as string[];
    return knownRolePool
      .filter((entry) => entry.id === roleId && entry.version === roleVersion)
      .map((entry) => {
        const scope = entry.scopeKind ? (SCOPE_LABELS[entry.scopeKind] ?? entry.scopeKind) : "";
        const ns = entry.namespace;
        const vid = entry.versionId ? `#${entry.versionId.slice(0, 8)}` : "";
        return [scope, ns, vid].filter(Boolean).join(" · ");
      })
      .filter(Boolean);
  }, [knownRolePool, roleId, roleVersion]);
  const visibleRoles: readonly RoleRegistryEntry[] = (() => {
    const base = [...roles];
    if (
      selectedRoleChoice &&
      selectedRoleChoice.bindingKey === binding &&
      selectedRoleChoice.entry.id === roleId &&
      selectedRoleChoice.entry.version === roleVersion &&
      !base.some((entry) => entry.choiceKey === selectedRoleChoice.entry.choiceKey)
    ) {
      base.unshift(selectedRoleChoice.entry);
    } else if (
      roleId &&
      roleVersion > 0 &&
      !base.some((entry) => entry.id === roleId && entry.version === roleVersion)
    ) {
      base.unshift({
        id: roleId,
        version: roleVersion,
        status: "published",
        namespace: "",
        scopeKind: "",
        versionId: "",
        choiceKey: `${roleId}@${String(roleVersion)}`,
      });
    }
    return base;
  })();
  const matchingSelectedRoles =
    roleId && roleVersion > 0
      ? visibleRoles.filter((entry) => entry.id === roleId && entry.version === roleVersion)
      : [];
  const selectedRoleEntry =
    selectedRoleChoice &&
    selectedRoleChoice.bindingKey === binding &&
    selectedRoleChoice.entry.id === roleId &&
    selectedRoleChoice.entry.version === roleVersion
      ? selectedRoleChoice.entry
      : (matchingSelectedRoles[0] ?? null);
  const roleSelectionAmbiguous =
    roleId !== "" &&
    roleVersion > 0 &&
    (roleKeyCounts.get(`${roleId}@${String(roleVersion)}`) ?? 0) > 1;
  const guard = asOptionalRecord(document?.completion)?.success_when;

  if (!document || !graph)
    return (
      <p
        className="space-empty-note"
        data-testid="visual-workflow-editor-view-la-definition-est-incomplete"
      >
        {t("ui.components.workflows.VisualWorkflowEditor.la_definition_est_incomplete_20ca38")}{" "}
        <Button
          className="control-button"
          onPress={() => onOpenAdvanced?.()}
          data-testid="visual-workflow-editor-btn-ouvrir-l-edition-json-avance"
        >
          {t(
            "ui.components.workflows.VisualWorkflowEditor.ouvrir_l_edition_json_avance_a8e3bf",
          )}{" "}
        </Button>
      </p>
    );
  const definition: WorkflowDocument = document;
  const versionOne = definition.schema_version === "unleash.workflow.v1";

  function write(updated: WorkflowDocument) {
    onSourceChange(JSON.stringify(updated, null, 2));
  }
  function edit(patch: WorkflowDocument) {
    if (!selectedPath) return;
    if (typeof patch.id === "string" && patch.id !== currentNodeId && otherStepIds.has(patch.id)) {
      return;
    }
    write(editWorkflowNode(definition, selectedPath, patch));
  }
  function add(kind: string) {
    const id = nextWorkflowNodeId(definition);
    const stop = (suffix: string) => workflowDraftPlaceholder(`${id}.${suffix}`, "path");
    const fields: Record<string, WorkflowDocument> = {
      fail: {
        code: "STOP_REQUESTED",
        message: t(
          "ui.components.workflows.VisualWorkflowEditor.arret_explicite_du_workflow_585c4e",
        ),
      },
      action: {
        operation: { id: "", version: 1 },
        contract_profile: { id: "", version: 1 },
        scope_key: "workspace",
        inputs: {},
        timeout_seconds: 60,
        max_attempts: 1,
        retry_policy: "never",
      },
      task: {
        binding: "",
        task_type: "execute_skill",
        scope_key: "workspace",
        inputs: {},
        timeout_seconds: 60,
        max_attempts: 1,
      },
      choice: {
        cases: [{ when: { op: "exists", path: "/input/ready" }, then: stop("then") }],
        otherwise: stop("otherwise"),
      },
      parallel: { branches: [stop("first"), stop("second")], join: "all" },
      repeat: {
        body: stop("body"),
        until: { op: "exists", path: "/input/done" },
        max_iterations: 10,
      },
      for_each: {
        items: { source: "path", path: "/input/items" },
        max_items: 100,
        batch_size: 10,
        body: stop("item"),
      },
    };
    const next = appendWorkflowNode(definition, selectedPath, { id, kind, ...fields[kind] });
    write(
      kind === "for_each" && definition.schema_version === "unleash.workflow.v1.1"
        ? { ...next, schema_version: "unleash.workflow.v1.2" }
        : next,
    );
    if (isPlaceholder) focusInspector.current = true;
    closePicker();
    setNotice(
      isPlaceholder
        ? t("ui.components.workflows.VisualWorkflowEditor.etape_definie_renseignez_ses_f75b76")
        : t("ui.components.workflows.VisualWorkflowEditor.etape_ajoutee_selectionnez_l_9da8b5"),
    );
  }

  const siblingPath = selectedPath?.replace(/\/\d+$/u, "");
  const canRemove =
    node && selectedPath && removeWorkflowNode(definition, selectedPath) !== definition;
  return (
    <div className="visual-workflow-editor" ref={editorRef} data-inspecting={Boolean(node)}>
      <WorkflowGraph
        graph={graph}
        title={t("ui.components.workflows.VisualWorkflowEditor.etapes_du_brouillon_e4e17a")}
        description={t(
          "ui.components.workflows.VisualWorkflowEditor.selectionnez_un_n_ud_pour_le_7eb025",
        )}
        selectedNodeId={selectedPath}
        onSelectionChange={(path) => {
          setSelectedPath(path);
          setAdding(false);
        }}
        onSelectNode={(entry) => {
          returnFocus.current =
            globalThis.document.activeElement instanceof HTMLElement
              ? globalThis.document.activeElement
              : null;
          setSelectedPath(entry.id);
          setAdding(false);
          if (selectedPath === entry.id && !adding) panel.current?.focus({ preventScroll: true });
          else focusInspector.current = true;
        }}
        toolbarActions={
          <Button
            className="control-button control-button-primary"
            isDisabled={disabled}
            onPress={({ target }) => {
              if (adding) closePicker();
              else openPicker(target);
            }}
            aria-expanded={adding}
            data-testid="visual-workflow-editor-btn-item-l572"
          >
            {isPlaceholder ? "Définir l’étape sélectionnée" : "Ajouter une étape"}
          </Button>
        }
      />
      {notice ? (
        <p
          className="space-muted"
          role="status"
          data-testid="visual-workflow-editor-alert-item-l586"
        >
          {notice}
        </p>
      ) : null}
      {adding ? (
        <section
          className="visual-workflow-picker"
          aria-label={t("ui.components.workflows.VisualWorkflowEditor.choisir_une_etape_5ea886")}
          tabIndex={-1}
          ref={picker}
        >
          <div className="visual-workflow-head">
            <h4>{t("ui.components.workflows.VisualWorkflowEditor.quelle_etape_ajouter_092b29")}</h4>
            <Button
              className="control-button"
              onPress={closePicker}
              data-testid="visual-workflow-editor-btn-fermer-les-types-d-etapes"
            >
              {t(
                "ui.components.workflows.VisualWorkflowEditor.fermer_les_types_d_etapes_3437a3",
              )}{" "}
            </Button>
          </div>
          {versionOne ? (
            <p className="space-muted">
              {t(
                "ui.components.workflows.VisualWorkflowEditor.le_format_v1_ne_permet_ni_le_e90afb",
              )}{" "}
            </p>
          ) : null}
          <div className="visual-workflow-categories">
            {categories.map(([kind, labelKey, descriptionKey]) => {
              const unavailableInV1 = versionOne && (kind === "action" || kind === "for_each");
              return (
                <Button
                  key={kind}
                  className="visual-workflow-category"
                  data-unavailable-v1={unavailableInV1 ? "true" : undefined}
                  isDisabled={disabled || unavailableInV1}
                  onPress={() => {
                    add(kind);
                  }}
                  data-testid="visual-workflow-editor-btn-indisponible-au-format-v1"
                >
                  <strong>{t(labelKey)}</strong>
                  <span>{t(descriptionKey)}</span>
                  {unavailableInV1 ? (
                    <small className="space-muted">
                      {t(
                        "ui.components.workflows.VisualWorkflowEditor.indisponible_au_format_v1_d7f2cc",
                      )}
                    </small>
                  ) : null}
                </Button>
              );
            })}
          </div>
        </section>
      ) : null}
      {node && selectedPath ? (
        <div
          className="visual-workflow-inspector"
          role="dialog"
          aria-modal="false"
          aria-label={t("ui.components.workflows.VisualWorkflowEditor.configurer_l_etape_fb5ab6")}
          tabIndex={-1}
          ref={panel}
          data-testid="visual-workflow-editor-dialog-deplacer-avant"
        >
          <div className="visual-workflow-head">
            <div>
              <span className="space-muted">
                {t("ui.components.workflows.VisualWorkflowEditor.configuration_de_l_etape_79b9e6")}
              </span>
              <h4>{workflowLabel(readString(node, "id", "Étape"))}</h4>
            </div>
            <Button
              className="control-button"
              onPress={() => {
                setSelectedPath(null);
                restoreNodeFocus();
              }}
              data-testid="visual-workflow-editor-btn-fermer-la-configuration"
            >
              {t(
                "ui.components.workflows.VisualWorkflowEditor.fermer_la_configuration_083472",
              )}{" "}
            </Button>
          </div>
          <fieldset key={selectedPath} disabled={disabled} className="visual-workflow-fields">
            <WorkflowTextField
              label={t(
                "ui.components.workflows.VisualWorkflowEditor.identifiant_de_l_etape_6d7d1c",
              )}
              commitOnBlur
              value={readString(node, "id")}
              validate={(candidate) =>
                candidate !== currentNodeId && otherStepIds.has(candidate)
                  ? `Une autre étape utilise déjà l’identifiant « ${candidate} ».`
                  : null
              }
              onChange={(id) => {
                edit({ id });
              }}
            />
            {isPlaceholder ? <p>{readString(node, "message")}</p> : null}
            {node.kind === "fail" && !isPlaceholder ? (
              <>
                <WorkflowTextField
                  label={t("ui.components.workflows.VisualWorkflowEditor.motif_de_l_arret_90c7ae")}
                  value={readString(node, "message")}
                  onChange={(message) => {
                    edit({ message });
                  }}
                />
                <WorkflowTextField
                  label={t("ui.components.workflows.VisualWorkflowEditor.code_de_l_arret_c5241a")}
                  value={readString(node, "code")}
                  onChange={(code) => {
                    edit({ code });
                  }}
                />
              </>
            ) : null}
            {node.kind === "action" ? (
              <>
                <SmartField
                  label={t(
                    "ui.components.workflows.VisualWorkflowEditor.operation_de_l_action_db710a",
                  )}
                  value={selectedOperation?.value ?? operationId}
                  options={operations}
                  allowCustomValue
                  onValueChange={(value) => {
                    const match = actionCatalogue.find(
                      (entry) => `${entry.id}@${String(entry.version)}` === value,
                    );
                    edit({
                      operation: match
                        ? { id: match.id, version: match.version }
                        : { ...currentOperation, id: value },
                    });
                  }}
                  description={
                    selectedOperation?.description ??
                    t(
                      "ui.components.workflows.VisualWorkflowEditor.choisissez_une_version_du_ca_eb75fa",
                    )
                  }
                  emptyMessage={t(
                    "ui.components.workflows.VisualWorkflowEditor.aucune_operation_trouvee_dan_d86ec0",
                  )}
                  testId="visual-workflow-editor-field-operation-de-l-action"
                />
                {selectedOperation?.unavailableReason ? (
                  <p className="space-muted">{selectedOperation.unavailableReason}</p>
                ) : null}
                <WorkflowTextField
                  label={t(
                    "ui.components.workflows.VisualWorkflowEditor.version_de_l_operation_37024f",
                  )}
                  type="number"
                  min={1}
                  integer
                  value={operationVersion}
                  onChange={(version) => {
                    edit({ operation: { ...currentOperation, version: Number(version) } });
                  }}
                />
                <WorkflowTextField
                  label={t(
                    "ui.components.workflows.VisualWorkflowEditor.contrat_de_l_action_32f974",
                  )}
                  value={readString(asOptionalRecord(node.contract_profile) ?? {}, "id")}
                  onChange={(id) => {
                    edit({ contract_profile: { ...asOptionalRecord(node.contract_profile), id } });
                  }}
                />
                <p className="space-muted">
                  {t(
                    "ui.components.workflows.VisualWorkflowEditor.le_contrat_fixe_les_sorties__fec575",
                  )}{" "}
                </p>
                <WorkflowTextField
                  label={t(
                    "ui.components.workflows.VisualWorkflowEditor.version_du_contrat_f2f1a0",
                  )}
                  type="number"
                  min={1}
                  integer
                  value={readNumber(asOptionalRecord(node.contract_profile) ?? {}, "version", 1)}
                  onChange={(version) => {
                    edit({
                      contract_profile: {
                        ...asOptionalRecord(node.contract_profile),
                        version: Number(version),
                      },
                    });
                  }}
                />
              </>
            ) : null}
            {node.kind === "task" ? (
              <>
                <SmartField
                  label={t("ui.components.workflows.VisualWorkflowEditor.role_de_l_etape_f916f2")}
                  options={visibleRoles.map((entry) => {
                    const pairKey = `${entry.id}@${String(entry.version)}`;
                    const ambiguous = (roleKeyCounts.get(pairKey) ?? 0) > 1;
                    const scopePart = [
                      entry.scopeKind ? (SCOPE_LABELS[entry.scopeKind] ?? entry.scopeKind) : "",
                      entry.namespace,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return {
                      value: entry.choiceKey,
                      label: scopePart
                        ? `${workflowLabel(entry.id)} · ${scopePart}`
                        : workflowLabel(entry.id),
                      description: `Version ${String(entry.version)}${scopePart ? ` · ${scopePart}` : ""}${entry.versionId ? ` · ${entry.versionId.slice(0, 8)}` : ""}${ambiguous ? " · identifiant partagé entre espaces" : ""}`,
                      keywords: [
                        entry.id,
                        entry.namespace,
                        entry.scopeKind,
                        entry.versionId,
                      ].filter(Boolean),
                    };
                  })}
                  value={selectedRoleEntry?.choiceKey ?? ""}
                  onInputChange={(nextQuery) => {
                    if (nextQuery !== roleSearch) {
                      setRoleSearch(nextQuery);
                      setRoleCursors([]);
                    }
                  }}
                  onValueChange={(value) => {
                    const selected = visibleRoles.find((entry) => entry.choiceKey === value);
                    if (!selected) return;
                    // Un arrêt masque la suite du graphe, pas les liaisons du brouillon.
                    const shared = flattenWorkflowSteps(definition).some(
                      ({ path, kind }) =>
                        path !== selectedPath &&
                        kind === "task" &&
                        workflowNodeAt(definition, path)?.binding === binding,
                    );
                    let key = binding;
                    if (!key || shared) {
                      const base = `role.${readString(node, "id")}`;
                      const candidate = (ending: string) =>
                        base.slice(0, 128 - ending.length).replace(/[._-]+$/u, "") + ending;
                      key = candidate("");
                      let suffix = 1;
                      while (Object.hasOwn(bindings, key)) key = candidate(`.${String(suffix++)}`);
                    }
                    setSelectedRoleChoice({ bindingKey: key, entry: selected });
                    write({
                      ...editWorkflowNode(definition, selectedPath, { binding: key }),
                      bindings: {
                        ...bindings,
                        [key]: {
                          mode: "fixed",
                          role: { id: selected.id, version: selected.version },
                        },
                      },
                    });
                  }}
                  loading={rolesRead.state === "loading"}
                  emptyMessage={
                    rolesRead.state === "error"
                      ? t(
                          "ui.components.workflows.VisualWorkflowEditor.lecture_des_roles_indisponib_da1a1d",
                        )
                      : t(
                          "ui.components.workflows.VisualWorkflowEditor.aucun_role_publie_disponible_34d52b",
                        )
                  }
                  testId="visual-workflow-editor-field-role-de-l-etape"
                />
                {rolesRead.state === "error" ? (
                  <div
                    className="space-error-box space-actions"
                    role="alert"
                    data-testid="visual-workflow-editor-alert-item-l857"
                  >
                    <span>
                      {t(
                        "ui.components.workflows.VisualWorkflowEditor.impossible_de_charger_la_lis_193e71",
                      )}
                    </span>
                    <Button
                      className="control-button"
                      onPress={() => {
                        setRolesAttempt((n) => n + 1);
                      }}
                      data-testid="visual-workflow-editor-btn-relire-les-roles"
                    >
                      {t(
                        "ui.components.workflows.VisualWorkflowEditor.relire_les_roles_43d159",
                      )}{" "}
                    </Button>
                  </div>
                ) : null}
                {roleCursors.length > 0 || nextRoleCursor !== null ? (
                  <div className="space-actions">
                    {roleCursors.length > 0 ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setRoleCursors((prev) => prev.slice(0, -1));
                        }}
                        data-testid="visual-workflow-editor-btn-page-precedente-roles"
                      >
                        {t(
                          "ui.components.workflows.VisualWorkflowEditor.page_precedente_roles_864bc1",
                        )}{" "}
                      </Button>
                    ) : null}
                    {nextRoleCursor !== null ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setRoleCursors((prev) => [...prev, nextRoleCursor]);
                        }}
                        data-testid="visual-workflow-editor-btn-page-suivante-roles"
                      >
                        {t(
                          "ui.components.workflows.VisualWorkflowEditor.page_suivante_roles_d6282c",
                        )}{" "}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {roleSelectionAmbiguous ? (
                  <p
                    className="space-warning-box"
                    role="status"
                    data-testid="role-selection-ambiguous"
                  >
                    {t(
                      "ui.components.workflows.VisualWorkflowEditor.plusieurs_espaces_de_noms_pu_636139",
                    )}{" "}
                    {roleId} {t("ui.components.workflows.VisualWorkflowEditor.v_439bbf")}
                    {String(roleVersion)}
                    {homonymScopesForSelected.length > 0
                      ? ` (${homonymScopesForSelected.join(" ; ")})`
                      : ""}
                    {" : "}
                    {t(
                      "ui.components.workflows.VisualWorkflowEditor.le_format_de_liaison_de_work_158c9c",
                    )}{" "}
                  </p>
                ) : null}
                {selectedRoleEntry &&
                (selectedRoleEntry.scopeKind || selectedRoleEntry.versionId) ? (
                  <p className="space-muted" data-testid="role-selection-qualification">
                    {t("ui.components.workflows.VisualWorkflowEditor.portee_qualifiee_352719")}{" "}
                    {[
                      selectedRoleEntry.scopeKind
                        ? (SCOPE_LABELS[selectedRoleEntry.scopeKind] ?? selectedRoleEntry.scopeKind)
                        : "",
                      selectedRoleEntry.namespace,
                      selectedRoleEntry.versionId
                        ? `version_id ${selectedRoleEntry.versionId.slice(0, 8)}`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                ) : null}
                <p className="space-muted">
                  {t(
                    "ui.components.workflows.VisualWorkflowEditor.le_role_choisi_determine_la__d818d4",
                  )}{" "}
                </p>
                {projectId && roleId && roleVersion > 0 ? (
                  <WorkflowRoleContract
                    key={`${projectId}:${roleId}@${String(roleVersion)}`}
                    transport={transport}
                    projectId={projectId}
                    id={roleId}
                    version={roleVersion}
                  />
                ) : null}
                <label className="space-field">
                  <span>
                    {t("ui.components.workflows.VisualWorkflowEditor.type_de_travail_dd61fd")}
                  </span>
                  <select
                    className="control-input"
                    value={readString(node, "task_type")}
                    onChange={(event) => {
                      edit({ task_type: event.currentTarget.value });
                    }}
                    data-testid="visual-workflow-editor-select-item-l958"
                  >
                    <option value="execute_skill">
                      {t(
                        "ui.components.workflows.VisualWorkflowEditor.executer_une_competence_6494a8",
                      )}
                    </option>
                    <option value="leader_decision">
                      {t(
                        "ui.components.workflows.VisualWorkflowEditor.decision_du_responsable_846b73",
                      )}
                    </option>
                    <option value="integrate">
                      {t("ui.components.workflows.VisualWorkflowEditor.integrer_a06a76")}
                    </option>
                  </select>
                </label>
              </>
            ) : null}
            {node.kind === "action" || node.kind === "task" ? (
              <>
                <WorkflowTextField
                  label={t(
                    "ui.components.workflows.VisualWorkflowEditor.perimetre_de_l_etape_61a3fe",
                  )}
                  value={readString(node, "scope_key")}
                  onChange={(scope_key) => {
                    edit({ scope_key });
                  }}
                />
                <div className="visual-workflow-pair">
                  <WorkflowTextField
                    label={t(
                      "ui.components.workflows.VisualWorkflowEditor.delai_maximal_en_secondes_610a8a",
                    )}
                    type="number"
                    min={1}
                    integer
                    value={readNumber(node, "timeout_seconds", 60)}
                    onChange={(value) => {
                      edit({ timeout_seconds: Number(value) });
                    }}
                  />
                  <WorkflowTextField
                    label={t(
                      "ui.components.workflows.VisualWorkflowEditor.nombre_maximal_de_tentatives_66e4a0",
                    )}
                    type="number"
                    min={1}
                    integer
                    value={readNumber(node, "max_attempts", 1)}
                    onChange={(value) => {
                      edit({ max_attempts: Number(value) });
                    }}
                  />
                </div>
                <WorkflowInputFields
                  key={`${node.kind}:${readString(node, "id")}`}
                  value={node.inputs}
                  action={node.kind === "action"}
                  suggestions={references}
                  onChange={(inputs) => {
                    edit({ inputs });
                  }}
                />
              </>
            ) : null}
            {node.kind === "choice" && Array.isArray(node.cases) ? (
              <>
                {node.cases.map((entry: unknown, index) => {
                  const item = asOptionalRecord(entry) ?? {};
                  return (
                    <WorkflowGuardFields
                      key={index}
                      label={`Condition de la branche ${String(index + 1)}`}
                      value={item.when}
                      onChange={(when) => {
                        edit({
                          cases: (node.cases as unknown[]).map((current, position) =>
                            position === index ? { ...item, when } : current,
                          ),
                        });
                      }}
                    />
                  );
                })}
                <Button
                  className="control-button"
                  onPress={() => {
                    const id = nextWorkflowNodeId(definition, "branch");
                    edit({
                      cases: [
                        ...(node.cases as unknown[]),
                        {
                          when: { op: "exists", path: "/input/ready" },
                          then: workflowDraftPlaceholder(id, "branch"),
                        },
                      ],
                    });
                  }}
                  data-testid="visual-workflow-editor-btn-ajouter-une-condition"
                >
                  {t(
                    "ui.components.workflows.VisualWorkflowEditor.ajouter_une_condition_cbf842",
                  )}{" "}
                </Button>
              </>
            ) : null}
            {node.kind === "repeat" ? (
              <>
                <WorkflowGuardFields
                  value={node.until}
                  label={t(
                    "ui.components.workflows.VisualWorkflowEditor.arreter_la_repetition_quand_f30ada",
                  )}
                  onChange={(until) => {
                    edit({ until });
                  }}
                />
                <WorkflowTextField
                  label={t(
                    "ui.components.workflows.VisualWorkflowEditor.nombre_maximal_de_repetition_12e187",
                  )}
                  type="number"
                  min={1}
                  integer
                  value={readOptionalNumber(node, "max_iterations") ?? ""}
                  onChange={(value) => {
                    edit({ max_iterations: Number(value) });
                  }}
                />
              </>
            ) : null}
            {node.kind === "for_each" ? (
              <>
                <SmartField
                  label={t("ui.components.workflows.VisualWorkflowEditor.liste_a_parcourir_9dde2b")}
                  value={readString(asOptionalRecord(node.items) ?? {}, "path")}
                  options={[{ value: "/input/items", label: "Liste fournie au lancement" }]}
                  allowCustomValue
                  onValueChange={(path) => {
                    edit({ items: { ...asOptionalRecord(node.items), source: "path", path } });
                  }}
                  testId="visual-workflow-editor-field-liste-a-parcourir"
                />
                <div className="visual-workflow-pair">
                  <WorkflowTextField
                    label={t(
                      "ui.components.workflows.VisualWorkflowEditor.nombre_maximal_d_elements_c402fa",
                    )}
                    type="number"
                    min={1}
                    integer
                    value={readOptionalNumber(node, "max_items") ?? ""}
                    onChange={(value) => {
                      edit({ max_items: Number(value) });
                    }}
                  />
                  <WorkflowTextField
                    label={t(
                      "ui.components.workflows.VisualWorkflowEditor.elements_par_lot_9a6843",
                    )}
                    type="number"
                    min={1}
                    integer
                    value={readOptionalNumber(node, "batch_size") ?? ""}
                    onChange={(value) => {
                      edit({ batch_size: Number(value) });
                    }}
                  />
                </div>
              </>
            ) : null}
            {node.kind === "parallel" ? (
              <label className="space-field">
                <span>
                  {t("ui.components.workflows.VisualWorkflowEditor.reunir_les_branches_b6b7ff")}
                </span>
                <select
                  className="control-input"
                  value={readString(node, "join", "all")}
                  onChange={(event) => {
                    const join = event.currentTarget.value;
                    const { required_successes: previous, ...rest } = node;
                    write(
                      editWorkflowNode(definition, selectedPath, {
                        ...rest,
                        join,
                        required_successes: join === "quorum" ? (previous ?? 1) : undefined,
                      }),
                    );
                  }}
                  data-testid="visual-workflow-editor-select-item-l1139"
                >
                  <option value="all">
                    {t("ui.components.workflows.VisualWorkflowEditor.toutes_reussissent_b52faf")}
                  </option>
                  <option value="any_success">
                    {t("ui.components.workflows.VisualWorkflowEditor.au_moins_une_reussit_bc9546")}
                  </option>
                  <option value="quorum">
                    {t(
                      "ui.components.workflows.VisualWorkflowEditor.un_nombre_defini_reussit_e54cc0",
                    )}
                  </option>
                </select>
              </label>
            ) : null}
            {node.kind === "parallel" && node.join === "quorum" ? (
              <WorkflowTextField
                label={t(
                  "ui.components.workflows.VisualWorkflowEditor.nombre_de_reussites_requis_3c6cb1",
                )}
                type="number"
                min={1}
                max={Array.isArray(node.branches) ? node.branches.length : undefined}
                integer
                value={readNumber(node, "required_successes", 1)}
                onChange={(value) => {
                  edit({ required_successes: Number(value) });
                }}
              />
            ) : null}
            {node.kind === "parallel" && Array.isArray(node.branches) ? (
              <Button
                isDisabled={disabled || !canAddWorkflowBranch(node.branches.length)}
                className="control-button"
                onPress={() => {
                  edit({
                    branches: [
                      ...(node.branches as unknown[]),
                      workflowDraftPlaceholder(nextWorkflowNodeId(definition, "branch"), "branch"),
                    ],
                  });
                }}
                data-testid="visual-workflow-editor-btn-ajouter-une-branche-parallel"
              >
                {t(
                  "ui.components.workflows.VisualWorkflowEditor.ajouter_une_branche_parallel_a49a18",
                )}{" "}
              </Button>
            ) : null}
            {node.kind === "for_each" && !node.after_batch ? (
              <Button
                className="control-button"
                onPress={() => {
                  edit({
                    after_batch: workflowDraftPlaceholder(
                      nextWorkflowNodeId(definition, "batch"),
                      "batch",
                    ),
                  });
                }}
                data-testid="visual-workflow-editor-btn-ajouter-une-etape-apres-chaq"
              >
                {t(
                  "ui.components.workflows.VisualWorkflowEditor.ajouter_une_etape_apres_chaq_048087",
                )}{" "}
              </Button>
            ) : null}
          </fieldset>
          {selectedPath !== "/body" && siblingPath !== selectedPath ? (
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={
                  disabled || moveWorkflowNode(definition, selectedPath, -1) === definition
                }
                onPress={() => {
                  const updated = moveWorkflowNode(definition, selectedPath, -1);
                  write(updated);
                  const keys = selectedPath.split("/");
                  const nextIndex = Number(keys.at(-1)) - 1;
                  keys[keys.length - 1] = String(nextIndex);
                  setSelectedPath(keys.join("/"));
                  if (moveWorkflowNode(updated, keys.join("/"), -1) === updated) {
                    panel.current?.focus({ preventScroll: true });
                  }
                }}
                data-testid="visual-workflow-editor-btn-deplacer-avant"
              >
                {t("ui.components.workflows.VisualWorkflowEditor.deplacer_avant_6b9dce")}{" "}
              </Button>
              <Button
                className="control-button"
                isDisabled={
                  disabled || moveWorkflowNode(definition, selectedPath, 1) === definition
                }
                onPress={() => {
                  const updated = moveWorkflowNode(definition, selectedPath, 1);
                  write(updated);
                  const keys = selectedPath.split("/");
                  const nextIndex = Number(keys.at(-1)) + 1;
                  keys[keys.length - 1] = String(nextIndex);
                  setSelectedPath(keys.join("/"));
                  if (moveWorkflowNode(updated, keys.join("/"), 1) === updated) {
                    panel.current?.focus({ preventScroll: true });
                  }
                }}
                data-testid="visual-workflow-editor-btn-deplacer-apres"
              >
                {t("ui.components.workflows.VisualWorkflowEditor.deplacer_apres_891439")}{" "}
              </Button>
              <Button
                className="control-button control-button-danger"
                isDisabled={disabled || !canRemove}
                onPress={() => {
                  setConfirmRemoveTarget({ path: selectedPath, nodeId: currentNodeId });
                }}
                data-testid="visual-workflow-editor-btn-supprimer-l-etape"
              >
                {t("ui.components.workflows.VisualWorkflowEditor.supprimer_l_etape_d2bbb3")}{" "}
              </Button>
            </div>
          ) : null}
          <InlineConfirmDialog
            open={
              confirmRemoveTarget !== null &&
              confirmRemoveTarget.path === selectedPath &&
              confirmRemoveTarget.nodeId === currentNodeId &&
              Boolean(canRemove)
            }
            title={t(
              "ui.components.workflows.VisualWorkflowEditor.confirmer_la_suppression_de__a51090",
            )}
            description={t(
              "ui.components.workflows.VisualWorkflowEditor.l_etape_p0_et_ses_sous_etape_5bba53",
              { p0: workflowLabel(readString(node, "id", "Étape")) },
            )}
            confirmLabel={t(
              "ui.components.workflows.VisualWorkflowEditor.confirmer_la_suppression_c4d5fa",
            )}
            testId="visual-workflow-confirm-remove"
            onConfirm={() => {
              if (
                confirmRemoveTarget !== null &&
                workflowNodeAt(definition, selectedPath)?.id === confirmRemoveTarget.nodeId
              ) {
                write(removeWorkflowNode(definition, selectedPath));
              }
              setConfirmRemoveTarget(null);
              setSelectedPath(null);
            }}
            onCancel={() => {
              setConfirmRemoveTarget(null);
            }}
          />
          <Button
            className="control-button"
            isDisabled={disabled}
            aria-expanded={adding}
            onPress={({ target }) => {
              openPicker(target);
            }}
            data-testid="visual-workflow-editor-btn-definir-cette-etape"
          >
            {isPlaceholder
              ? t("ui.components.workflows.VisualWorkflowEditor.definir_cette_etape_bce00b")
              : node.kind === "fail"
                ? t(
                    "ui.components.workflows.VisualWorkflowEditor.inserer_une_etape_avant_l_ar_3288f3",
                  )
                : t("ui.components.workflows.VisualWorkflowEditor.inserer_une_etape_apres_41f755")}
          </Button>
        </div>
      ) : null}
      <details className="ovpt-disclosure visual-workflow-settings">
        <summary data-testid="visual-workflow-editor-disclosure-resultat-attendu-et-politiqu">
          {t("ui.components.workflows.VisualWorkflowEditor.resultat_attendu_et_politiqu_541c5e")}
        </summary>
        <fieldset disabled={disabled} className="visual-workflow-fields">
          <label className="space-field">
            <span>
              {t("ui.components.workflows.VisualWorkflowEditor.appels_aux_modeles_10f46c")}
            </span>
            <select
              className="control-input"
              disabled={versionOne}
              value={versionOne ? "" : readString(definition, "model_policy", "allowed_bounded")}
              onChange={(event) => {
                write({ ...definition, model_policy: event.currentTarget.value });
              }}
              data-testid="visual-workflow-editor-select-politique-indisponible-en-v1"
            >
              {versionOne ? (
                <option value="">
                  {t(
                    "ui.components.workflows.VisualWorkflowEditor.politique_indisponible_en_v1_d406b9",
                  )}
                </option>
              ) : null}
              <option value="forbidden">
                {t("ui.components.workflows.VisualWorkflowEditor.interdits_sans_modele_2a7bf2")}
              </option>
              <option value="allowed_bounded">
                {t("ui.components.workflows.VisualWorkflowEditor.autorises_dans_le_budget_d6af50")}
              </option>
            </select>
          </label>
          <WorkflowGuardFields
            label={t("ui.components.workflows.VisualWorkflowEditor.resultat_attendu_2bee37")}
            value={guard}
            onChange={(success_when) => {
              write({
                ...definition,
                completion: { ...asOptionalRecord(definition.completion), success_when },
              });
            }}
          />
        </fieldset>
      </details>
    </div>
  );
}
