// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useMemo, useState } from "react";
import { Button } from "react-aria-components";
import {
  readRegistryVersionExport,
  readWorkflowExportRef,
  VERSION_DIGEST,
} from "../components/workflows/workflowVersionExport";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { CatalogDetails, CatalogMeta } from "./catalogPresentation";
import { StructuredDataView } from "../components/ui/StructuredDetailModal";
import {
  CommandFeedbackBox,
  QueryStateView,
  asOptionalRecord,
  asRecord,
  readOptionalString,
  useSpaceCommand,
} from "./shared";
import { t, useI18n, createLocalizedMap } from "../i18n";

const publicationLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["published", "ui.spaces.RegistryPreview.publiee_ebef6e"],
  ["retired", "ui.spaces.RegistryPreview.retiree_780e89"],
  ["deprecated", "ui.spaces.RegistryPreview.depreciee_9dfce3"],
  ["revoked", "ui.spaces.RegistryPreview.revoquee_fb33e9"],
]);

const capabilityLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["evidence.read", "ui.spaces.RegistryPreview.lire_les_preuves_d22754"],
  ["leader.decide", "ui.spaces.RegistryPreview.rendre_une_decision_de_super_f2b8fd"],
  ["workspace.read", "ui.spaces.RegistryPreview.lire_l_espace_de_travail_38341a"],
  ["workspace.write", "ui.spaces.RegistryPreview.modifier_l_espace_de_travail_bd8776"],
  ["git.inspect", "ui.spaces.RegistryPreview.consulter_git_fc115e"],
  ["git.write", "ui.spaces.RegistryPreview.modifier_git_78ba25"],
  ["registry.search", "ui.spaces.RegistryPreview.rechercher_dans_le_registre_8e2023"],
  ["network.http", "ui.spaces.RegistryPreview.acceder_au_reseau_http_7daa8c"],
  ["process.spawn", "ui.spaces.RegistryPreview.lancer_des_processus_f4f853"],
]);
const validatorLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["json_schema", "ui.spaces.RegistryPreview.structure_des_donnees_34dbdc"],
  ["artifact_present", "ui.spaces.RegistryPreview.presence_du_livrable_57a112"],
  ["discovery_receipt_present", "ui.spaces.RegistryPreview.recherche_prealable_consigne_04e8ae"],
  ["command_exit", "ui.spaces.RegistryPreview.resultat_d_une_commande_812443"],
  ["human_approval", "ui.spaces.RegistryPreview.approbation_humaine_6c3db3"],
]);

const dependencyKindLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["skill", "ui.spaces.ChatSpace.competence_af548e"],
  ["role", "ui.components.HierarchyInspector.role_8b8247"],
  ["contract", "ui.spaces.RegistryPreview.contrat_d008bd"],
]);
const dependencyScopeLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["project", "ui.spaces.RegistryPreview.projet_0046db"],
  ["global", "ui.spaces.RegistryPreview.global_9027cc"],
  ["repository", "ui.spaces.RegistryPreview.depot_10b6f4"],
]);

function formatRegistryDependencyLabel(dependency: string): string {
  const match = /^(skill|role|contract):(project|global|repository):([^:]+):(.+?)@(\d+)$/u.exec(
    dependency.trim(),
  );
  if (match) {
    const [, kind = "", scope = "", , name = "", version = ""] = match;
    const kindLabel = dependencyKindLabels.get(kind) ?? kind;
    const scopeLabel = dependencyScopeLabels.get(scope) ?? scope;
    return `${kindLabel} · ${name} v${version} (${scopeLabel})`;
  }
  return dependency.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    "projet",
  );
}

