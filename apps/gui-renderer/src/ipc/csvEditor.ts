import { t } from "../i18n"; // SPDX-License-Identifier: Apache-2.0

export type CsvColumnType =
  | "identifier_string"
  | "text"
  | "integer_minor_units"
  | "positive_quantity"
  | "non_negative_integer"
  | "currency_code";

export type CsvColumnRule = {
  readonly name: string;
  readonly column_type: CsvColumnType;
  readonly required: boolean;
  readonly unique: boolean;
};

export type CsvSchemaSpec = {
  readonly columns: readonly CsvColumnRule[];
  readonly row_id_column?: string | null;
  readonly max_rows?: number | null;
};

export const MAX_CSV_EDITOR_ROWS = 10_000;

export type ParsedCsvTable = {
  readonly headers: string[];
  readonly rows: string[][];
};

export type CsvCellIssue = {
  readonly rowIndex: number;
  readonly colIndex: number;
  readonly columnName: string;
  readonly value: string;
  readonly reason: string;
};

export const DEFAULT_CSV_SCHEMA: CsvSchemaSpec = {
  columns: [
    { name: "id", column_type: "identifier_string", required: true, unique: true },
    { name: "qty", column_type: "positive_quantity", required: true, unique: false },
  ],
  row_id_column: "id",
};

function parseCsvRecords(raw: string, separator: "," | ";"): string[][] {
  const records: string[][] = [];
  let currentRow: string[] = [];
  let currentField = "";
  let inQuotes = false;
  let afterClosingQuote = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
          afterClosingQuote = true;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === "\r" && raw[i + 1] !== "\n") {
      throw new Error(t("ui.ipc.csvEditor.retour_chariot_cr_isole_inte_8c42ac"));
    }
    if (afterClosingQuote && ch !== separator && ch !== "\r" && ch !== "\n") {
      throw new Error(t("ui.ipc.csvEditor.guillemet_csv_suivi_de_carac_438805"));
    }
    if (ch === '"') {
      if (currentField.length > 0) {
        throw new Error(t("ui.ipc.csvEditor.guillemet_csv_inattendu_dans_ad8b90"));
      }
      inQuotes = true;
    } else if (ch === separator) {
      currentRow.push(currentField);
      currentField = "";
      afterClosingQuote = false;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && raw[i + 1] === "\n") {
        i += 1;
      }
      currentRow.push(currentField);
      currentField = "";
      if (
        afterClosingQuote ||
        currentRow.some((cell) => cell.length > 0) ||
        currentRow.length > 1
      ) {
        records.push(currentRow);
      }
      currentRow = [];
      afterClosingQuote = false;
    } else {
      currentField += ch;
    }
  }

  if (inQuotes) {
    throw new Error(t("ui.ipc.csvEditor.guillemets_csv_non_refermes__77fd36"));
  }
  if (afterClosingQuote || currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    if (afterClosingQuote || currentRow.some((cell) => cell.length > 0) || currentRow.length > 1) {
      records.push(currentRow);
    }
  }
  return records;
}

export function parseCsvText(raw: string, separator: "," | ";" = ","): ParsedCsvTable {
  const cleaned = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const records = parseCsvRecords(cleaned, separator);
  if (records.length === 0) {
    throw new Error(t("ui.ipc.csvEditor.fichier_csv_vide_ligne_d_en__9a3561"));
  }
  const [headerRow, ...dataRows] = records;
  const headers = headerRow ?? [];
  if (headers.length === 0 || headers.some((h) => h.trim().length === 0)) {
    throw new Error(t("ui.ipc.csvEditor.en_tete_csv_invalide_nom_de__8d1037"));
  }
  if (new Set(headers).size !== headers.length) {
    throw new Error(t("ui.ipc.csvEditor.en_tete_csv_invalide_nom_de__280267"));
  }
  const rows = dataRows.map((row, index) => {
    if (row.length !== headers.length) {
      throw new Error(
        t("ui.ipc.csvEditor.nombre_de_colonnes_incoheren_8a26fb", {
          p0: String(index + 2),
          p1: String(headers.length),
          p2: String(row.length),
        }),
      );
    }
    return row;
  });
  return { headers, rows };
}

