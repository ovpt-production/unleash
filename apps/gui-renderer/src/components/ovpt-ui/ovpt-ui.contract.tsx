/* v8 ignore start */
/**
 * Permanent TypeScript compile-time contract for `OVPT-UI-PRIMITIVES-v1`.
 *
 * Verified on every `tsc --noEmit` run across all 7 OVPT frontends:
 * omitting `testId` on ANY of the 8 unified primitives MUST trigger a compile error.
 * If any primitive ever weakens `testId: string` to optional, TypeScript fails with
 * TS2578 ("Unused '@ts-expect-error' directive").
 */
import {
  OvptDrawer,
  OvptEmptyState,
  OvptFileUpload,
  OvptModal,
  OvptSelect,
  OvptStatusBadge,
  OvptTable,
  OvptToast,
} from "./index";

interface SampleRow {
  readonly id: string;
  readonly name: string;
}

const sampleOptions = [{ value: "alpha", label: "Alpha" }] as const;
const sampleColumns = [
  {
    key: "name",
    header: "Name",
    render: (row: SampleRow) => row.name,
  },
] as const;
const sampleRows: ReadonlyArray<SampleRow> = [{ id: "1", name: "Item" }];
const noop = () => undefined;

export function assertOvptUiRequiredTestIdContract() {
  const valid = [
    <OvptSelect
      key="select"
      testId="contract-select-demo"
      label="Selector"
      options={sampleOptions}
      value="alpha"
      onChange={noop}
    />,
    <OvptModal
      key="modal"
      testId="contract-modal-demo"
      open={false}
      onClose={noop}
      title="Title"
      closeLabel="Close"
    >
      <span />
    </OvptModal>,
    <OvptDrawer
      key="drawer"
      testId="contract-drawer-demo"
      open={false}
      onClose={noop}
      title="Title"
      closeLabel="Close"
    >
      <span />
    </OvptDrawer>,
    <OvptTable
      key="table"
      testId="contract-table-demo"
      ariaLabel="Table"
      columns={sampleColumns}
      rows={sampleRows}
      getRowKey={(row) => row.id}
    />,
    <OvptFileUpload
      key="upload"
      testId="contract-upload-demo"
      label="Upload"
      buttonLabel="Browse"
      onFilesSelected={noop}
    />,
    <OvptEmptyState key="empty" testId="contract-empty-demo" title="Empty" />,
    <OvptToast key="toast" testId="contract-toast-demo" title="Saved" tone="success" />,
    <OvptStatusBadge key="badge" testId="contract-badge-demo" label="Ready" tone="success" />,
  ];

  const missingTestIdMustFailCompile = [
    // @ts-expect-error OVPT-UI-PRIMITIVES-v1: testId is required on OvptSelect
    <OvptSelect
      key="select-err"
      label="Selector"
      options={sampleOptions}
      value="alpha"
      onChange={noop}
    />,
    // @ts-expect-error OVPT-UI-PRIMITIVES-v1: testId is required on OvptModal
    <OvptModal key="modal-err" open={false} onClose={noop} title="Title" closeLabel="Close">
      <span />
    </OvptModal>,
    // @ts-expect-error OVPT-UI-PRIMITIVES-v1: testId is required on OvptDrawer
    <OvptDrawer key="drawer-err" open={false} onClose={noop} title="Title" closeLabel="Close">
      <span />
    </OvptDrawer>,
    // @ts-expect-error OVPT-UI-PRIMITIVES-v1: testId is required on OvptTable
    <OvptTable<SampleRow>
      key="table-err"
      ariaLabel="Table"
      columns={sampleColumns}
      rows={sampleRows}
      getRowKey={(row) => row.id}
    />,
    // @ts-expect-error OVPT-UI-PRIMITIVES-v1: testId is required on OvptFileUpload
    <OvptFileUpload key="upload-err" label="Upload" buttonLabel="Browse" onFilesSelected={noop} />,
    // @ts-expect-error OVPT-UI-PRIMITIVES-v1: testId is required on OvptEmptyState
    <OvptEmptyState key="empty-err" title="Empty" />,
    // @ts-expect-error OVPT-UI-PRIMITIVES-v1: testId is required on OvptToast
    <OvptToast key="toast-err" title="Saved" tone="success" />,
    // @ts-expect-error OVPT-UI-PRIMITIVES-v1: testId is required on OvptStatusBadge
    <OvptStatusBadge key="badge-err" label="Ready" tone="success" />,
  ];

  return { valid, missingTestIdMustFailCompile };
}

export type OvptUiContractWitness = ReturnType<typeof assertOvptUiRequiredTestIdContract>;
/* v8 ignore stop */
