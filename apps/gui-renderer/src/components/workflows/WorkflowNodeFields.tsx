// SPDX-License-Identifier: Apache-2.0
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { StructuredDataView } from "../ui/StructuredDetailModal";
import { SmartField, type SmartFieldOption } from "../SmartField";
import { asOptionalRecord, readString } from "../../spaces/shared";
import type { WorkflowDocument } from "./visualWorkflowEditorModel";
import { t, useI18n } from "../../i18n";

const STEP_ID_PATTERN = "[a-z0-9]+([._\\-][a-z0-9]+)*";
const STEP_ID_MAX_LENGTH = 128;
const STEP_ID_REGEX = new RegExp(`^${STEP_ID_PATTERN}$`, "u");
const STEP_ID_FORMAT_HINT =
  "1 à 128 caractères ASCII : lettres minuscules, chiffres et séparateurs . _ - uniquement (ex. : etape.1)";

function isExactRepresentableNumber(trimmed: string, parsed: number): boolean {
  if (!Number.isFinite(parsed)) return false;
  if (Number.isInteger(parsed) && !Number.isSafeInteger(parsed)) return false;
  if (/^[+-]?\d+$/u.test(trimmed)) {
    try {
      return Number.isSafeInteger(parsed) && BigInt(trimmed) === BigInt(parsed);
    } catch {
      return false;
    }
  }
  return true;
}

function validateNumericBound(
  raw: string,
  {
    min,
    max,
    integer,
  }: { min?: number | undefined; max?: number | undefined; integer?: boolean | undefined },
): { valid: true; normalized: string } | { valid: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      error:
        min !== undefined
          ? t("ui.components.workflows.WorkflowNodeFields.renseignez_une_valeur_numeri_4d67b2", {
              p0: integer ? "entier " : "",
              p1: String(min),
            })
          : t("ui.components.workflows.WorkflowNodeFields.renseignez_une_valeur_numeri_a36ab2"),
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return { valid: false, error: "Saisissez un nombre valide." };
  }
  if (integer && (!Number.isInteger(parsed) || !/^[+-]?\d+$/u.test(trimmed))) {
    return {
      valid: false,
      error: t("ui.components.workflows.WorkflowNodeFields.saisissez_un_nombre_entier_s_226f6d"),
    };
  }
  if (!isExactRepresentableNumber(trimmed, parsed)) {
    return {
      valid: false,
      error: t("ui.components.workflows.WorkflowNodeFields.entier_non_representable"),
    };
  }
  if (min !== undefined && parsed < min) {
    return {
      valid: false,
      error: t("ui.components.workflows.WorkflowNodeFields.la_valeur_doit_etre_superieu_42bff3", {
        p0: String(min),
      }),
    };
  }
  if (max !== undefined && parsed > max) {
    return {
      valid: false,
      error: t("ui.components.workflows.WorkflowNodeFields.la_valeur_doit_etre_inferieu_707241", {
        p0: String(max),
      }),
    };
  }
  return { valid: true, normalized: String(parsed) };
}