function escapeCsvCell(value: string, separator: "," | ";"): string {
  if (
    value.includes(separator) ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r")
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function serializeCsvTable(table: ParsedCsvTable, separator: "," | ";" = ","): string {
  const lines = [
    table.headers.map((h) => escapeCsvCell(h, separator)).join(separator),
    ...table.rows.map((row) =>
      table.headers.length === 1 && (row[0] ?? "") === ""
        ? '""'
        : table.headers.map((_, idx) => escapeCsvCell(row[idx] ?? "", separator)).join(separator),
    ),
  ];
  return `${lines.join("\n")}\n`;
}

export function parseCsvSchemaJson(
  raw: string,
  headers: readonly string[] = [],
): CsvSchemaSpec | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(t("ui.ipc.csvEditor.schema_csv_invalide_objet_js_d531b9"));
  }
  const rec = parsed as Record<string, unknown>;
  if (!Array.isArray(rec.columns)) {
    throw new Error(t("ui.ipc.csvEditor.schema_csv_invalide_champ_co_52b6a4"));
  }
  if (
    Object.keys(rec).some((key) => !["columns", "row_id_column", "max_rows"].includes(key)) ||
    (rec.row_id_column != null && typeof rec.row_id_column !== "string")
  ) {
    throw new Error(t("ui.ipc.csvEditor.propriete_de_schema_non_reco_4c84dc"));
  }
  function columnName(name: string) {
    if (headers.includes(name)) return name;
    const trimmed = name.trim();
    const matches = headers.filter((header) => header.trim() === trimmed);
    if (matches.length > 1)
      throw new Error(t("ui.ipc.csvEditor.nom_de_colonne_ambigu_utilis_10383d"));
    return matches[0] ?? trimmed;
  }
  const columns: CsvColumnRule[] = rec.columns.map((entry) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(t("ui.ipc.csvEditor.definition_de_colonne_csv_in_2e93a0"));
    }
    const c = entry as Record<string, unknown>;
    const name = typeof c.name === "string" ? columnName(c.name) : "";
    const colType = typeof c.column_type === "string" ? c.column_type : "text";
    if (!name) {
      throw new Error(t("ui.ipc.csvEditor.nom_de_colonne_manquant_dans_f40949"));
    }
    const validType: CsvColumnType =
      colType === "identifier_string" ||
      colType === "text" ||
      colType === "integer_minor_units" ||
      colType === "positive_quantity" ||
      colType === "non_negative_integer" ||
      colType === "currency_code"
        ? colType
        : "text";
    if (
      (c.column_type !== undefined && c.column_type !== validType) ||
      Object.keys(c).some((key) => !["name", "column_type", "required", "unique"].includes(key)) ||
      (c.required !== undefined && typeof c.required !== "boolean") ||
      (c.unique !== undefined && typeof c.unique !== "boolean")
    ) {
      throw new Error(t("ui.ipc.csvEditor.option_de_colonne_csv_non_re_836f3a"));
    }
    return {
      name,
      column_type: validType,
      required: c.required === true,
      unique: c.unique === true,
    };
  });
  let schemaMaxRows: number | null = null;
  if (rec.max_rows !== undefined && rec.max_rows !== null) {
    if (
      typeof rec.max_rows !== "number" ||
      !Number.isSafeInteger(rec.max_rows) ||
      rec.max_rows < 1 ||
      rec.max_rows > MAX_CSV_EDITOR_ROWS
    ) {
      throw new Error(
        t("ui.ipc.csvEditor.schema_csv_invalide_max_rows_1f4240", {
          p0: String(MAX_CSV_EDITOR_ROWS),
        }),
      );
    }
    schemaMaxRows = rec.max_rows;
  }
  return {
    columns,
    row_id_column:
      typeof rec.row_id_column === "string" ? columnName(rec.row_id_column) || null : null,
    max_rows: schemaMaxRows,
  };
}

function inferColumnTypeFromName(header: string): CsvColumnType {
  const lower = header.trim().toLowerCase();
  if (lower === "qty" || lower === "quantity" || lower === "quantite" || lower === "quantité") {
    return "positive_quantity";
  }
  if (lower === "count" || lower === "stock") {
    return "non_negative_integer";
  }
  if (lower === "amount" || lower === "amount_minor" || lower === "montant") {
    return "integer_minor_units";
  }
  if (lower === "currency" || lower === "devise") {
    return "currency_code";
  }
  if (lower === "id" || lower.endsWith("_id")) {
    return "identifier_string";
  }
  return "text";
}

function validateCellByType(value: string, columnType: CsvColumnType): string | null {
  const trimmed = value.trim();
  switch (columnType) {
    case "positive_quantity":
    case "non_negative_integer":
    case "integer_minor_units": {
      if (!/^[+-]?\d+$/.test(trimmed)) {
        return t("ui.ipc.csvEditor.entier_decimal_attendu");
      }
      const parsed = BigInt(trimmed);
      if (parsed < -9223372036854775808n || parsed > 9223372036854775807n) {
        return t("ui.ipc.csvEditor.entier_hors_plage_64");
      }
      if (columnType === "positive_quantity" && parsed <= 0n) {
        return t("ui.ipc.csvEditor.quantite_strictement_positive");
      }
      if (columnType === "non_negative_integer" && parsed < 0n) {
        return t("ui.ipc.csvEditor.entier_negatif_interdit");
      }
      return null;
    }
    case "currency_code": {
      if (!/^[A-Z]{3}$/.test(value)) {
        return t("ui.ipc.csvEditor.code_devise_iso", { p0: value });
      }
      return null;
    }
    case "identifier_string":
    case "text":
      return null;
  }
}

