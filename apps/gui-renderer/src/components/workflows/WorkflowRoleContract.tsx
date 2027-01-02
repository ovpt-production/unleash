// SPDX-License-Identifier: Apache-2.0
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "react-aria-components";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { CatalogMeta } from "../../spaces/catalogPresentation";
import {
  asOptionalRecord,
  asRecord,
  CommandFeedbackBox,
  decodeRecordList,
  extractErrorDetails,
  readNumber,
  readString,
  useSpaceCommand,
} from "../../spaces/shared";
import {
  readRegistryVersionExport,
  readWorkflowExportRef,
  VERSION_DIGEST,
} from "./workflowVersionExport";
import { t, useI18n } from "../../i18n";

type RegistryKind = "role" | "skill";
type RegistryTarget = {
  kind: RegistryKind;
  id: string;
  digest: string;
  scope: string;
  key: string;
};

function registryTarget(
  row: Record<string, unknown>,
  kind: RegistryKind,
  reference: { id: string; version: number },
): RegistryTarget | null {
  const { id, version } = reference;
  const scope = readString(row, "scope_kind");
  const namespace = readString(row, "namespace");
  const versionId = readString(row, "version_id");
  const digest = readString(row, "content_hash");
  if (
    row.entry_kind !== kind ||
    row.id !== id ||
    row.version !== version ||
    !namespace ||
    !versionId ||
    !["global", "project", "repository"].includes(scope) ||
    !VERSION_DIGEST.test(digest)
  )
    return null;
  return {
    kind,
    id: versionId,
    digest,
    scope,
    key: `${kind}:${scope}:${namespace}:${id}@${String(version)}`,
  };
}

function registryDefinition(
  document: Record<string, unknown>,
  versionNames: readonly string[],
): Record<string, unknown> | null {
  if (versionNames.includes(readString(document, "schema_version"))) return document;
  try {
    const body = asOptionalRecord(JSON.parse(readString(document, "instructions_markdown")));
    return body && versionNames.includes(readString(body, "schema_version")) ? body : null;
  } catch {
    return null;
  }
}