export function WorkflowTextField({
  label,
  value,
  onChange,
  type = "text",
  commitOnBlur = false,
  min,
  max,
  integer = false,
  validate,
}: {
  label: string;
  value: string | number;
  onChange: (value: string) => void;
  type?: "text" | "number";
  commitOnBlur?: boolean;
  min?: number | undefined;
  max?: number | undefined;
  integer?: boolean | undefined;
  validate?: ((candidate: string) => string | null) | undefined;
}) {
  useI18n();
  const inputId = useId();
  const errorId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const isBoundedNumber = type === "number";
  const [draft, setDraft] = useState<{ source: string | number; value: string } | null>(null);
  const [validationError, setValidationError] = useState<{
    source: string | number;
    message: string;
  } | null>(null);
  const activeDraft = draft?.source === value ? draft : null;
  const activeValidationError = validationError?.source === value ? validationError.message : null;

  useLayoutEffect(() => {
    inputRef.current?.setCustomValidity("");
  }, [value]);

  function validateStepId(candidate: string): string | null {
    if (!candidate)
      return t("ui.components.workflows.WorkflowNodeFields.l_identifiant_de_l_etape_est_e6002a");
    if (candidate.length > STEP_ID_MAX_LENGTH) {
      return t("ui.components.workflows.WorkflowNodeFields.l_identifiant_ne_doit_pas_de_edcd97", {
        p0: String(STEP_ID_MAX_LENGTH),
      });
    }
    if (!STEP_ID_REGEX.test(candidate)) {
      return STEP_ID_FORMAT_HINT;
    }
    return validate?.(candidate) ?? null;
  }

  function commitDraft(input: HTMLInputElement) {
    if (!commitOnBlur || !activeDraft) return;
    const customError = validateStepId(activeDraft.value);
    if (customError !== null) {
      input.setCustomValidity(customError);
      setValidationError({ source: value, message: customError });
      input.reportValidity();
      return;
    }
    input.setCustomValidity("");
    if (!input.reportValidity()) return;
    setValidationError(null);
    if (activeDraft.value !== String(value)) {
      onChange(activeDraft.value);
    }
    setDraft(null);
  }

  const numericError =
    isBoundedNumber && activeDraft !== null
      ? (() => {
          const checked = validateNumericBound(activeDraft.value, { min, max, integer });
          return checked.valid ? null : checked.error;
        })()
      : null;
  const displayedError = isBoundedNumber ? numericError : activeValidationError;
  const describedBy =
    [commitOnBlur ? hintId : null, displayedError ? errorId : null].filter(Boolean).join(" ") ||
    undefined;

  return (
    <div className="space-field">
      <label htmlFor={inputId}>{label}</label>
      <input
        ref={inputRef}
        id={inputId}
        className="control-input"
        type={type}
        value={activeDraft !== null ? activeDraft.value : value}
        required={commitOnBlur}
        maxLength={commitOnBlur ? STEP_ID_MAX_LENGTH : undefined}
        min={isBoundedNumber ? min : undefined}
        max={isBoundedNumber ? max : undefined}
        step={isBoundedNumber && integer ? 1 : undefined}
        pattern={commitOnBlur ? STEP_ID_PATTERN : undefined}
        title={commitOnBlur ? STEP_ID_FORMAT_HINT : undefined}
        aria-invalid={displayedError !== null || undefined}
        aria-describedby={describedBy}
        onChange={(event) => {
          const nextValue = event.currentTarget.value;
          event.currentTarget.setCustomValidity("");
          if (commitOnBlur) {
            setDraft({ source: value, value: nextValue });
            if (activeValidationError !== null) {
              const nextErr = validateStepId(nextValue);
              setValidationError(nextErr !== null ? { source: value, message: nextErr } : null);
            }
            return;
          }
          if (isBoundedNumber) {
            const checked = validateNumericBound(nextValue, { min, max, integer });
            if (checked.valid) {
              setDraft(null);
              onChange(checked.normalized);
            } else {
              setDraft({ source: value, value: nextValue });
            }
            return;
          }
          onChange(nextValue);
        }}
        onKeyDown={(event) => {
          if (!commitOnBlur || event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          commitDraft(event.currentTarget);
        }}
        onBlur={(event) => {
          if (commitOnBlur) {
            commitDraft(event.currentTarget);
          }
        }}
        data-testid="workflow-node-fields-input-item-l143"
      />
      {commitOnBlur ? (
        <span id={hintId} className="space-muted">
          {STEP_ID_FORMAT_HINT}
        </span>
      ) : null}
      {displayedError ? (
        <span
          id={errorId}
          className="space-error-box"
          role="alert"
          data-testid="workflow-node-fields-alert-item-l196"
        >
          {displayedError}
        </span>
      ) : null}
    </div>
  );
}

export function WorkflowGuardFields({
  value,
  onChange,
  label = "Condition",
}: {
  value: unknown;
  onChange: (guard: WorkflowDocument) => void;
  label?: string;
}) {
  useI18n();
  const guard = asOptionalRecord(value) ?? {};
  const op = readString(guard, "op", "exists");
  if ((op === "all" || op === "any") && Array.isArray(guard.terms)) {
    const terms: unknown[] = guard.terms;
    return (
      <fieldset className="visual-workflow-group">
        <legend>
          {label} ·{" "}
          {op === "all"
            ? t("ui.components.workflows.WorkflowNodeFields.toutes_les_conditions_eee4f8")
            : "Au moins une condition"}
        </legend>
        {terms.map((term, index) => (
          <WorkflowGuardFields
            key={`term-${String(index)}`}
            value={term}
            label={`Condition ${String(index + 1)}`}
            onChange={(next) => {
              onChange({
                ...guard,
                terms: terms.map((entry, i) => (i === index ? next : entry)),
              });
            }}
          />
        ))}
      </fieldset>
    );
  }
  if (op === "not")
    return (
      <WorkflowGuardFields
        label={t("ui.components.workflows.WorkflowNodeFields.p0_inversee_9bec29", { p0: label })}
        value={guard.term}
        onChange={(term) => {
          onChange({ ...guard, term });
        }}
      />
    );
  return (
    <fieldset className="visual-workflow-group">
      <legend>{label}</legend>
      <label className="space-field">
        <span>{t("ui.components.workflows.WorkflowNodeFields.comparaison_17198b")}</span>
        <select
          className="control-input"
          value={op}
          onChange={(event) => {
            const next = event.currentTarget.value;
            onChange(
              next === "exists"
                ? { op: next, path: readString(guard, "path", "/input/ready") }
                : {
                    op: next,
                    path: readString(guard, "path", "/input/ready"),
                    value: ["gt", "gte", "lt", "lte"].includes(next)
                      ? Number.isSafeInteger(guard.value)
                        ? guard.value
                        : 0
                      : guard.value === undefined
                        ? true
                        : guard.value,
                  },
            );
          }}
          data-testid="workflow-node-fields-select-conservee"
        >
          <option value="exists">
            {t("ui.components.workflows.WorkflowNodeFields.la_donnee_existe_8a84fc")}
          </option>
          <option value="eq">
            {t("ui.components.workflows.WorkflowNodeFields.est_egal_a_78d9f2")}
          </option>
          <option value="ne">
            {t("ui.components.workflows.WorkflowNodeFields.est_different_de_a2e480")}
          </option>
          <option value="gt">
            {t("ui.components.workflows.WorkflowNodeFields.est_superieur_a_054f0c")}
          </option>
          <option value="gte">
            {t("ui.components.workflows.WorkflowNodeFields.est_superieur_ou_egal_a_b83818")}
          </option>
          <option value="lt">
            {t("ui.components.workflows.WorkflowNodeFields.est_inferieur_a_2657ac")}
          </option>
          <option value="lte">
            {t("ui.components.workflows.WorkflowNodeFields.est_inferieur_ou_egal_a_ff9013")}
          </option>
          {!["exists", "eq", "ne", "gt", "gte", "lt", "lte"].includes(op) ? (
            <option value={op}>
              {op} {t("ui.components.workflows.WorkflowNodeFields.conservee_962fc3")}
            </option>
          ) : null}
        </select>
      </label>
      <WorkflowTextField
        label={t("ui.components.workflows.WorkflowNodeFields.chemin_de_la_donnee_e907ca")}
        value={readString(guard, "path")}
        onChange={(path) => {
          onChange({ ...guard, path });
        }}
      />
      {op !== "exists" && op !== "in" ? (
        <WorkflowScalarField
          label={t("ui.components.workflows.WorkflowNodeFields.valeur_attendue_cc67f3")}
          value={guard.value}
          onChange={(next) => {
            onChange({ ...guard, value: next });
          }}
        />
      ) : null}
      {op === "in" ? (
        <p className="space-muted">
          {t("ui.components.workflows.WorkflowNodeFields.la_liste_de_valeurs_est_cons_a0a8d2")}{" "}
        </p>
      ) : null}
    </fieldset>
  );
}

function WorkflowScalarField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: unknown;
  onChange: (next: unknown) => void;
}) {
  useI18n();
  const inputId = useId();
  const errorId = useId();
  const [numericDraft, setNumericDraft] = useState<string | null>(null);
  const type = value === null ? "null" : typeof value;
  const scalar = ["string", "number", "boolean", "null", "undefined"].includes(type);
  const trimmedDraft = numericDraft?.trim() ?? "";
  const parsedDraft = trimmedDraft ? Number(trimmedDraft) : Number.NaN;
  const isInvalidNumeric =
    typeof value === "number" &&
    numericDraft !== null &&
    (!trimmedDraft || !isExactRepresentableNumber(trimmedDraft, parsedDraft));
  if (!scalar)
    return (
      <details className="ovpt-disclosure q20-tech-details">
        <summary data-testid="workflow-node-fields-disclosure-donnee-structuree-conservee">
          {label}{" "}
          {t("ui.components.workflows.WorkflowNodeFields.donnee_structuree_conservee_28d728")}
        </summary>
        <StructuredDataView compact data={value} />
      </details>
    );
  return (
    <div className="visual-workflow-scalar">
      <div className="space-field">
        <label htmlFor={inputId}>{label}</label>
        {typeof value === "boolean" ? (
          <select
            id={inputId}
            className="control-input"
            aria-label={label}
            value={String(value)}
            onChange={(event) => {
              onChange(event.currentTarget.value === "true");
            }}
            data-testid="workflow-node-fields-select-label"
          >
            <option value="false">
              {t("ui.components.workflows.WorkflowNodeFields.non_false_e46a0e")}
            </option>
            <option value="true">
              {t("ui.components.workflows.WorkflowNodeFields.oui_true_e7d1cc")}
            </option>
          </select>
        ) : (
          <input
            id={inputId}
            className="control-input"
            aria-label={label}
            aria-invalid={isInvalidNumeric || undefined}
            aria-describedby={isInvalidNumeric ? errorId : undefined}
            value={
              typeof value === "number"
                ? (numericDraft ?? String(value))
                : typeof value === "string"
                  ? value
                  : ""
            }
            disabled={type === "null"}
            onBlur={() => {
              if (!isInvalidNumeric) {
                setNumericDraft(null);
              }
            }}
            onChange={(event) => {
              const text = event.currentTarget.value;
              if (typeof value !== "number") {
                onChange(text);
                return;
              }
              // A partial or unrepresentable number must never enter the JSON as NaN or rounded.
              setNumericDraft(text);
              const trimmed = text.trim();
              const parsed = Number(trimmed);
              if (trimmed && isExactRepresentableNumber(trimmed, parsed)) onChange(parsed);
            }}
            data-testid="workflow-node-fields-input-label"
          />
        )}
        {isInvalidNumeric ? (
          <span
            id={errorId}
            className="space-error-box"
            role="alert"
            data-testid="workflow-node-fields-alert-valeur-numerique-invalide-de"
          >
            {t("ui.components.workflows.WorkflowNodeFields.valeur_numerique_invalide_de_7b8447")}{" "}
            {String(value)}).
          </span>
        ) : null}
      </div>
      <label className="space-field">
        <span>
          {t("ui.components.workflows.WorkflowNodeFields.type_de_2886b3")}{" "}
          {label.toLocaleLowerCase("fr")}
        </span>
        <select
          className="control-input"
          value={type === "undefined" ? "string" : type}
          onChange={(event) => {
            const next = event.currentTarget.value;
            setNumericDraft(null);
            onChange(
              next === "number" ? 0 : next === "boolean" ? true : next === "null" ? null : "",
            );
          }}
          data-testid="workflow-node-fields-select-item-l426"
        >
          <option value="string">
            {t("ui.components.workflows.WorkflowNodeFields.texte_ff9afe")}
          </option>
          <option value="number">{t("ui.components.workflows.WorkflowNodeFields.nombre")}</option>
          <option value="boolean">
            {t("ui.components.workflows.WorkflowNodeFields.booleen_76d7ac")}
          </option>
          <option value="null">{t("ui.components.ui.StructuredDetailModal.vide_10784a")}</option>
        </select>
      </label>
    </div>
  );
}