export function validateCsvTable(
  table: ParsedCsvTable,
  schema: CsvSchemaSpec | null,
  maxRowsOverride?: number | null,
): CsvCellIssue[] {
  const issues: CsvCellIssue[] = [];
  if (schema) {
    for (const rule of schema.columns) {
      if (rule.required && !table.headers.includes(rule.name)) {
        issues.push({
          rowIndex: -1,
          colIndex: -1,
          columnName: rule.name,
          value: "",
          reason: t("ui.ipc.csvEditor.colonne_obligatoire_p0_absen_7dcf46", { p0: rule.name }),
        });
      }
    }
  }
  const effectiveMaxRows =
    maxRowsOverride !== undefined ? maxRowsOverride : (schema?.max_rows ?? null);
  if (effectiveMaxRows !== null) {
    if (
      !Number.isSafeInteger(effectiveMaxRows) ||
      effectiveMaxRows < 1 ||
      effectiveMaxRows > MAX_CSV_EDITOR_ROWS
    ) {
      issues.push({
        rowIndex: -1,
        colIndex: -1,
        columnName: "max_rows",
        value: String(effectiveMaxRows),
        reason: t(
          "ui.components.workflows.AutomationDataTools.max_rows_doit_etre_un_entier_bd8181",
          { p0: String(MAX_CSV_EDITOR_ROWS) },
        ),
      });
    } else if (table.rows.length > effectiveMaxRows) {
      issues.push({
        rowIndex: -1,
        colIndex: -1,
        columnName: "max_rows",
        value: String(table.rows.length),
        reason: t("ui.ipc.csvEditor.nombre_de_lignes_p0_superieu_347b45", {
          p0: String(table.rows.length),
          p1: String(effectiveMaxRows),
        }),
      });
    }
  }
  const rowIdColumn = schema?.row_id_column;
  if (
    rowIdColumn &&
    !table.headers.includes(rowIdColumn) &&
    !schema.columns.some((r) => r.name === rowIdColumn && r.required)
  ) {
    issues.push({
      rowIndex: -1,
      colIndex: -1,
      columnName: rowIdColumn,
      value: "",
      reason: t("ui.ipc.csvEditor.colonne_id_ligne_absente"),
    });
  }
  const checks = table.headers.flatMap((colName, colIndex) => {
    const rules = schema?.columns.filter((r) => r.name === colName) ?? [];
    const checkId = colName === rowIdColumn && !rules.some((r) => r.unique);
    return (rules.length ? rules : [undefined]).map((rule, i) => ({
      colName,
      colIndex,
      rule,
      rowKey: checkId && i === 0,
    }));
  });
  const uniqueTracker = new Map<number, Set<string>>();

  for (let rowIndex = 0; rowIndex < table.rows.length; rowIndex += 1) {
    const row = table.rows[rowIndex] ?? [];
    for (const { colName, colIndex, rule, rowKey } of checks) {
      const cell = row[colIndex] ?? "";
      const colType = rule ? rule.column_type : inferColumnTypeFromName(colName);

      if ((rule?.required || colName === rowIdColumn) && cell.trim().length === 0) {
        issues.push({
          rowIndex,
          colIndex,
          columnName: colName,
          value: cell,
          reason: t("ui.ipc.csvEditor.colonne_p0_obligatoire_cellu_7c08ee", { p0: colName }),
        });
        continue;
      }

      // Une colonne facultative peut manquer. Une cellule présente reste typée.
      if (rule || cell.trim().length > 0) {
        const typeErr = validateCellByType(rule ? cell : cell.trim(), colType);
        if (typeErr) {
          issues.push({
            rowIndex,
            colIndex,
            columnName: colName,
            value: cell,
            reason: typeErr,
          });
        }
      }

      if (rule?.unique || rowKey) {
        let seen = uniqueTracker.get(colIndex);
        if (!seen) {
          seen = new Set<string>();
          uniqueTracker.set(colIndex, seen);
        }
        // La clé de ligne est littérale. Seule une règle unique numérique compare les entiers typés.
        const typedInteger =
          rule?.unique &&
          (colType === "positive_quantity" ||
            colType === "non_negative_integer" ||
            colType === "integer_minor_units");
        const key =
          typedInteger && /^[+-]?\d+$/.test(cell.trim()) ? BigInt(cell.trim()).toString() : cell;
        if (seen.has(key)) {
          issues.push({
            rowIndex,
            colIndex,
            columnName: colName,
            value: cell,
            reason: t("ui.ipc.csvEditor.doublon_detecte_sur_la_colon_8a136e", {
              p0: colName,
              p1: key,
            }),
          });
        } else {
          seen.add(key);
        }
      }
    }
  }
  return issues;
}

export function buildSchemaFromTable(table: ParsedCsvTable): CsvSchemaSpec {
  const hasId = table.headers.some((h) => h.trim().toLowerCase() === "id");
  return {
    columns: table.headers.map((name) => {
      const colType = inferColumnTypeFromName(name);
      return {
        name,
        column_type: colType,
        required: colType === "identifier_string" || colType === "positive_quantity",
        unique: name.trim().toLowerCase() === "id",
      };
    }),
    row_id_column: hasId
      ? (table.headers.find((h) => h.trim().toLowerCase() === "id") ?? null)
      : null,
  };
}
