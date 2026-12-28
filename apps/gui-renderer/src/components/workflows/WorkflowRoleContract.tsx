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
              ? `Contenu d’export non conforme : ${details.message}`
              : `Lecture temporairement impossible (${details.message}).`,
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
          <p className="space-muted" role="status">
            La consultation détaillée nécessite un export local, indisponible en session lecture
            seule.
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
              >
                {label}
              </Button>
            </div>
          </>
        )
      ) : current ? (
        <div className="space-error-box space-actions" role="alert">
          <span>{current.error}</span>
          <Button
            className="control-button"
            onPress={() => {
              setReadAttempt((value) => value + 1);
            }}
          >
            Relire l’export
          </Button>
        </div>
      ) : (
        <p role="status">Lecture du document…</p>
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
  boolean: "booléen",
  integer: "entier",
  null: "nul",
  number: "nombre",
  object: "objet",
  string: "texte",
};

function SchemaFields({ label, value }: { label: string; value: unknown }) {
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
        <p className="space-muted">Aucun champ nommé déclaré.</p>
      )}
    </div>
  );
}

export function WorkflowContractSchemas({ input, output }: { input: unknown; output: unknown }) {
  return (
    <>
      <SchemaFields label="Entrées attendues" value={input} />
      <SchemaFields label="Sorties prévues" value={output} />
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
  const [cursor, setCursor] = useState<string | null>(null);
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
  const shouldAutoAdvance =
    candidates.state === "ready" &&
    !matchedVersionId &&
    nextCursor !== null &&
    pagesLoaded < MAX_AUTO_SKILL_PAGES;

  useEffect(() => {
    if (!shouldAutoAdvance || !nextCursor) return;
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
          label="Exporter et afficher les entrées et sorties"
          exportHint="Crée un export local expurgé pour consulter les schémas d’entrée et de sortie."
        >
          {(document) => {
            const skill = registryDefinition(document, ["unleash.skill.v1", "unleash.skill.v2"]);
            return skill?.skill_id === id && skill.version === version ? (
              <WorkflowContractSchemas input={skill.input_schema} output={skill.output_schema} />
            ) : (
              <p className="space-muted">Schémas indisponibles pour cette compétence.</p>
            );
          }}
        </RegistryContractExcerpt>
      ) : readError ? (
        <div className="space-error-box space-actions" role="alert">
          <span>Erreur lors de la lecture de la compétence ({readError.message}).</span>
          <Button
            className="control-button"
            onPress={() => {
              setRetryAttempt((n) => n + 1);
            }}
          >
            Réessayer
          </Button>
        </div>
      ) : candidates.state === "loading" ||
        shouldAutoAdvance ||
        (matchedVersionId && reading.state === "loading") ? (
        <p role="status">Recherche de la compétence…</p>
      ) : !matchedVersionId && nextCursor !== null ? (
        <div className="space-actions">
          <p className="space-muted" role="status">
            Liste partielle : la compétence exacte n’a pas encore été trouvée sur les pages lues.
          </p>
          <Button
            className="control-button"
            onPress={() => {
              setCursor(nextCursor);
              setPagesLoaded((count) => count + 1);
            }}
          >
            Poursuivre la recherche
          </Button>
        </div>
      ) : (
        <p className="space-muted">La compétence exacte est indisponible dans ce registre.</p>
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
  const [roleRetryAttempt, setRoleRetryAttempt] = useState(0);
  const request = useMemo<GuiQueryInput>(
    () => ({
      project_id: projectId,
      payload: { role_id: id, version },
    }),
    [projectId, id, version],
  );
  const reading = useIpcRead(transport, "GetRoleVersion", request, asRecord, roleRetryAttempt);
  if (reading.state === "loading") return <p role="status">Lecture du rôle publié…</p>;
  if (reading.state === "error") {
    const isNotFound = reading.code === "NotFoundOrHidden" || reading.code === "NotFound";
    if (isNotFound) {
      return (
        <div
          className="space-muted space-actions"
          role="status"
          data-testid="workflow-role-not-found"
        >
          <span>Le rôle demandé (v{String(version)}) est introuvable dans ce registre.</span>
          <Button
            className="control-button"
            onPress={() => {
              setRoleRetryAttempt((n) => n + 1);
            }}
          >
            Relire le rôle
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
        <span>Impossible de lire le rôle publié ({reading.message ?? "erreur de lecture"}).</span>
        <Button
          className="control-button"
          onPress={() => {
            setRoleRetryAttempt((n) => n + 1);
          }}
        >
          Réessayer
        </Button>
      </div>
    );
  }
  const target = registryTarget(reading.data, "role", { id, version });
  if (!target)
    return <p className="space-muted">Le rôle relu diffère de la version sélectionnée.</p>;
  const ref = asOptionalRecord(asOptionalRecord(reading.data.model_policy)?.policy_ref);
  const policyId = readString(ref ?? {}, "id");
  const policyVersion = readNumber(ref ?? {}, "version", 0);
  return (
    <section aria-label="Contrat du rôle" className="visual-workflow-group">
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
        label="Exporter et afficher la compétence du rôle"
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
            <p className="space-muted">Aucune compétence d’entrée exploitable pour ce rôle.</p>
          );
        }}
      </RegistryContractExcerpt>
    </section>
  );
}
