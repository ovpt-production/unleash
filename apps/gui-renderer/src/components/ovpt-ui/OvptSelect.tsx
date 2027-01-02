import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ovptCx, type OvptRequiredTestIdProps } from "./types";

export interface OvptSelectOption<TValue extends string = string> {
  readonly value: TValue;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
}

export interface OvptSelectProps<TValue extends string = string> extends OvptRequiredTestIdProps {
  readonly options: ReadonlyArray<OvptSelectOption<TValue>>;
  readonly value: TValue | "";
  readonly onChange: (value: TValue) => void;
  readonly label: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly size?: "sm" | "md";
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
  readonly noResultsLabel?: string;
  readonly className?: string;
}

export function OvptSelect<TValue extends string = string>({
  testId,
  options,
  value,
  onChange,
  label,
  placeholder,
  disabled = false,
  size = "md",
  searchable = false,
  searchPlaceholder,
  noResultsLabel,
  className,
}: OvptSelectProps<TValue>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listboxId = useId();

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  );

  const filteredOptions = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!searchable || trimmed.length === 0) {
      return options;
    }
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(trimmed) ||
        (opt.description ? opt.description.toLowerCase().includes(trimmed) : false),
    );
  }, [options, query, searchable]);

  const isOpen = open && !disabled;

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useEffect(() => {
    if (!isOpen) {
      setQuery("");
      setActiveIndex(-1);
      return;
    }
    const currentIdx = filteredOptions.findIndex((opt) => opt.value === value && !opt.disabled);
    const firstEnabled = filteredOptions.findIndex((opt) => !opt.disabled);
    setActiveIndex(currentIdx >= 0 ? currentIdx : firstEnabled);
    if (searchable) {
      queueMicrotask(() => {
        searchRef.current?.focus();
      });
    }
  }, [isOpen, searchable, value, filteredOptions]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    function handleOutsidePointer(event: MouseEvent) {
      const target = event.target;
      if (rootRef.current && target instanceof Node && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    }
    function handleOutsideFocus(event: FocusEvent) {
      const target = event.target;
      if (rootRef.current && target instanceof Node && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutsidePointer);
    document.addEventListener("focusin", handleOutsideFocus);
    return () => {
      document.removeEventListener("mousedown", handleOutsidePointer);
      document.removeEventListener("focusin", handleOutsideFocus);
    };
  }, [isOpen]);

  function selectOption(opt: OvptSelectOption<TValue>) {
    if (disabled || opt.disabled) {
      return;
    }
    onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function moveActive(direction: 1 | -1) {
    if (filteredOptions.length === 0) {
      return;
    }
    let idx = activeIndex;
    for (let step = 0; step < filteredOptions.length; step += 1) {
      idx = (idx + direction + filteredOptions.length) % filteredOptions.length;
      const candidate = filteredOptions.at(idx);
      if (candidate && !candidate.disabled) {
        setActiveIndex(idx);
        return;
      }
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (disabled) {
      return;
    }
    if (event.key === "Escape") {
      if (isOpen) {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!isOpen) {
        setOpen(true);
      } else {
        moveActive(1);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!isOpen) {
        setOpen(true);
      } else {
        moveActive(-1);
      }
      return;
    }
    if (event.key === "Home" && isOpen) {
      event.preventDefault();
      const firstIdx = filteredOptions.findIndex((opt) => !opt.disabled);
      if (firstIdx >= 0) {
        setActiveIndex(firstIdx);
      }
      return;
    }
    if (event.key === "End" && isOpen) {
      event.preventDefault();
      for (let i = filteredOptions.length - 1; i >= 0; i -= 1) {
        const candidate = filteredOptions.at(i);
        if (candidate && !candidate.disabled) {
          setActiveIndex(i);
          break;
        }
      }
      return;
    }
    if (event.key === "Enter" && isOpen && activeIndex >= 0) {
      const current = filteredOptions.at(activeIndex);
      if (current && !current.disabled) {
        event.preventDefault();
        selectOption(current);
      }
    }
  }

  const activeOption = activeIndex >= 0 ? filteredOptions.at(activeIndex) : undefined;
  const activeDescendantId =
    isOpen && activeOption ? `${listboxId}-opt-${activeOption.value}` : undefined;

  return (
    <div
      ref={rootRef}
      className={ovptCx("ovpt-ui-select", className)}
      data-testid={`${testId}-root`}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (isOpen && next instanceof Node && rootRef.current && !rootRef.current.contains(next)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={label}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        aria-activedescendant={activeDescendantId}
        disabled={disabled}
        data-testid={testId}
        className={ovptCx("ovpt-ui-select-trigger", size === "sm" && "ovpt-ui-select-trigger--sm")}
        onClick={() => {
          if (!disabled) {
            setOpen((prev) => !prev);
          }
        }}
        onKeyDown={handleKeyDown}
      >
        <span
          className={ovptCx(
            "ovpt-ui-select-value",
            !selectedOption && "ovpt-ui-select-placeholder",
          )}
        >
          {selectedOption ? selectedOption.label : (placeholder ?? "")}
        </span>
        <svg
          className="ovpt-ui-select-chevron"
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4 6L8 10L12 6"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {isOpen ? (
        <div className="ovpt-ui-select-popover" data-testid={`${testId}-popover`}>
          {searchable ? (
            <div className="ovpt-ui-select-search-wrap">
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={handleKeyDown}
                aria-label={searchPlaceholder ?? label}
                placeholder={searchPlaceholder}
                data-testid={`${testId}-search`}
                className="ovpt-ui-select-search"
              />
            </div>
          ) : null}

          <div
            id={listboxId}
            role="listbox"
            aria-label={label}
            data-testid={`${testId}-listbox`}
            className="ovpt-ui-select-list"
          >
            {filteredOptions.length === 0 ? (
              <div className="ovpt-ui-select-empty" data-testid={`${testId}-empty`}>
                {noResultsLabel ?? "—"}
              </div>
            ) : (
              filteredOptions.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={opt.value}
                    id={`${listboxId}-opt-${opt.value}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    data-testid={`${testId}-option-${opt.value}`}
                    className={ovptCx(
                      "ovpt-ui-select-option",
                      isActive && "ovpt-ui-select-option--active",
                      isSelected && "ovpt-ui-select-option--selected",
                    )}
                    onMouseEnter={() => {
                      if (!opt.disabled) {
                        setActiveIndex(idx);
                      }
                    }}
                    onClick={() => {
                      selectOption(opt);
                    }}
                  >
                    <span>
                      <span>{opt.label}</span>
                      {opt.description ? (
                        <span className="ovpt-ui-select-option-desc">{opt.description}</span>
                      ) : null}
                    </span>
                    {isSelected ? (
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 16 16"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M3.5 8.5L6.5 11.5L12.5 5"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
