import type { ReactNode } from "react";
import { ovptCx, type OvptRequiredTestIdProps } from "./types";

export interface OvptTableColumn<TRow> {
  readonly key: string;
  readonly header: ReactNode;
  readonly align?: "left" | "center" | "right";
  readonly rowHeader?: boolean;
  readonly dataLabel?: string;
  readonly render: (row: TRow, index: number) => ReactNode;
}

export interface OvptTableRowAction<TRow> {
  readonly header?: ReactNode;
  readonly label: (row: TRow) => string;
  readonly onClick: (row: TRow) => void;
}

export interface OvptTableProps<TRow> extends OvptRequiredTestIdProps {
  readonly columns: ReadonlyArray<OvptTableColumn<TRow>>;
  readonly rows: ReadonlyArray<TRow>;
  readonly getRowKey: (row: TRow, index: number) => string;
  readonly ariaLabel: string;
  readonly caption?: string;
  readonly emptyState?: ReactNode;
  readonly dense?: boolean;
  readonly stickyHeader?: boolean;
  readonly rowAction?: OvptTableRowAction<TRow>;
  readonly rowTestIdPrefix?: string;
  readonly className?: string;
}

export function OvptTable<TRow>({
  testId,
  columns,
  rows,
  getRowKey,
  ariaLabel,
  caption,
  emptyState,
  dense = false,
  stickyHeader = false,
  rowAction,
  rowTestIdPrefix,
  className,
}: OvptTableProps<TRow>) {
  if (rows.length === 0 && emptyState) {
    return (
      <div data-testid={testId} className={ovptCx("ovpt-ui-table-wrap", className)}>
        {emptyState}
      </div>
    );
  }

  return (
    <div data-testid={testId} className={ovptCx("ovpt-ui-table-wrap", className)}>
      <table
        aria-label={ariaLabel}
        data-testid={`${testId}-table`}
        className={ovptCx(
          "ovpt-ui-table",
          dense && "ovpt-ui-table--dense",
          stickyHeader && "ovpt-ui-table--sticky",
        )}
      >
        {caption ? <caption>{caption}</caption> : null}
        <thead>
          <tr>
            {columns.map((col) => (
              <th
                key={col.key}
                scope="col"
                className={ovptCx(
                  col.align === "right" && "ovpt-ui-table-cell--right",
                  col.align === "center" && "ovpt-ui-table-cell--center",
                )}
              >
                {col.header}
              </th>
            ))}
            {rowAction ? (
              <th scope="col" className="ovpt-ui-table-cell--right">
                {rowAction.header ?? ""}
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => {
            const rowKey = getRowKey(row, rowIndex);
            const rowTestId = rowTestIdPrefix
              ? `${rowTestIdPrefix}-${rowKey}`
              : `${testId}-row-${rowKey}`;
            return (
              <tr key={rowKey} data-testid={rowTestId}>
                {columns.map((col) => {
                  const cellClass = ovptCx(
                    col.align === "right" && "ovpt-ui-table-cell--right",
                    col.align === "center" && "ovpt-ui-table-cell--center",
                  );
                  if (col.rowHeader) {
                    return (
                      <th key={col.key} scope="row" className={cellClass || undefined}>
                        {col.render(row, rowIndex)}
                      </th>
                    );
                  }
                  return (
                    <td key={col.key} data-label={col.dataLabel} className={cellClass || undefined}>
                      {col.render(row, rowIndex)}
                    </td>
                  );
                })}
                {rowAction ? (
                  <td className="ovpt-ui-table-cell--right">
                    <button
                      type="button"
                      data-testid={`${rowTestId}-action`}
                      className="ovpt-ui-table-action-btn"
                      onClick={() => {
                        rowAction.onClick(row);
                      }}
                    >
                      {rowAction.label(row)}
                    </button>
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
