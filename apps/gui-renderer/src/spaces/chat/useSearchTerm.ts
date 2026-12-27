// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";

export function useSearchTerm(input: string) {
  const [term, setTerm] = useState(() => input.trim());
  useEffect(() => {
    const trimmed = input.trim();
    if (trimmed === term) return;
    const timeout = window.setTimeout(() => {
      setTerm(trimmed);
    }, 180);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [input, term]);
  return term;
}
