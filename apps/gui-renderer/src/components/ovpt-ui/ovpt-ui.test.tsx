// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OVPT_UI_PRIMITIVES_CONTRACT_VERSION,
  OvptDrawer,
  OvptEmptyState,
  OvptFileUpload,
  OvptModal,
  OvptSelect,
  OvptStatusBadge,
  OvptTable,
  OvptToast,
  ovptCx,
} from "./index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeFileList(files: File[]): FileList {
  const rec: Record<number, File> = {};
  files.forEach((f, idx) => {
    rec[idx] = f;
  });
  return {
    ...rec,
    length: files.length,
    item: (idx: number) => files[idx] ?? null,
  } as unknown as FileList;
}

describe("OVPT-UI-PRIMITIVES-v1", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it("exports contract version and class-name helper", () => {
    expect(OVPT_UI_PRIMITIVES_CONTRACT_VERSION).toBe("1.0.0");
    expect(ovptCx("a", false, null, undefined, "", "   ", "  b  ")).toBe("a b");
  });

  it("renders OvptStatusBadge across tones, sizes, and optional dot", () => {
    act(() => {
      root.render(
        <div>
          <OvptStatusBadge
            testId="demo-status-badge"
            label="Nominal"
            tone="success"
            dot
            size="md"
          />
          <OvptStatusBadge testId="demo-status-neutral" label="Idle" title="Idle state" />
        </div>,
      );
    });
    const badge = host.querySelector('[data-testid="demo-status-badge"]');
    expect(badge?.getAttribute("data-tone")).toBe("success");
    expect(badge?.textContent).toBe("Nominal");
    expect(badge?.querySelector('[data-testid="demo-status-badge-dot"]')).not.toBeNull();

    const neutral = host.querySelector('[data-testid="demo-status-neutral"]');
    expect(neutral?.getAttribute("data-tone")).toBe("neutral");
    expect(neutral?.querySelector(".ovpt-ui-badge-dot")).toBeNull();
  });

  it("renders OvptEmptyState with full slots and minimal variant", () => {
    act(() => {
      root.render(
        <div>
          <OvptEmptyState
            testId="demo-empty-state"
            title="No items"
            description="Create an entry to begin."
            icon={<span>*</span>}
            compact
            action={
              <button type="button" data-testid="demo-empty-cta">
                Create
              </button>
            }
          />
          <OvptEmptyState testId="demo-empty-minimal" title="Minimal" />
        </div>,
      );
    });
    expect(host.querySelector('[data-testid="demo-empty-state-title"]')?.textContent).toBe(
      "No items",
    );
    expect(host.querySelector('[data-testid="demo-empty-state-description"]')?.textContent).toBe(
      "Create an entry to begin.",
    );
    expect(host.querySelector('[data-testid="demo-empty-cta"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="demo-empty-minimal-description"]')).toBeNull();
    expect(host.querySelector('[data-testid="demo-empty-minimal-action"]')).toBeNull();
  });

  it("renders OvptToast for urgent, polite, and non-dismissible tones", () => {
    const onDismiss = vi.fn();
    act(() => {
      root.render(
        <div>
          <OvptToast
            testId="demo-toast"
            tone="danger"
            title="Alert"
            description="Failure detected"
            dismissLabel="Dismiss"
            onDismiss={onDismiss}
            action={<span data-testid="demo-toast-extra">Extra</span>}
          />
          <OvptToast testId="demo-toast-neutral" title="Saved" />
          <OvptToast testId="demo-toast-warn" tone="warning" title="Warn" />
        </div>,
      );
    });
    const toast = host.querySelector('[data-testid="demo-toast"]');
    expect(toast?.getAttribute("role")).toBe("alert");
    expect(toast?.getAttribute("aria-live")).toBe("assertive");
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="demo-toast-dismiss"]');
    act(() => {
      btn?.click();
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    const neutral = host.querySelector('[data-testid="demo-toast-neutral"]');
    expect(neutral?.getAttribute("role")).toBe("status");
    expect(neutral?.getAttribute("aria-live")).toBe("polite");
    expect(host.querySelector('[data-testid="demo-toast-neutral-dismiss"]')).toBeNull();
  });

  it("supports full keyboard, search, disabled, and outside-click behavior in OvptSelect", () => {
    const onChange = vi.fn();
    const opts = [
      { value: "dev", label: "DEV" },
      { value: "qa", label: "QA", description: "Staging lane" },
      { value: "prod", label: "PROD", disabled: true },
    ] as const;

    act(() => {
      root.render(
        <div>
          <OvptSelect
            testId="demo-select"
            label="Environment"
            placeholder="Pick one"
            size="sm"
            value=""
            searchable
            searchPlaceholder="Filter"
            noResultsLabel="Empty"
            onChange={onChange}
            options={opts}
          />
          <OvptSelect
            testId="demo-select-disabled"
            label="Locked"
            disabled
            value="dev"
            onChange={onChange}
            options={opts}
          />
          <button type="button" data-testid="demo-select-outside">
            Outside
          </button>
        </div>,
      );
    });
    expect(host.querySelector("select")).toBeNull();
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="demo-select"]');
    expect(trigger?.textContent).toContain("Pick one");

    // Disabled select ignores clicks and keys
    const disabledTrigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="demo-select-disabled"]',
    );
    act(() => {
      disabledTrigger?.click();
      disabledTrigger?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    expect(disabledTrigger?.getAttribute("aria-expanded")).toBe("false");

    // ArrowUp opens closed select
    act(() => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");

    // Escape closes open select
    act(() => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");

    // Escape when closed is a no-op
    act(() => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // ArrowDown opens, navigates, Home/End, Enter selects
    act(() => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    act(() => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });

    // Mouse enter on enabled & disabled options
    const qaOpt = host.querySelector<HTMLButtonElement>('[data-testid="demo-select-option-qa"]');
    const prodOpt = host.querySelector<HTMLButtonElement>(
      '[data-testid="demo-select-option-prod"]',
    );
    act(() => {
      qaOpt?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      prodOpt?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      prodOpt?.click();
    });
    expect(onChange).not.toHaveBeenCalled();

    // Enter selects active option (qa)
    act(() => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith("qa");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");

    // Reopen via click, test search filter (description match + empty match) + outside mousedown
    act(() => {
      trigger?.click();
    });
    const searchInput = host.querySelector<HTMLInputElement>('[data-testid="demo-select-search"]');
    const valueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    act(() => {
      valueDesc?.set?.call(searchInput, "staging");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="demo-select-option-qa"]')).not.toBeNull();

    act(() => {
      valueDesc?.set?.call(searchInput, "zzz-no-match");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="demo-select-empty"]')?.textContent).toBe("Empty");
    act(() => {
      searchInput?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });

    const outside = host.querySelector<HTMLButtonElement>('[data-testid="demo-select-outside"]');
    act(() => {
      outside?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
  });

  it("renders OvptModal open, closed, and non-dismissible backdrop/escape variants", () => {
    const onClose = vi.fn();
    act(() => {
      root.render(
        <OvptModal
          testId="demo-modal-closed"
          open={false}
          onClose={onClose}
          title="Hidden"
          closeLabel="Close"
        >
          <p>Hidden</p>
        </OvptModal>,
      );
    });
    expect(host.querySelector('[data-testid="demo-modal-closed"]')).toBeNull();

    act(() => {
      root.render(
        <OvptModal
          testId="demo-modal"
          open
          onClose={onClose}
          title="Confirm action"
          description="Detailed copy"
          closeLabel="Close dialog"
          footer={<span data-testid="demo-modal-footer-slot">Footer</span>}
        >
          <p>Modal content</p>
        </OvptModal>,
      );
    });
    expect(host.querySelector("dialog")).toBeNull();
    expect(host.querySelector('[data-testid="demo-modal"]')?.getAttribute("role")).toBe("dialog");

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="demo-modal-backdrop"]')?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    // closeOnBackdrop=false & closeOnEscape=false & no description/footer
    const onLockedClose = vi.fn();
    act(() => {
      root.render(
        <OvptModal
          testId="demo-modal-locked"
          open
          onClose={onLockedClose}
          title="Locked"
          closeLabel="Close"
          closeOnBackdrop={false}
          closeOnEscape={false}
        >
          <p>Locked body</p>
        </OvptModal>,
      );
    });
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      host.querySelector<HTMLButtonElement>('[data-testid="demo-modal-locked-backdrop"]')?.click();
    });
    expect(onLockedClose).not.toHaveBeenCalled();
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="demo-modal-locked-close"]')?.click();
    });
    expect(onLockedClose).toHaveBeenCalledTimes(1);
  });

  it("renders OvptDrawer open, closed, left/right, backdrop, Escape, and locked variants", () => {
    const onClose = vi.fn();
    act(() => {
      root.render(
        <OvptDrawer
          testId="demo-drawer-closed"
          open={false}
          onClose={onClose}
          title="Hidden"
          closeLabel="Close"
        >
          <p>Hidden</p>
        </OvptDrawer>,
      );
    });
    expect(host.querySelector('[data-testid="demo-drawer-closed"]')).toBeNull();

    act(() => {
      root.render(
        <OvptDrawer
          testId="demo-drawer"
          open
          side="left"
          size="lg"
          onClose={onClose}
          title="Inspector"
          subtitle="Live metadata"
          closeLabel="Close drawer"
          headerActions={<span data-testid="demo-drawer-hdr-act">Act</span>}
          footer={<span data-testid="demo-drawer-foot">Foot</span>}
        >
          <p>Drawer body</p>
        </OvptDrawer>,
      );
    });
    expect(host.querySelector('[data-testid="demo-drawer"]')?.getAttribute("role")).toBe("dialog");
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      host.querySelector<HTMLButtonElement>('[data-testid="demo-drawer-backdrop"]')?.click();
      host.querySelector<HTMLButtonElement>('[data-testid="demo-drawer-close"]')?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(3);

    const onLocked = vi.fn();
    act(() => {
      root.render(
        <OvptDrawer
          testId="demo-drawer-locked"
          open
          onClose={onLocked}
          title="Locked"
          closeLabel="Close"
          closeOnBackdrop={false}
          closeOnEscape={false}
        >
          <p>Body</p>
        </OvptDrawer>,
      );
    });
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      host.querySelector<HTMLButtonElement>('[data-testid="demo-drawer-locked-backdrop"]')?.click();
    });
    expect(onLocked).not.toHaveBeenCalled();
  });

  it("renders OvptTable with rowHeader, alignment, caption, rowAction, prefix, and emptyState", () => {
    const onRowAction = vi.fn();
    const rows = [
      { id: "r1", name: "Alpha", count: 4, state: "ok" },
      { id: "r2", name: "Beta", count: 9, state: "warn" },
    ];
    act(() => {
      root.render(
        <OvptTable
          testId="demo-table"
          ariaLabel="Resources"
          caption="Resource summary"
          dense
          stickyHeader
          rowTestIdPrefix="custom-row"
          rows={rows}
          getRowKey={(r) => r.id}
          rowAction={{
            label: (r) => r.name,
            onClick: onRowAction,
          }}
          columns={[
            { key: "name", header: "Name", rowHeader: true, render: (r) => r.name },
            {
              key: "state",
              header: "State",
              align: "center",
              dataLabel: "State",
              render: (r) => r.state,
            },
            {
              key: "count",
              header: "Count",
              align: "right",
              dataLabel: "Count",
              render: (r) => r.count,
            },
          ]}
        />,
      );
    });
    expect(host.querySelector('[data-testid="demo-table-table"]')?.className).toContain(
      "ovpt-ui-table",
    );
    expect(host.querySelector('th[scope="row"]')?.textContent).toBe("Alpha");
    const actionBtn = host.querySelector<HTMLButtonElement>('[data-testid="custom-row-r1-action"]');
    act(() => {
      actionBtn?.click();
    });
    expect(onRowAction).toHaveBeenCalledWith(rows[0]);

    act(() => {
      root.render(
        <OvptTable
          testId="demo-table-empty-wrap"
          ariaLabel="Resources"
          rows={[]}
          getRowKey={(r: { id: string }) => r.id}
          columns={[{ key: "name", header: "Name", render: () => null }]}
          emptyState={<OvptEmptyState testId="demo-table-empty" title="Nothing here" />}
        />,
      );
    });
    expect(host.querySelector('[data-testid="demo-table-empty"]')).not.toBeNull();
  });

  it("renders OvptFileUpload with input, trigger, drag/drop, disabled, and maxSizeBytes validation", () => {
    const onFilesSelected = vi.fn();
    const onValidationError = vi.fn();
    act(() => {
      root.render(
        <OvptFileUpload
          testId="demo-upload"
          label="Import bundle"
          hint="JSON only"
          buttonLabel="Choose file"
          accept=".json"
          maxSizeBytes={10}
          selectedFiles={["config.json"]}
          onFilesSelected={onFilesSelected}
          onValidationError={onValidationError}
        />,
      );
    });
    const zone = host.querySelector<HTMLElement>('[data-testid="demo-upload"]');
    const input = host.querySelector<HTMLInputElement>('[data-testid="demo-upload-input"]');
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="demo-upload-trigger"]');
    expect(input?.className).toContain("ovpt-sr-only");
    expect(input?.tabIndex).toBe(-1);

    const clickSpy = vi
      .spyOn(input as HTMLInputElement, "click")
      .mockImplementation(() => undefined);
    act(() => {
      trigger?.click();
    });
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // Drag over / leave / drop with valid & oversized files
    const small = new File(["ok"], "ok.json", { type: "application/json" });
    const big = new File(["0123456789012345"], "big.json", { type: "application/json" });

    act(() => {
      zone?.dispatchEvent(new Event("dragover", { bubbles: true, cancelable: true }));
    });
    expect(zone?.getAttribute("data-dragging")).toBe("true");
    act(() => {
      zone?.dispatchEvent(new Event("dragleave", { bubbles: true }));
    });
    expect(zone?.getAttribute("data-dragging")).toBe("false");

    const dropEv = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEv, "dataTransfer", {
      value: { files: makeFileList([small, big]) },
    });
    act(() => {
      zone?.dispatchEvent(dropEv);
    });
    expect(onFilesSelected).toHaveBeenCalledWith([small]);
    expect(onValidationError).toHaveBeenCalledWith("file-too-large", big);

    // Input change with empty file list is a no-op
    Object.defineProperty(input, "files", { value: makeFileList([]), configurable: true });
    act(() => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onFilesSelected).toHaveBeenCalledTimes(1);

    // Disabled upload ignores dragover & drop
    const onDisabledFiles = vi.fn();
    act(() => {
      root.render(
        <OvptFileUpload
          testId="demo-upload-disabled"
          label="Locked"
          buttonLabel="Locked"
          disabled
          onFilesSelected={onDisabledFiles}
        />,
      );
    });
    const dZone = host.querySelector<HTMLElement>('[data-testid="demo-upload-disabled"]');
    const dDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dDrop, "dataTransfer", {
      value: { files: makeFileList([small]) },
    });
    act(() => {
      dZone?.dispatchEvent(new Event("dragover", { bubbles: true, cancelable: true }));
      dZone?.dispatchEvent(dDrop);
    });
    expect(dZone?.getAttribute("data-dragging")).toBe("false");
    expect(onDisabledFiles).not.toHaveBeenCalled();
  });
});
