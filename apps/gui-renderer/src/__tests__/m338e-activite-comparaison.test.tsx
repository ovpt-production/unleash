// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const has = (s: string) => screen.queryByTestId(s);
const key = async (s: string) => screen.findByTestId(s);
const click = async (s: string) => {
  const a = await key(s);
  expect(a).not.toBeDisabled();
  await act(async () => {
    fireEvent.click(a);
    await Promise.resolve();
  });
};
const pick = async (s: string, re: RegExp) => {
  const user = userEvent.setup();
  await user.click(await key(s + "-toggle"));
  await user.click(await screen.findByRole("option", { name: re }));
};
const settle = async () =>
  act(async () => {
    await Promise.resolve();
  });
function fail(): never {
  throw Object.assign(new Error("Service indisponible"), { code: "Busy" });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

import { ReportComparison } from "../spaces/ReportComparison";
import { decodeReportChoices, decodeReportSnapshot } from "../spaces/reportPresentation";
const data = (n: number, time: number) => ({
  report_id: id(n),
  scope: "project",
  title: "Relevé " + String(n),
  status: "complete",
  created_at_ms: time,
  sections: { outcome: { runs: { succeeded: n, failed: 1, total: n + 1 } } },
});
const reports = [data(11, 3000), data(12, 2000), data(13, 1000)];
const query = () => new URL(location.href).searchParams;
const button = (suffix: string) => click("report-comparison-btn-" + suffix);
function panel(selected = 0, mode = "ok") {
  let attempts = 0,
    comparisons = 0;
  const bus = new FixtureTransport({
    queries: {
      GetReportSnapshot: ({ payload }) =>
        mode === "snapshot" && !attempts++
          ? fail()
          : q(reports.find((r) => r.report_id === payload.report_id)),
      CompareReports: ({ payload }) => {
        const page = payload.opaque_cursor;
        if (mode === "error" && page) return fail();
        if (mode === "retry" && !comparisons++) return fail();
        return q({
          entries: [
            {
              key: "outcome",
              summary: "outcome (modified)",
              left_verdict: "A",
              right_verdict: "B",
            },
          ],
          next_cursor: page ? "end" : "next",
        });
      },
    },
  });
  function view(n: number) {
    return (
      <ReportComparison
        key={id(11 + n)}
        reports={decodeReportChoices({ items: reports })}
        reportId={id(11 + n)}
        projectName="Presse"
        leftSnapshot={decodeReportSnapshot(reports[n])}
        attempt={0}
        projectId={project}
        transport={bus}
      />
    );
  }
  const ui = render(view(selected));
  return {
    bus,
    change: (n: number) => {
      ui.rerender(view(n));
    },
  };
}
const prev = () => click("report-compare-previous");
it("RC01 [187,192,193,194] N−1 sélectionne le bon rapport puis la pagination revient à l’origine", async () => {
  const { bus } = panel();
  await prev();
  await key("report-comparison-btn-page-suivante");
  expect(bus.queries("CompareReports")[0]?.request.payload).toMatchObject({
    left_report_id: id(11),
    right_report_id: id(12),
  });
  await button("page-suivante");
  await key("report-comparison-btn-page-precedente");
  expect(query().get("compareCursor")).toBe("next");
  await button("page-suivante");
  await waitFor(() => {
    expect(query().get("compareCursor")).toBe("end");
  });
  await button("page-precedente");
  await waitFor(() => {
    expect(query().get("compareCursor")).toBe("next");
  });
  await button("premiere-page");
  await waitFor(() => {
    expect(query().has("compareCursor")).toBe(false);
  });
  expect(bus.queries("CompareReports").at(-1)?.request.payload).toEqual({
    left_report_id: id(11),
    right_report_id: id(12),
  });
});
it("RC02 [188,189] La sélection explicite du troisième rapport met à jour la requête et l’URL", async () => {
  const { bus } = panel();
  await click("report-comparison-disclosure-comparer-avec-un-autre-rappo");
  await pick("report-comparison-field-rapport-de-comparaison", /Relevé 13/);
  await key("report-comparison-btn-page-suivante");
  expect(query().get("compareReport")).toBe(id(13));
  expect(bus.queries("CompareReports").at(-1)?.request.payload.right_report_id).toBe(id(13));
});
it("RC03 [190] Réessayer adresse la même paire et remplace l’erreur", async () => {
  const { bus } = panel(0, "retry");
  await prev();
  await click("report-comparison-query-item-l295-retry");
  await key("report-comparison-btn-page-suivante");
  expect(bus.queries("CompareReports")).toHaveLength(2);
  expect(bus.queries("CompareReports")[0]?.request.payload).toEqual(
    bus.queries("CompareReports")[1]?.request.payload,
  );
  expect(has("report-comparison-query-item-l295-retry")).toBeNull();
});
it("RC04 [191] Relire les mesures après une interruption remet le delta à jour", async () => {
  const { bus } = panel(0, "snapshot");
  await prev();
  await button("reessayer-les-mesures-du-sec");
  expect(await screen.findByLabelText("Évolution de Exécutions réussies")).toHaveTextContent("+1");
  expect(bus.queries("GetReportSnapshot")).toHaveLength(2);
  expect(bus.queries("CompareReports")).toHaveLength(1);
});
it("RC05 [195,196] Les deux retours restent fonctionnels après refus de la page suivante", async () => {
  const { bus } = panel(0, "error");
  await prev();
  for (const target of ["page-precedente-2", "premiere-page-2"]) {
    await button("page-suivante");
    await key("report-comparison-query-item-l295-retry");
    await button(target);
    await key("report-comparison-btn-page-suivante");
    expect(query().has("compareCursor")).toBe(false);
    expect(bus.queries("CompareReports").at(-1)?.request.payload.opaque_cursor).toBeUndefined();
  }
});
it("RC06 [187] N−1 sur la deuxième ligne ne doit pas comparer la version plus récente", async () => {
  const { bus } = panel(1);
  await prev();
  await key("report-comparison-btn-page-suivante");
  expect(bus.queries("CompareReports").at(-1)?.request.payload.right_report_id).toBe(id(13));
});
it("RC07 [] Un changement de référence ne transmet pas un curseur de la paire précédente", async () => {
  const { bus, change } = panel();
  await prev();
  await button("page-suivante");
  await key("report-comparison-btn-page-precedente");
  change(2);
  await settle();
  const current = bus
    .queries("CompareReports")
    .filter((x) => x.request.payload.left_report_id === id(13));
  expect(current.some((x) => x.request.payload.opaque_cursor === "next")).toBe(false);
});

it("RC08 [] Revenir depuis la deuxième page de deux résultats sans variation nettoie le curseur", async () => {
  const bus = new FixtureTransport({
    queries: {
      GetReportSnapshot: q(reports[1]),
      CompareReports: ({ payload }) =>
        q({ entries: [], next_cursor: payload.opaque_cursor ? null : "suite" }),
    },
  });
  render(
    <ReportComparison
      reports={decodeReportChoices({ items: reports })}
      reportId={id(11)}
      projectName="Presse"
      leftSnapshot={decodeReportSnapshot(reports[0])}
      attempt={0}
      projectId={project}
      transport={bus}
    />,
  );
  await prev();
  await button("page-suivante");
  await settle();
  expect(query().get("compareCursor")).toBe("suite");
  expect(screen.getByText(/Aucun écart observé/)).toBeVisible();
  await button("page-precedente");
  await settle();
  expect(query().has("compareCursor")).toBe(false);
  expect(bus.queries("CompareReports").at(-1)?.request.payload.opaque_cursor).toBeUndefined();
});
it("RC09 [] Un lien direct demande la bonne paire et la page correspondante", async () => {
  history.replaceState(null, "", "/?compareReport=" + id(13) + "&compareCursor=suite");
  const { bus } = panel();
  await settle();
  expect(bus.queries("CompareReports")[0]?.request.payload).toMatchObject({
    left_report_id: id(11),
    right_report_id: id(13),
    opaque_cursor: "suite",
  });
  await button("premiere-page");
  expect(query().get("compareCursor")).toBeNull();
});
it("RC10 [] Le changement de comparaison par Retour doit aligner les mesures et la droite affichée", async () => {
  const { bus } = panel();
  await prev();
  await settle();
  expect(bus.queries("CompareReports")[0]?.request.payload.right_report_id).toBe(id(12));
  history.replaceState(null, "", "/?compareReport=" + id(13));
  fireEvent.popState(window);
  await settle();
  expect(bus.queries("CompareReports").at(-1)?.request.payload.right_report_id).toBe(id(13));
  expect(bus.queries("GetReportSnapshot").at(-1)?.request.payload.report_id).toBe(id(13));
});
