// SPDX-License-Identifier: Apache-2.0
import { useId, useState } from "react";
import { Button } from "react-aria-components";
import { StructuredDataView } from "../ui/StructuredDetailModal";
import { SmartField, type SmartFieldOption } from "../SmartField";
import { asOptionalRecord, readString } from "../../spaces/shared";
import type { WorkflowDocument } from "./visualWorkflowEditorModel";

const STEP_ID_PATTERN = "[a-z0-9]+([._\\-][a-z0-9]+)*";
const STEP_ID_MAX_LENGTH = 128;
const STEP_ID_REGEX = new RegExp(`^${STEP_ID_PATTERN}$`, "u");
const STEP_ID_FORMAT_HINT =
  "1 à 128 caractères ASCII : lettres minuscules, chiffres et séparateurs . _ - uniquement (ex. : etape.1)";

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
          ? `Renseignez une valeur numérique (${integer ? "entier " : ""}≥ ${String(min)}).`
          : "Renseignez une valeur numérique.",
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return { valid: false, error: "Saisissez un nombre valide." };
  }
  if (integer && !Number.isInteger(parsed)) {
    return { valid: false, error: "Saisissez un nombre entier (sans décimales)." };
  }
  if (min !== undefined && parsed < min) {
    return {
      valid: false,
      error: `La valeur doit être supérieure ou égale à ${String(min)}.`,
    };
  }
  if (max !== undefined && parsed > max) {
    return {
      valid: false,
      error: `La valeur doit être inférieure ou égale à ${String(max)}.`,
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
  const inputId = useId();
  const errorId = useId();
  const hintId = useId();
  const isBoundedNumber = type === "number";
  const [draft, setDraft] = useState<{ source: string | number; value: string } | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const activeDraft = draft?.source === value ? draft : null;

  function validateStepId(candidate: string): string | null {
    if (!candidate) return "L’identifiant de l’étape est obligatoire.";
    if (candidate.length > STEP_ID_MAX_LENGTH) {
      return `L’identifiant ne doit pas dépasser ${String(STEP_ID_MAX_LENGTH)} caractères ASCII.`;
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
      setValidationError(customError);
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
  const displayedError = isBoundedNumber ? numericError : validationError;
  const describedBy =
    [commitOnBlur ? hintId : null, displayedError ? errorId : null].filter(Boolean).join(" ") ||
    undefined;

  return (
    <div className="space-field">
      <label htmlFor={inputId}>{label}</label>
      <input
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
            if (validationError !== null) {
              setValidationError(validateStepId(nextValue));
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
      />
      {commitOnBlur ? (
        <span id={hintId} className="space-muted">
          {STEP_ID_FORMAT_HINT}
        </span>
      ) : null}
      {displayedError ? (
        <span id={errorId} className="space-error-box" role="alert">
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
  const guard = asOptionalRecord(value) ?? {};
  const op = readString(guard, "op", "exists");
  if ((op === "all" || op === "any") && Array.isArray(guard.terms)) {
    const terms: unknown[] = guard.terms;
    return (
      <fieldset className="visual-workflow-group">
        <legend>
          {label} · {op === "all" ? "Toutes les conditions" : "Au moins une condition"}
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
        label={`${label} inversée`}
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
        <span>Comparaison</span>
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
        >
          <option value="exists">La donnée existe</option>
          <option value="eq">Est égal à</option>
          <option value="ne">Est différent de</option>
          <option value="gt">Est supérieur à</option>
          <option value="gte">Est supérieur ou égal à</option>
          <option value="lt">Est inférieur à</option>
          <option value="lte">Est inférieur ou égal à</option>
          {!["exists", "eq", "ne", "gt", "gte", "lt", "lte"].includes(op) ? (
            <option value={op}>{op} · conservée</option>
          ) : null}
        </select>
      </label>
      <WorkflowTextField
        label="Chemin de la donnée"
        value={readString(guard, "path")}
        onChange={(path) => {
          onChange({ ...guard, path });
        }}
      />
      {op !== "exists" && op !== "in" ? (
        <WorkflowScalarField
          label="Valeur attendue"
          value={guard.value}
          onChange={(next) => {
            onChange({ ...guard, value: next });
          }}
        />
      ) : null}
      {op === "in" ? (
        <p className="space-muted">
          La liste de valeurs est conservée. Ouvrez l’édition avancée pour la modifier.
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
  const inputId = useId();
  const errorId = useId();
  const [numericDraft, setNumericDraft] = useState<string | null>(null);
  const type = value === null ? "null" : typeof value;
  const scalar = ["string", "number", "boolean", "null", "undefined"].includes(type);
  const isInvalidNumeric =
    typeof value === "number" &&
    numericDraft !== null &&
    (!numericDraft.trim() || !Number.isFinite(Number(numericDraft)));
  if (!scalar)
    return (
      <details className="ovpt-disclosure q20-tech-details">
        <summary>{label} · donnée structurée conservée</summary>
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
          >
            <option value="false">Non (false)</option>
            <option value="true">Oui (true)</option>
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
              // A partial number such as "-" must never enter the JSON as NaN (null).
              setNumericDraft(text);
              if (text.trim() && Number.isFinite(Number(text))) onChange(Number(text));
            }}
          />
        )}
        {isInvalidNumeric ? (
          <span id={errorId} className="space-error-box" role="alert">
            Valeur numérique invalide (dernière valeur enregistrée : {String(value)}).
          </span>
        ) : null}
      </div>
      <label className="space-field">
        <span>Type de {label.toLocaleLowerCase("fr")}</span>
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
        >
          <option value="string">Texte</option>
          <option value="number">Nombre</option>
          <option value="boolean">Booléen</option>
          <option value="null">Vide</option>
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
  const inputs = asOptionalRecord(value) ?? {};
  const [newKey, setNewKey] = useState("");
  const [lastRemoved, setLastRemoved] = useState<{ key: string; raw: unknown } | null>(null);
  const trimmedNewKey = newKey.trim();
  const duplicateNewKey = trimmedNewKey.length > 0 && Object.hasOwn(inputs, trimmedNewKey);
  return (
    <fieldset className="visual-workflow-group">
      <legend>Entrées de l’étape</legend>
      {Object.entries(inputs).map(([key, raw]) => {
        const input = asOptionalRecord(raw);
        const source = action ? readString(input ?? {}, "source", "literal") : "literal";
        return (
          <div className="visual-workflow-input" key={key}>
            <div className="visual-workflow-input-heading">
              <strong>{key}</strong>
              <Button
                className="control-button"
                aria-label={`Retirer l’entrée ${key}`}
                onPress={() => {
                  setLastRemoved({ key, raw });
                  onChange(
                    Object.fromEntries(Object.entries(inputs).filter(([name]) => name !== key)),
                  );
                }}
              >
                Retirer
              </Button>
            </div>
            {action ? (
              <label className="space-field">
                <span>Source de {key}</span>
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
                >
                  <option value="literal">Valeur fournie</option>
                  <option value="path">Donnée du workflow</option>
                  {!["literal", "path"].includes(source) ? (
                    <option value={source}>{source} · conservée</option>
                  ) : null}
                </select>
              </label>
            ) : null}
            {source !== "literal" && source !== "path" ? (
              <p className="space-muted">
                Source « {source} » conservée. Choisissez une autre source pour la remplacer
                explicitement.
              </p>
            ) : source === "path" ? (
              <SmartField
                label={`Donnée pour ${key}`}
                value={readString(input ?? {}, "path")}
                options={suggestions}
                allowCustomValue
                onValueChange={(path) => {
                  onChange({ ...inputs, [key]: { ...input, path } });
                }}
              />
            ) : (
              <WorkflowScalarField
                label={`Valeur de ${key}`}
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
        <p className="space-muted">Aucune entrée définie.</p>
      ) : null}
      {lastRemoved && !Object.hasOwn(inputs, lastRemoved.key) ? (
        <div className="space-actions" role="status">
          <span className="space-muted">Entrée « {lastRemoved.key} » retirée.</span>
          <Button
            className="control-button"
            onPress={() => {
              onChange({ ...inputs, [lastRemoved.key]: lastRemoved.raw });
              setLastRemoved(null);
            }}
          >
            Annuler le retrait
          </Button>
        </div>
      ) : null}
      <div className="visual-workflow-add-input">
        <WorkflowTextField label="Nom de la nouvelle entrée" value={newKey} onChange={setNewKey} />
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
        >
          Ajouter l’entrée
        </Button>
      </div>
      {duplicateNewKey ? (
        <p className="space-muted" role="status">
          Une entrée nommée « {trimmedNewKey} » existe déjà.
        </p>
      ) : null}
    </fieldset>
  );
}
