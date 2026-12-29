// SPDX-License-Identifier: Apache-2.0

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellNavigation } from "../components/ShellNavigation";
import { VersionBadge } from "../components/VersionBadge";
import {
  buildFallbackProductVersion,
  fetchProductVersion,
  formatRevisionDisplay,
  formatVersionClipboardText,
  normalizeGitRevision,
  normalizeReleaseCandidate,
  parseProductVersionResponse,
} from "../ipc/version";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("OVPT-VERSION-1 — résolution & contrat version Unleash", () => {
  it("aligne la version de repli sur CalVer 26.12.29 (jamais 1.0.0 ni 0.1.0)", () => {
    const fallback = buildFallbackProductVersion();
    expect(fallback.product).toBe("unleash");
    expect(fallback.release).toBe("v26.12.29.0");
    expect(fallback.version).toBe("26.12.29.0");
    expect(fallback.version).not.toBe("1.0.0");
    expect(fallback.version).not.toBe("0.1.0");
  });

  it("applique la hiérarchie stricte releaseTag > buildVersion > pkgVersion et normalise CalVer+FIX", () => {
    const p1 = buildFallbackProductVersion({
      releaseTag: "v26.12.29.4",
      buildVersion: "v26.12.29.1",
      pkgVersion: "26.12.29",
      gitSha: "ABCDEF0123456789abcdef",
    });
    expect(p1).toEqual({
      product: "unleash",
      release: "v26.12.29.4",
      version: "26.12.29.4",
      revision: "abcdef012345",
    });

    const p2 = buildFallbackProductVersion({
      releaseTag: "  ",
      buildVersion: "26.12.29+2",
      pkgVersion: "26.12.29",
      gitSha: "sha-0123456789ab",
    });
    expect(p2).toEqual({
      product: "unleash",
      release: "v26.12.29.2",
      version: "26.12.29.2",
      revision: "0123456789ab",
    });

    const p3 = buildFallbackProductVersion({
      releaseTag: "",
      buildVersion: "sha-abcdef123456",
      pkgVersion: "26.12.29",
      gitSha: "not-hex",
    });
    expect(p3).toEqual({
      product: "unleash",
      release: "v26.12.29.0",
      version: "26.12.29.0",
      revision: "unknown",
    });
  });

  it("rejette les valeurs invalides ou sentinelles lors de la normalisation", () => {
    expect(normalizeReleaseCandidate("dev")).toBeNull();
    expect(normalizeReleaseCandidate("unknown")).toBeNull();
    expect(normalizeReleaseCandidate("sha-abcdef123456")).toBeNull();
    expect(normalizeReleaseCandidate("v26.12.29.0\nsecret")).toBeNull();
    expect(normalizeReleaseCandidate("26.12.29")).toEqual({
      release: "v26.12.29.0",
      version: "26.12.29.0",
    });
    expect(normalizeGitRevision("sha-1234567890ABCDEF")).toBe("1234567890ab");
    expect(normalizeGitRevision("short")).toBe("unknown");
    expect(formatRevisionDisplay("unknown")).toBe("Non renseignée");
    expect(formatRevisionDisplay("abcdef012345")).toBe("sha-abcdef012345");
  });

  it("consomme GET /api/version (cache no-store) et retombe sur le fallback en cas d'erreur", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          product: "unleash",
          release: "v26.12.29.7",
          version: "26.12.29.7",
          revision: "fedcba987654",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const live = await fetchProductVersion({
      baseUrl: "/w/ws-1/",
      fetchImpl: fetchMock,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/w/ws-1/api/v1/version",
      expect.objectContaining({ method: "GET", cache: "no-store", credentials: "same-origin" }),
    );
    expect(live).toEqual({
      product: "unleash",
      release: "v26.12.29.7",
      version: "26.12.29.7",
      revision: "fedcba987654",
    });

    const failingFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("boom", { status: 503 }));
    const fallback = buildFallbackProductVersion({ gitSha: "aabbccddeeff" });
    const degraded = await fetchProductVersion({
      fetchImpl: failingFetch,
      fallback,
    });
    expect(degraded).toEqual(fallback);

    const networkErrFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("offline"));
    expect(await fetchProductVersion({ fetchImpl: networkErrFetch, fallback })).toEqual(fallback);

    expect(parseProductVersionResponse(null, fallback)).toBeNull();
    expect(parseProductVersionResponse({ version: "26.12.29.3" }, fallback)).toEqual({
      product: "unleash",
      release: "v26.12.29.3",
      version: "26.12.29.3",
      revision: "aabbccddeeff",
    });
  });

  it("affiche le badge discret vYY.MM.DD.FIX, ouvre le popover À propos et copie en 1 clic", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const version = {
      product: "unleash",
      release: "v26.12.29.0",
      version: "26.12.29.0",
      revision: "0123456789ab",
    };

    render(<VersionBadge version={version} />);
    const badge = screen.getByTestId("ovpt-version-badge");
    expect(badge).toHaveTextContent("v26.12.29.0");
    expect(badge).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("ovpt-version-popover")).toBeNull();

    await user.click(badge);
    expect(badge).toHaveAttribute("aria-expanded", "true");
    const dialog = screen.getByRole("dialog", { name: /À propos · Version/i });
    expect(dialog).toBeVisible();
    expect(screen.getByTestId("ovpt-version-product")).toHaveTextContent("OVPT · Unleash");
    expect(screen.getByTestId("ovpt-version-release")).toHaveTextContent("v26.12.29.0");
    expect(screen.getByTestId("ovpt-version-revision")).toHaveTextContent("sha-0123456789ab");

    await user.click(screen.getByTestId("ovpt-version-copy"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(formatVersionClipboardText(version));
    });
    expect(screen.getByTestId("ovpt-version-copy")).toHaveTextContent("Copié");

    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("ovpt-version-popover")).toBeNull();
    expect(badge).toHaveFocus();
  });

  it("affiche le badge de version dans le pied de ShellNavigation (modes standard et entreprise)", () => {
    const version = {
      product: "unleash",
      release: "v26.12.29.1",
      version: "26.12.29.1",
      revision: "deadbeefcafe",
    };
    const { rerender } = render(
      <ShellNavigation
        active="chat"
        narrow={false}
        expanded={true}
        enterpriseMode={false}
        versionInfo={version}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId("ovpt-version-badge")).toHaveTextContent("v26.12.29.1");

    rerender(
      <ShellNavigation
        active="chat"
        narrow={false}
        expanded={true}
        enterpriseMode={true}
        versionInfo={version}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId("ovpt-version-badge")).toHaveTextContent("v26.12.29.1");
  });
});