function RegistryContractExcerpt({
  transport,
  projectId,
  target,
  label,
  exportHint,
  children,
}: {
  transport: TransportAdapter;
  projectId: string;
  target: RegistryTarget;
  label: string;
  exportHint: string;
  children: (value: Record<string, unknown>) => ReactNode;
}) {
  useI18n();
  const { remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const command = useSpaceCommand(transport);
  const reference = readWorkflowExportRef(command.state);
  const [readAttempt, setReadAttempt] = useState(0);
  const [read, setRead] = useState<
    | { reference: string; attempt: number; document: Record<string, unknown> }
    | { reference: string; attempt: number; error: string; invalidContent: boolean }
    | null
  >(null);
  const current =
    read && read.reference === reference && read.attempt === readAttempt ? read : null;
  const { kind, id, digest, scope, key } = target;
  const blocked =
    readOnlySession ||
    ["submitting", "retryable", "outcome_unknown", "stale_lineage"].includes(command.state.kind);
  useEffect(() => {
    if (!reference) return;
    const cancel = new AbortController();
    void readRegistryVersionExport(
      transport,
      projectId,
      scope === "global" ? null : projectId,
      kind,
      id,
      digest,
      reference,
      cancel.signal,
      key,
    ).then(
      (document) => {
        if (!cancel.signal.aborted) setRead({ reference, attempt: readAttempt, document });
      },
      (error: unknown) => {
        if (!cancel.signal.aborted) {
          const details = extractErrorDetails(error);
          const invalidContent =
            details.code === null &&
            /ne correspond pas|incohérente|invalide|incomplet|dépasse la taille/iu.test(
              details.message,
            );
          setRead({
            reference,
            attempt: readAttempt,
            error: invalidContent
              ? t(
                  "ui.components.workflows.WorkflowRoleContract.contenu_d_export_non_conform_702230",
                  { p0: details.message },
                )
              : t(
                  "ui.components.workflows.WorkflowRoleContract.lecture_temporairement_impos_3bc6b1",
                  { p0: details.message },
                ),
            invalidContent,
          });
        }
      },
    );
    return () => {
      cancel.abort();
    };
  }, [reference, readAttempt, transport, projectId, kind, id, digest, scope, key]);

  if (current && "document" in current) return children(current.document);
  return (
    <div className="space-stack">
      {!reference ? (
        readOnlySession ? (
          <p
            className="space-muted"
            role="status"
            data-testid="workflow-role-contract-alert-la-consultation-detaillee-ne"
          >
            {t(
              "ui.components.workflows.WorkflowRoleContract.la_consultation_detaillee_ne_b73ae0",
            )}{" "}
          </p>
        ) : (
          <>
            <p className="space-muted">{exportHint}</p>
            <div>
              <Button
                className="control-button"
                isDisabled={blocked}
                onPress={() => {
                  void command.submit("ExportBundle", {
                    projectId,
                    payload: {
                      target_ref: { kind: `${kind}_version`, id, digest },
                      format: "json",
                      include_dependencies: false,
                    },
                  });
                }}
                data-testid="workflow-role-contract-btn-item-l169"
              >
                {label}
              </Button>
            </div>
          </>
        )
      ) : current ? (
        <div
          className="space-error-box space-actions"
          role="alert"
          data-testid="workflow-role-contract-alert-item-l189"
        >
          <span>{current.error}</span>
          <Button
            className="control-button"
            onPress={() => {
              setReadAttempt((value) => value + 1);
            }}
            data-testid="workflow-role-contract-btn-relire-l-export"
          >
            {t("ui.components.workflows.PublishedWorkflowGraph.relire_l_export_ffa4cd")}{" "}
          </Button>
        </div>
      ) : (
        <p role="status" data-testid="workflow-role-contract-alert-lecture-du-document">
          {t("ui.components.workflows.WorkflowRoleContract.lecture_du_document_f74989")}
        </p>
      )}
      <CommandFeedbackBox
        state={command.state}
        testId={`${kind}-workflow-contract-export-feedback`}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
      />
    </div>
  );
}

const schemaTypes: Readonly<Record<string, string>> = {
  array: "liste",
  get boolean() {
    return t("ui.components.workflows.WorkflowRoleContract.booleen_d28d98");
  },
  integer: "entier",
  null: "nul",
  number: "nombre",
  object: "objet",
  string: "texte",
};

function SchemaFields({ label, value }: { label: string; value: unknown }) {
  useI18n();
  const schema = asOptionalRecord(value);
  if (!schema) return null;
  const properties = Object.entries(asOptionalRecord(schema.properties) ?? {});
  const required = Array.isArray(schema.required) ? schema.required : [];
  return (
    <div>
      <h5>{label}</h5>
      {properties.length ? (
        <ul>
          {properties.map(([name, specification]) => {
            const field = asOptionalRecord(specification) ?? {};
            const type = readString(field, "type");
            return (
              <li key={name}>
                <strong>{name}</strong>
                {type ? ` · ${schemaTypes[type] ?? type}` : ""}
                {required.includes(name) ? " · obligatoire" : ""}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="space-muted">
          {t("ui.components.workflows.WorkflowRoleContract.aucun_champ_nomme_declare_6f0941")}
        </p>
      )}
    </div>
  );
}

export function WorkflowContractSchemas({ input, output }: { input: unknown; output: unknown }) {
  useI18n();
  return (
    <>
      <SchemaFields
        label={t("ui.components.workflows.WorkflowRoleContract.entrees_attendues_10a3c2")}
        value={input}
      />
      <SchemaFields
        label={t("ui.components.workflows.WorkflowRoleContract.sorties_prevues_ba5b8a")}
        value={output}
      />
    </>
  );
}

const MAX_AUTO_SKILL_PAGES = 10;

function readSkillsPage(result: unknown): {
  readonly items: readonly Record<string, unknown>[];
  readonly nextCursor: string | null;
} {
  const page = asOptionalRecord(result);
  const nextCursor =
    typeof page?.next_cursor === "string" && page.next_cursor.length > 0 ? page.next_cursor : null;
  return { items: decodeRecordList(result, ["items"]), nextCursor };
}

function WorkflowSkillContract({
  transport,
  projectId,
  id,
  version,
  scopeKind,
  owner,
}: {
  transport: TransportAdapter;
  projectId: string;
  id: string;
  version: number;
  scopeKind: string;
  owner: string;
}) {
  useI18n();
  const [cursor, setCursor] = useState<string | null>(null);
  const [seenCursors, setSeenCursors] = useState<readonly string[]>([]);
  const [pagesLoaded, setPagesLoaded] = useState(1);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const search = useMemo<GuiQueryInput>(
    () => ({
      project_id: projectId,
      payload: {
        query: id,
        scope_kind: scopeKind,
        page_size: 100,
        ...(cursor ? { opaque_cursor: cursor } : {}),
      },
    }),
    [projectId, id, scopeKind, cursor],
  );
  const candidates = useIpcRead(transport, "SearchSkills", search, readSkillsPage, retryAttempt);
  const matchedVersionId =
    candidates.state === "ready"
      ? readString(
          candidates.data.items.find(
            (item) => item.id === id && item.version === version && item.namespace === owner,
          ) ?? {},
          "version_id",
        )
      : "";
  const nextCursor = candidates.state === "ready" ? candidates.data.nextCursor : null;
  const cursorRepeated =
    nextCursor !== null && (nextCursor === cursor || seenCursors.includes(nextCursor));
  const shouldAutoAdvance =
    candidates.state === "ready" &&
    !matchedVersionId &&
    nextCursor !== null &&
    !cursorRepeated &&
    pagesLoaded < MAX_AUTO_SKILL_PAGES;

  useEffect(() => {
    if (!shouldAutoAdvance || !nextCursor) return;
    setSeenCursors((prev) => (prev.includes(nextCursor) ? prev : [...prev, nextCursor]));
    setCursor(nextCursor);
    setPagesLoaded((count) => count + 1);
  }, [nextCursor, shouldAutoAdvance]);

  const query = useMemo<GuiQueryInput | null>(
    () =>
      matchedVersionId
        ? {
            project_id: projectId,
            payload: { registry_version_id: matchedVersionId },
          }
        : null,
    [projectId, matchedVersionId],
  );
  const reading = useIpcRead(transport, "GetSkillVersion", query, asRecord, retryAttempt);
  const row = reading.state === "ready" ? reading.data : null;
  const exact =
    row &&
    row.version_id === matchedVersionId &&
    row.namespace === owner &&
    row.scope_kind === scopeKind
      ? registryTarget(row, "skill", { id, version })
      : null;
  const readError =
    candidates.state === "error"
      ? candidates
      : matchedVersionId && reading.state === "error"
        ? reading
        : null;
  return (
    <div>
      <CatalogMeta rows={[["Compétence d’entrée", `${id} · version ${String(version)}`]]} />
      {exact ? (
        <RegistryContractExcerpt
          key={exact.key}
          transport={transport}
          projectId={projectId}
          target={exact}
          label={t(
            "ui.components.workflows.WorkflowRoleContract.exporter_et_afficher_les_ent_50b138",
          )}
          exportHint="Crée un export local expurgé pour consulter les schémas d’entrée et de sortie."
        >
          {(document) => {
            const skill = registryDefinition(document, ["unleash.skill.v1", "unleash.skill.v2"]);
            return skill?.skill_id === id && skill.version === version ? (
              <WorkflowContractSchemas input={skill.input_schema} output={skill.output_schema} />
            ) : (
              <p className="space-muted">
                {t(
                  "ui.components.workflows.WorkflowRoleContract.schemas_indisponibles_pour_c_bc348e",
                )}
              </p>
            );
          }}
        </RegistryContractExcerpt>
      ) : readError ? (
        <div
          className="space-error-box space-actions"
          role="alert"
          data-testid="workflow-role-contract-alert-item-l398"
        >
          <span>
            {t("ui.components.workflows.WorkflowRoleContract.erreur_lors_de_la_lecture_de_9a481d")}
            {readError.message}).
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setRetryAttempt((n) => n + 1);
            }}
            data-testid="workflow-role-contract-btn-retry"
          >
            {t("errorBoundary.retry")}{" "}
          </Button>
        </div>
      ) : candidates.state === "loading" ||
        shouldAutoAdvance ||
        (matchedVersionId && reading.state === "loading") ? (
        <p role="status" data-testid="workflow-role-contract-alert-recherche-de-la-competence">
          {t("ui.components.workflows.WorkflowRoleContract.recherche_de_la_competence_88a1bc")}
        </p>
      ) : !matchedVersionId && nextCursor !== null ? (
        <div className="space-actions">
          <p
            className="space-muted"
            role="status"
            data-testid="workflow-role-contract-alert-liste-partielle-la-competenc"
          >
            {t(
              "ui.components.workflows.WorkflowRoleContract.liste_partielle_la_competenc_b06ab0",
            )}{" "}
          </p>
          <Button
            className="control-button"
            onPress={() => {
              if (nextCursor === cursor) {
                setRetryAttempt((n) => n + 1);
              } else {
                setSeenCursors((prev) =>
                  prev.includes(nextCursor) ? prev : [...prev, nextCursor],
                );
                setCursor(nextCursor);
              }
              setPagesLoaded((count) => count + 1);
            }}
            data-testid="workflow-role-contract-btn-poursuivre-la-recherche"
          >
            {t("ui.components.workflows.WorkflowRoleContract.poursuivre_la_recherche_409a8c")}{" "}
          </Button>
        </div>
      ) : (
        <p className="space-muted">
          {t("ui.components.workflows.WorkflowRoleContract.la_competence_exacte_est_ind_cd9d2d")}
        </p>
      )}
    </div>
  );
}

export function WorkflowRoleContract({
  transport,
  projectId,
  id,
  version,
}: {
  transport: TransportAdapter;
  projectId: string;
  id: string;
  version: number;
}) {
  useI18n();
  const [roleRetryAttempt, setRoleRetryAttempt] = useState(0);
  const request = useMemo<GuiQueryInput>(
    () => ({
      project_id: projectId,
      payload: { role_id: id, version },
    }),
    [projectId, id, version],
  );
  const reading = useIpcRead(transport, "GetRoleVersion", request, asRecord, roleRetryAttempt);
  if (reading.state === "loading")
    return (
      <p role="status" data-testid="workflow-role-contract-alert-lecture-du-role-publie">
        {t("ui.components.workflows.WorkflowRoleContract.lecture_du_role_publie_52ec37")}
      </p>
    );
  if (reading.state === "error") {
    const isNotFound = reading.code === "NotFoundOrHidden" || reading.code === "NotFound";
    if (isNotFound) {
      return (
        <div
          className="space-muted space-actions"
          role="status"
          data-testid="workflow-role-not-found"
        >
          <span>
            {t("ui.components.workflows.WorkflowRoleContract.le_role_demande_v_70582e")}
            {String(version)}
            {t("ui.components.workflows.WorkflowRoleContract.est_introuvable_dans_ce_regi_d774c1")}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setRoleRetryAttempt((n) => n + 1);
            }}
            data-testid="workflow-role-contract-btn-relire-le-role"
          >
            {t("ui.components.workflows.WorkflowRoleContract.relire_le_role_bd0428")}{" "}
          </Button>
        </div>
      );
    }
    return (
      <div
        className="space-error-box space-actions"
        role="alert"
        data-testid="workflow-role-read-error"
      >
        <span>
          {t("ui.components.workflows.WorkflowRoleContract.impossible_de_lire_le_role_p_6273d6")}
          {reading.message ?? "erreur de lecture"}).
        </span>
        <Button
          className="control-button"
          onPress={() => {
            setRoleRetryAttempt((n) => n + 1);
          }}
          data-testid="workflow-role-contract-btn-retry-2"
        >
          {t("errorBoundary.retry")}{" "}
        </Button>
      </div>
    );
  }
  const target = registryTarget(reading.data, "role", { id, version });
  if (!target)
    return (
      <p className="space-muted">
        {t("ui.components.workflows.WorkflowRoleContract.le_role_relu_differe_de_la_v_014a04")}
      </p>
    );
  const ref = asOptionalRecord(asOptionalRecord(reading.data.model_policy)?.policy_ref);
  const policyId = readString(ref ?? {}, "id");
  const policyVersion = readNumber(ref ?? {}, "version", 0);
  return (
    <section
      aria-label={t("ui.components.workflows.WorkflowRoleContract.contrat_du_role_9ec262")}
      className="visual-workflow-group"
    >
      <CatalogMeta
        rows={[
          [
            "Politique du rôle",
            policyId && policyVersion
              ? `${policyId} · version ${String(policyVersion)}`
              : "Indisponible",
          ],
        ]}
      />
      <RegistryContractExcerpt
        key={target.key}
        transport={transport}
        projectId={projectId}
        target={target}
        label={t(
          "ui.components.workflows.WorkflowRoleContract.exporter_et_afficher_la_comp_b8bec5",
        )}
        exportHint="Crée un export local expurgé pour lire la compétence d’entrée de ce rôle."
      >
        {(document) => {
          const role = registryDefinition(document, ["unleash.role.v1"]);
          const skill = asOptionalRecord(role?.entry_skill);
          const scope = asOptionalRecord(skill?.scope);
          const scopeKind = readString(scope ?? {}, "kind");
          const owner = scopeKind === "global" ? "global" : readString(scope ?? {}, "owner_id");
          const skillId = readString(skill ?? {}, "id");
          const skillVersion = readNumber(skill ?? {}, "version", 0);
          return role?.id === id &&
            role.version === version &&
            skillId &&
            skillVersion > 0 &&
            owner ? (
            <WorkflowSkillContract
              transport={transport}
              projectId={projectId}
              id={skillId}
              version={skillVersion}
              scopeKind={scopeKind}
              owner={owner}
            />
          ) : (
            <p className="space-muted">
              {t(
                "ui.components.workflows.WorkflowRoleContract.aucune_competence_d_entree_e_aa9aa6",
              )}
            </p>
          );
        }}
      </RegistryContractExcerpt>
    </section>
  );
}
