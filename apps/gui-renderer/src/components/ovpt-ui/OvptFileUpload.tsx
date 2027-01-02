import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { ovptCx, type OvptRequiredTestIdProps } from "./types";

export interface OvptFileUploadProps extends OvptRequiredTestIdProps {
  readonly label: string;
  readonly buttonLabel: string;
  readonly hint?: string;
  readonly accept?: string;
  readonly multiple?: boolean;
  readonly disabled?: boolean;
  readonly maxSizeBytes?: number;
  readonly selectedFiles?: ReadonlyArray<string>;
  readonly onFilesSelected: (files: File[]) => void;
  readonly onValidationError?: (code: "file-too-large", file: File) => void;
  readonly className?: string;
}

export function OvptFileUpload({
  testId,
  label,
  buttonLabel,
  hint,
  accept,
  multiple = false,
  disabled = false,
  maxSizeBytes,
  selectedFiles,
  onFilesSelected,
  onValidationError,
  className,
}: OvptFileUploadProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  function dispatchFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) {
      return;
    }
    const accepted: File[] = [];
    for (let i = 0; i < fileList.length; i += 1) {
      const file = fileList.item(i);
      if (!file) {
        continue;
      }
      if (maxSizeBytes !== undefined && file.size > maxSizeBytes) {
        onValidationError?.("file-too-large", file);
        continue;
      }
      if (!multiple && accepted.length >= 1) {
        continue;
      }
      accepted.push(file);
    }
    if (accepted.length > 0) {
      onFilesSelected(accepted);
    }
  }

  function handleInputChange(event: ChangeEvent<HTMLInputElement>) {
    dispatchFiles(event.target.files);
    event.target.value = "";
  }

  function handleDragOver(event: DragEvent<HTMLElement>) {
    if (disabled) {
      return;
    }
    event.preventDefault();
    setDragging(true);
  }

  function handleDragLeave() {
    setDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragging(false);
    if (disabled) {
      return;
    }
    dispatchFiles(event.dataTransfer.files);
  }

  return (
    <section
      aria-label={label}
      data-testid={testId}
      data-dragging={dragging ? "true" : "false"}
      className={ovptCx("ovpt-ui-upload", disabled && "ovpt-ui-upload--disabled", className)}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={inputRef}
        type="file"
        className="ovpt-sr-only"
        tabIndex={-1}
        aria-label={label}
        data-testid={`${testId}-input`}
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        onChange={handleInputChange}
      />
      <p className="ovpt-ui-upload-label" data-testid={`${testId}-label`}>
        {label}
      </p>
      {hint ? (
        <p className="ovpt-ui-upload-hint" data-testid={`${testId}-hint`}>
          {hint}
        </p>
      ) : null}
      <button
        type="button"
        data-testid={`${testId}-trigger`}
        className="ovpt-ui-upload-btn"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        {buttonLabel}
      </button>
      {selectedFiles && selectedFiles.length > 0 ? (
        <ul className="ovpt-ui-upload-files" data-testid={`${testId}-files`}>
          {selectedFiles.map((fileName) => (
            <li key={fileName} className="ovpt-ui-upload-file-chip">
              {fileName}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
