// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OvptGuidedTour } from "../components/tour/OvptGuidedTour";
import { setTourCompleted, type OvptTourStep } from "../components/tour/tour-types";

const PRODUCT = "unleash-m323-focus";

const STEPS: readonly OvptTourStep[] = [
  { id: "step-1", titleKey: "tour.step1.title", bodyKey: "tour.step1.body" },
  { id: "step-2", titleKey: "tour.step2.title", bodyKey: "tour.step2.body" },
];

function TourHarness({
  initialOpen = false,
  removeTriggerOnClose = false,
  onComplete,
}: {
  readonly initialOpen?: boolean;
  readonly removeTriggerOnClose?: boolean;
  readonly onComplete?: () => void;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [showTrigger, setShowTrigger] = useState(true);

  return (
    <div>
      {showTrigger ? (
        <button
          type="button"
          data-testid="tour-launch-trigger"
          onClick={() => {
            setOpen(true);
          }}
        >
          Launch tour
        </button>
      ) : null}
      <button
        type="button"
        data-testid="tour-hide-trigger"
        onClick={() => {
          setShowTrigger(false);
        }}
      >
        Hide trigger
      </button>
      <OvptGuidedTour
        productKey={PRODUCT}
        steps={STEPS}
        isOpen={open}
        onClose={() => {
          if (removeTriggerOnClose) {
            setShowTrigger(false);
          }
          setOpen(false);
        }}
        {...(onComplete ? { onComplete } : {})}
        t={(key) => key}
      />
    </div>
  );
}

beforeEach(() => {
  setTourCompleted(PRODUCT, false);
});

afterEach(() => {
  setTourCompleted(PRODUCT, false);
  vi.restoreAllMocks();
});

describe("M323-EFG-B01-UNL · OvptGuidedTour focus restoration", () => {
  it("restores focus with preventScroll on Close button click", () => {
    render(<TourHarness />);
    const trigger = screen.getByTestId("tour-launch-trigger");
    trigger.focus();
    const focusSpy = vi.spyOn(trigger, "focus");
    fireEvent.click(trigger);

    const closeBtn = screen.getByTestId("ovpt-tour-close");
    closeBtn.focus();
    expect(closeBtn).toHaveFocus();

    fireEvent.click(closeBtn);

    expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
    expect(trigger).toHaveFocus();
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("restores focus with preventScroll on Skip button click", () => {
    render(<TourHarness />);
    const trigger = screen.getByTestId("tour-launch-trigger");
    trigger.focus();
    const focusSpy = vi.spyOn(trigger, "focus");
    fireEvent.click(trigger);

    const skipBtn = screen.getByTestId("ovpt-tour-skip");
    skipBtn.focus();
    expect(skipBtn).toHaveFocus();

    fireEvent.click(skipBtn);

    expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
    expect(trigger).toHaveFocus();
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("restores focus with preventScroll on Finish at last step", () => {
    const onComplete = vi.fn();
    render(<TourHarness onComplete={onComplete} />);
    const trigger = screen.getByTestId("tour-launch-trigger");
    trigger.focus();
    const focusSpy = vi.spyOn(trigger, "focus");
    fireEvent.click(trigger);

    const nextBtn = screen.getByTestId("ovpt-tour-next");
    nextBtn.focus();
    fireEvent.click(nextBtn);
    const finishBtn = screen.getByTestId("ovpt-tour-next");
    finishBtn.focus();
    expect(finishBtn).toHaveFocus();

    fireEvent.click(finishBtn);

    expect(onComplete).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
    expect(trigger).toHaveFocus();
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("restores focus with preventScroll on Escape key", () => {
    render(<TourHarness />);
    const trigger = screen.getByTestId("tour-launch-trigger");
    trigger.focus();
    const focusSpy = vi.spyOn(trigger, "focus");
    fireEvent.click(trigger);

    const nextBtn = screen.getByTestId("ovpt-tour-next");
    nextBtn.focus();
    expect(nextBtn).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
    expect(trigger).toHaveFocus();
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("restores focus with preventScroll when tour unmounts while open", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "External trigger";
    document.body.appendChild(trigger);
    try {
      trigger.focus();
      const focusSpy = vi.spyOn(trigger, "focus");
      const view = render(
        <OvptGuidedTour
          productKey={PRODUCT}
          steps={STEPS}
          isOpen
          onClose={vi.fn()}
          t={(key) => key}
        />,
      );

      const closeBtn = screen.getByTestId("ovpt-tour-close");
      closeBtn.focus();
      expect(closeBtn).toHaveFocus();

      view.unmount();

      expect(trigger).toHaveFocus();
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      trigger.remove();
    }
  });

  it("does not throw if trigger was disconnected before close", () => {
    render(<TourHarness />);
    const trigger = screen.getByTestId("tour-launch-trigger");
    trigger.focus();
    fireEvent.click(trigger);

    fireEvent.click(screen.getByTestId("tour-hide-trigger"));
    expect(screen.queryByTestId("tour-launch-trigger")).toBeNull();

    expect(() => {
      fireEvent.click(screen.getByTestId("ovpt-tour-close"));
    }).not.toThrow();
    expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
  });
});
