// SPDX-License-Identifier: Apache-2.0

import { getNumberFormatter } from "../i18n/formatters";

/** Parses a plain USD form value without rounding fractional micros. */
export function usdToMicros(input: string): number | null {
  const match = input.trim().match(/^(\d+)(?:[.,](\d{1,6}))?$/u);
  if (!match) {
    return null;
  }
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(6, "0"));
  const value = whole * 1_000_000 + fraction;
  return Number.isSafeInteger(value) ? value : null;
}

const USD_OPTIONS: Intl.NumberFormatOptions = {
  style: "currency",
  currency: "USD",
};

function usdFormatter(): Intl.NumberFormat {
  return getNumberFormatter("usd-currency", USD_OPTIONS);
}

/** Keep the original integer through the 70 %, 90 % and 100 % preview. */
export function formatUsdMicros(micros: number, tenths: 7 | 9 | 10 = 10): string {
  const usd = usdFormatter();
  if (!Number.isSafeInteger(micros) || micros < 0)
    return usd.format((micros * tenths) / 10_000_000);
  const scaled = BigInt(micros) * BigInt(tenths);
  const fraction = String(scaled % 10_000_000n)
    .padStart(7, "0")
    .replace(/0+$/u, "")
    .padEnd(2, "0");
  return usd
    .formatToParts(scaled / 10_000_000n)
    .map((part) => (part.type === "fraction" ? fraction : part.value))
    .join("");
}