export function WorkflowInputFields({
  value,
  action,
  onChange,
  suggestions,
}: {
  value: unknown;
  action: boolean;
  onChange: (next: WorkflowDocument) => void;
  suggestions: readonly SmartFieldOption[];
}) {
  useI18n();
  const inputs = asOptionalRecord(value) ?? {};
  const [newKey, setNewKey] = useState("");
  const [lastRemoved, setLastRemoved] = useState<{ key: string; raw: unknown } | null>(null);
  const trimmedNewKey = newKey.trim();
  const duplicateNewKey = trimmedNewKey.length > 0 && Object.hasOwn(inputs, trimmedNewKey);
  return (
    <fieldset className="visual-workflow-group">
      <legend>{t("ui.components.workflows.WorkflowNodeFields.entrees_de_l_etape_3fc8d0")}</legend>
      {Object.entries(inputs).map(([key, raw]) => {
        const input = asOptionalRecord(raw);
        const source = action ? readString(input ?? {}, "source", "literal") : "literal";
        return (
          <div className="visual-workflow-input" key={key}>
            <div className="visual-workflow-input-heading">
              <strong>{key}</strong>
              <Button
                className="control-button"
                aria-label={t(
                  "ui.components.workflows.WorkflowNodeFields.retirer_l_entree_p0_8c5cb6",
                  { p0: key },
                )}
                onPress={() => {
                  setLastRemoved({ key, raw });
                  onChange(
                    Object.fromEntries(Object.entries(inputs).filter(([name]) => name !== key)),
                  );
                }}
                data-testid="workflow-node-fields-btn-retirer"
              >
                {t("ui.components.workflows.AutomationDataTools.retirer_54ec24")}{" "}
              </Button>
            </div>
            {action ? (
              <label className="space-field">
                <span>
                  {t("ui.components.workflows.WorkflowNodeFields.source_de_0aee37")} {key}
                </span>
                <select
                  className="control-input"
                  value={source}
                  onChange={(event) => {
                    onChange({
                      ...inputs,
                      [key]:
                        event.currentTarget.value === "path"
                          ? { source: "path", path: "/input/" }
                          : { source: "literal", value: "" },
                    });
                  }}
                  data-testid="workflow-node-fields-select-conservee-2"
                >
                  <option value="literal">
                    {t("ui.components.workflows.WorkflowNodeFields.valeur_fournie_17e442")}
                  </option>
                  <option value="path">
                    {t("ui.components.workflows.WorkflowNodeFields.donnee_du_workflow_d26a47")}
                  </option>
                  {!["literal", "path"].includes(source) ? (
                    <option value={source}>
                      {source} {t("ui.components.workflows.WorkflowNodeFields.conservee_962fc3")}
                    </option>
                  ) : null}
                </select>
              </label>
            ) : null}
            {source !== "literal" && source !== "path" ? (
              <p className="space-muted">
                {t("ui.components.workflows.WorkflowNodeFields.source_50095a")} {source}{" "}
                {t(
                  "ui.components.workflows.WorkflowNodeFields.conservee_choisissez_une_aut_cb4441",
                )}{" "}
              </p>
            ) : source === "path" ? (
              <SmartField
                label={t("ui.components.workflows.WorkflowNodeFields.donnee_pour_p0_80f3f1", {
                  p0: key,
                })}
                value={readString(input ?? {}, "path")}
                options={suggestions}
                allowCustomValue
                onValueChange={(path) => {
                  onChange({ ...inputs, [key]: { ...input, path } });
                }}
                testId="workflow-node-fields-field-donnee-pour-p0"
              />
            ) : (
              <WorkflowScalarField
                label={t("ui.components.workflows.WorkflowNodeFields.valeur_de_p0_308c2a", {
                  p0: key,
                })}
                value={action ? input?.value : raw}
                onChange={(next) => {
                  onChange({
                    ...inputs,
                    [key]: action ? { ...input, source: "literal", value: next } : next,
                  });
                }}
              />
            )}
          </div>
        );
      })}
      {Object.keys(inputs).length === 0 ? (
        <p className="space-muted">
          {t("ui.components.workflows.WorkflowNodeFields.aucune_entree_definie_dfdc5c")}
        </p>
      ) : null}
      {lastRemoved && !Object.hasOwn(inputs, lastRemoved.key) ? (
        <div
          className="space-actions"
          role="status"
          data-testid="workflow-node-fields-alert-item-l568"
        >
          <span className="space-muted">
            {t("ui.components.workflows.WorkflowNodeFields.entree_ebfb9d")} {lastRemoved.key}{" "}
            {t("ui.components.workflows.WorkflowNodeFields.retiree_18fd75")}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              onChange({ ...inputs, [lastRemoved.key]: lastRemoved.raw });
              setLastRemoved(null);
            }}
            data-testid="workflow-node-fields-btn-annuler-le-retrait"
          >
            {t("ui.components.workflows.AutomationDataTools.annuler_le_retrait_76cf24")}{" "}
          </Button>
        </div>
      ) : null}
      <div className="visual-workflow-add-input">
        <WorkflowTextField
          label={t("ui.components.workflows.WorkflowNodeFields.nom_de_la_nouvelle_entree_2c891e")}
          value={newKey}
          onChange={setNewKey}
        />
        <Button
          className="control-button"
          isDisabled={!trimmedNewKey || duplicateNewKey}
          onPress={() => {
            if (lastRemoved?.key === trimmedNewKey) setLastRemoved(null);
            onChange({
              ...inputs,
              [trimmedNewKey]: action ? { source: "literal", value: "" } : "",
            });
            setNewKey("");
          }}
          data-testid="workflow-node-fields-btn-ajouter-l-entree"
        >
          {t("ui.components.workflows.WorkflowNodeFields.ajouter_l_entree_f3373a")}{" "}
        </Button>
      </div>
      {duplicateNewKey ? (
        <p
          className="space-muted"
          role="status"
          data-testid="workflow-node-fields-alert-une-entree-nommee-existe-dej"
        >
          {t("ui.components.workflows.WorkflowNodeFields.une_entree_nommee_169e82")} {trimmedNewKey}{" "}
          {t("ui.components.workflows.WorkflowNodeFields.existe_deja_d9f893")}{" "}
        </p>
      ) : null}
    </fieldset>
  );
}