function stringItems(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function declaredDefinition(document: Record<string, unknown>): Record<string, unknown> | null {
  const known = (value: Record<string, unknown> | null) =>
    value && ["unleash.role.v1", "unleash.skill.v1"].includes(String(value.schema_version))
      ? value
      : null;
  const direct = known(document);
  if (direct) return direct;
  const text = readOptionalString(document, "instructions_markdown");
  if (!text) return null;
  try {
    return known(asOptionalRecord(JSON.parse(text)));
  } catch {
    return null;
  }
}

export function RegistryDocumentPreview({ document }: { document: Record<string, unknown> }) {
  useI18n();
  const definition = declaredDefinition(document);
  const contract = asOptionalRecord(document.contract);
  const rules =
    contract && Array.isArray(contract.rules)
      ? contract.rules.flatMap((rule) => {
          const item = asOptionalRecord(rule);
          return item ? [item] : [];
        })
      : [];
  const dependencies = stringItems(document.dependencies);
  const capabilities = [
    ...new Set([
      ...stringItems(document.permissions),
      ...stringItems(definition?.requested_capabilities),
    ]),
  ];
  const responsibilities = stringItems(definition?.responsibilities);
  const references =
    definition && Array.isArray(definition.contracts)
      ? definition.contracts.flatMap((value) => {
          const item = asOptionalRecord(value);
          const id = item ? readOptionalString(item, "id") : null;
          return id ? [id] : [];
        })
      : [];
  const instructions = definition
    ? readOptionalString(definition, "instructions")
    : readOptionalString(document, "instructions_markdown");
  const title =
    (definition ? readOptionalString(definition, "name") : null) ??
    readOptionalString(document, "title");
  const objective = definition ? readOptionalString(definition, "objective") : null;
  const contractRef = contract ? readOptionalString(contract, "contract_ref") : null;
  return (
    <div className="exploration-contract">
      {title ? <h4>{title}</h4> : null}
      {objective ? <p>{objective}</p> : null}
      {responsibilities.length > 0 ? (
        <>
          <h4>{t("ui.spaces.RegistryPreview.consignes")}</h4>
          <ul>
            {responsibilities.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </>
      ) : null}
      {instructions ? (
        <>
          <h4>{t("ui.spaces.RegistryPreview.consignes")}</h4>
          <pre>{instructions}</pre>
        </>
      ) : null}
      <h4>{t("ui.spaces.ConnectorSetup.autorisations_demandees_8cf924")}</h4>
      {capabilities.length > 0 ? (
        <ul className="exploration-permissions">
          {capabilities.map((value) => (
            <li key={value}>{capabilityLabels.get(value) ?? value}</li>
          ))}
        </ul>
      ) : (
        <p className="catalog-caption">
          {t("ui.spaces.RegistryPreview.aucune_capacite_demandee_dan_cc156c")}
        </p>
      )}
      <h4>{t("ui.spaces.RegistryPreview.contrat_de_resultat_22ea6f")}</h4>
      {rules.length > 0 ? (
        <ul>
          {rules.map((rule, index) => (
            <li key={readOptionalString(rule, "id") ?? String(index)}>
              {validatorLabels.get(String(rule.validator)) ??
                readOptionalString(rule, "validator") ??
                t("ui.spaces.RegistryPreview.controle_declare_d391e5")}
              {rule.severity === "required" ? " · requis" : ""}
              {rule.on_unknown === "block"
                ? t("ui.spaces.RegistryPreview.bloque_si_le_resultat_reste__ac12f2")
                : ""}
            </li>
          ))}
        </ul>
      ) : contractRef ? (
        <p>{contractRef}</p>
      ) : references.length > 0 ? (
        <ul>
          {references.map((id) => (
            <li key={id}>{id}</li>
          ))}
        </ul>
      ) : (
        <p className="catalog-caption">
          {contract && Object.keys(contract).length > 0
            ? t("ui.spaces.RegistryPreview.contrat_structure_disponible_f0458d")
            : t("ui.spaces.RegistryPreview.aucun_controle_de_resultat_d_db3713")}
        </p>
      )}
      {dependencies.length > 0 ? (
        <>
          <h4>{t("ui.spaces.RegistryPreview.dependances_declarees_8ad177")}</h4>
          <ul>
            {dependencies.map((dependency) => (
              <li key={dependency}>{formatRegistryDependencyLabel(dependency)}</li>
            ))}
          </ul>
        </>
      ) : null}
      <CatalogDetails title={t("ui.spaces.RegistryPreview.document_complet_et_schemas_b388bd")}>
        <StructuredDataView
          compact
          fields={[{ label: "Sections du document", value: String(Object.keys(document).length) }]}
          data={document}
        />
      </CatalogDetails>
    </div>
  );
}

function decodeDraft(value: unknown) {
  const record = asRecord(value);
  const draftId = readOptionalString(record, "draft_id");
  const content = readOptionalString(record, "content");
  if (!content) return { draftId, document: null, text: null };
  try {
    return { draftId, document: asOptionalRecord(JSON.parse(content)), text: content };
  } catch {
    return { draftId, document: null, text: content };
  }
}

function RegistryPublishedPreview({
  transport,
  projectId,
  kind,
  versionId,
  digest,
  scope,
  registryVersionKey,
  readOnlySession,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  kind: "skill" | "role";
  versionId: string;
  digest: string;
  scope: string | null;
  registryVersionKey: string;
  readOnlySession: boolean;
}) {
  useI18n();
  const exportNoticeId = useId();
  const command = useSpaceCommand(transport);
  const reference = readWorkflowExportRef(command.state);
  const [readAttempt, setReadAttempt] = useState(0);
  const [read, setRead] = useState<
    | { reference: string; attempt: number; document: Record<string, unknown> }
    | { reference: string; attempt: number; error: string }
    | null
  >(null);
  const current = read?.reference === reference && read.attempt === readAttempt ? read : null;
  useEffect(() => {
    if (!reference) return;
    const cancel = new AbortController();
    void readRegistryVersionExport(
      transport,
      projectId,
      scope === "global" ? null : projectId,
      kind,
      versionId,
      digest,
      reference,
      cancel.signal,
      registryVersionKey,
    ).then(
      (document) => {
        if (!cancel.signal.aborted) setRead({ reference, attempt: readAttempt, document });
      },
      (error: unknown) => {
        if (!cancel.signal.aborted)
          setRead({
            reference,
            attempt: readAttempt,
            error:
              error instanceof Error
                ? error.message
                : t("ui.spaces.RegistryPreview.apercu_indisponible_4f0d6e"),
          });
      },
    );
    return () => {
      cancel.abort();
    };
  }, [
    reference,
    readAttempt,
    transport,
    projectId,
    scope,
    kind,
    versionId,
    digest,
    registryVersionKey,
  ]);
  if (current && "document" in current)
    return <RegistryDocumentPreview document={current.document} />;
  const blocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "stale_lineage" ||
    command.state.kind === "retryable";
  return (
    <div className="exploration-contract">
      <p
        id={exportNoticeId}
        className="catalog-caption"
        data-testid="registry-preview-export-notice"
      >
        {readOnlySession
          ? t("ui.spaces.RegistryPreview.la_creation_d_un_export_filt_f281b8")
          : t("ui.spaces.RegistryPreview.cette_action_cree_et_enregis_08fd6b")}
      </p>
      {!reference ? (
        <div className="space-actions">
          <Button
            className="control-button"
            aria-describedby={exportNoticeId}
            isDisabled={readOnlySession || blocked || command.state.kind === "submitting"}
            onPress={() => {
              if (readOnlySession) return;
              void command.submit("ExportBundle", {
                projectId,
                payload: {
                  target_ref: { kind: `${kind}_version`, id: versionId, digest },
                  format: "json",
                  include_dependencies: false,
                },
              });
            }}
            data-testid="registry-preview-btn-charger-l-apercu"
          >
            {t("ui.spaces.RegistryPreview.charger_l_apercu_91c4ea")}{" "}
          </Button>
          {!readOnlySession ? (
            <span className="catalog-caption" data-testid="registry-preview-export-action-hint">
              {t("ui.spaces.RegistryPreview.cree_un_export_enregistre_co_6284ff")}{" "}
            </span>
          ) : null}
        </div>
      ) : null}
      {reference && !current ? (
        <p role="status" data-testid="registry-preview-alert-lecture-du-document">
          {t("ui.components.workflows.WorkflowRoleContract.lecture_du_document_f74989")}
        </p>
      ) : null}
      {current && "error" in current ? (
        <div
          className="space-error-box"
          role="alert"
          data-testid="registry-preview-alert-item-l353"
        >
          <p>{current.error}</p>
          <Button
            className="control-button"
            onPress={() => {
              setReadAttempt((value) => value + 1);
            }}
            data-testid="registry-preview-btn-relire-cet-export"
          >
            {t("ui.spaces.RegistryPreview.relire_cet_export_0e4b45")}{" "}
          </Button>
        </div>
      ) : null}
      <CommandFeedbackBox
        state={command.state}
        testId="registry-preview-feedback"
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

export function RegistryPreview({
  transport,
  projectId,
  kind,
  aggregateId,
  draft,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  kind: "skill" | "role";
  aggregateId: string;
  draft: boolean;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const request = useMemo<GuiQueryInput>(
    () => ({
      project_id: projectId,
      payload: draft ? { draft_id: aggregateId } : { registry_version_id: aggregateId },
    }),
    [projectId, aggregateId, draft],
  );
  const draftRead = useIpcRead(
    transport,
    kind === "skill" ? "GetSkillDraft" : "GetRoleDraft",
    draft ? request : null,
    decodeDraft,
  );
  const versionRead = useIpcRead(
    transport,
    kind === "skill" ? "GetSkillVersion" : "GetRoleVersion",
    draft ? null : request,
    asRecord,
  );
  if (draft)
    return (
      <QueryStateView
        reading={draftRead}
        emptyCheck={() => false}
        emptyLabel=""
        errorLabel={t("ui.spaces.RegistryPreview.le_brouillon_est_indisponibl_3db715")}
        loadingLabel={t("ui.spaces.RegistryPreview.lecture_des_consignes_27ec3d")}
        testId="registry-preview-query-item-l416"
      >
        {(data) =>
          data.draftId !== aggregateId ? (
            <p role="alert" data-testid="registry-preview-alert-le-brouillon-relu-ne-corresp">
              {t("ui.spaces.RegistryPreview.le_brouillon_relu_ne_corresp_2588ec")}
            </p>
          ) : data.document ? (
            <RegistryDocumentPreview document={data.document} />
          ) : (
            <pre>
              {data.text ?? t("ui.spaces.RegistryPreview.contenu_du_brouillon_indispo_7cb25e")}
            </pre>
          )
        }
      </QueryStateView>
    );
  return (
    <QueryStateView
      reading={versionRead}
      emptyCheck={() => false}
      emptyLabel=""
      errorLabel={t("ui.spaces.RegistryPreview.la_version_est_indisponible_db4d90")}
      loadingLabel={t("ui.spaces.RegistryPreview.lecture_de_la_version_812fbe")}
      testId="registry-preview-query-item-l437"
    >
      {(version) => {
        // AUI-3411 : vérifier l'identité et le type de la version avant de choisir la source du document.
        const identityMatches = version.version_id === aggregateId && version.entry_kind === kind;
        if (!identityMatches) {
          return (
            <div className="exploration-contract">
              <p role="alert" data-testid="registry-preview-alert-la-version-relue-ne-correspo">
                {t("ui.spaces.RegistryPreview.la_version_relue_ne_correspo_84256f")}
              </p>
            </div>
          );
        }
        const digest = readOptionalString(version, "content_hash");
        const entryId = readOptionalString(version, "id");
        const scope = readOptionalString(version, "scope_kind");
        const owner = readOptionalString(version, "namespace");
        const number = version.version;
        const versionKey =
          entryId &&
          scope &&
          owner &&
          Number.isSafeInteger(number) &&
          typeof number === "number" &&
          number > 0
            ? `${kind}:${scope}:${owner}:${entryId}@${String(number)}`
            : null;
        const inlineDocument =
          asOptionalRecord(version.document) ??
          (readOptionalString(version, "instructions_markdown") !== null ? version : null);
        return (
          <div className="exploration-contract">
            <CatalogMeta
              rows={[
                [
                  "Publication",
                  publicationLabels.get(String(version.status)) ?? "État non renseigné",
                ],
                ["Version", typeof version.version === "number" ? version.version : null],
              ]}
            />
            {inlineDocument ? (
              <>
                <p className="catalog-caption" data-testid="registry-preview-inline-note">
                  {t("ui.spaces.RegistryPreview.consultation_directe_du_docu_5c6d40")}{" "}
                </p>
                <RegistryDocumentPreview document={inlineDocument} />
              </>
            ) : versionKey && digest && VERSION_DIGEST.test(digest) ? (
              <RegistryPublishedPreview
                transport={transport}
                projectId={projectId}
                kind={kind}
                versionId={aggregateId}
                digest={digest}
                scope={scope}
                registryVersionKey={versionKey}
                readOnlySession={readOnlySession}
              />
            ) : (
              <p role="alert" data-testid="registry-preview-alert-la-version-relue-ne-correspo-2">
                {t("ui.spaces.RegistryPreview.la_version_relue_ne_correspo_84256f")}
              </p>
            )}
          </div>
        );
      }}
    </QueryStateView>
  );
}
