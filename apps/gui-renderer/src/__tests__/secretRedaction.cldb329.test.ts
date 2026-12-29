// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWorkflowMarkdown, downloadJsonFile } from "../utils/markdownExport";
import { redactSecretsForAiPrompt } from "../utils/secretRedaction";

describe("CLDB-329 — Masquage des secrets sur clés JSON entre guillemets", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cldb_329_masque_les_cles_json_entre_guillemets_et_garde_un_json_valide", () => {
    const kApi = "demo_cle_" + "opaque_101";
    const kPwd = "demo_mdp_" + "avec espace 202";
    const kClient = "demo_client_" + "secret_303";
    const kAccess = "demo_acces_" + "jeton_404";
    const kRefresh = "demo_refresh_" + "jeton_505";
    const kHeader = "demo_entete_" + "cle_606";

    const payload = JSON.stringify({
      api_key: kApi,
      password: kPwd,
      client_secret: kClient,
      access_token: kAccess,
      refresh_token: kRefresh,
      "x-api-key": kHeader,
      empty_password: "",
      nullable_key: null,
      safe_label: "workflow-audit",
    });

    const result = redactSecretsForAiPrompt(payload);
    for (const leaked of [kApi, kPwd, kClient, kAccess, kRefresh, kHeader]) {
      expect(result.redacted, `secret JSON exposé en clair : ${leaked}`).not.toContain(leaked);
    }
    expect(result.redactionCount).toBeGreaterThanOrEqual(6);
    expect(result.categories).toContain("key_value_secret");

    const parsed = JSON.parse(result.redacted) as Record<string, unknown>;
    expect(parsed.api_key).toBe("[SECRET_MASQUÉ]");
    expect(parsed.password).toBe("[SECRET_MASQUÉ]");
    expect(parsed.client_secret).toBe("[SECRET_MASQUÉ]");
    expect(parsed.access_token).toBe("[SECRET_MASQUÉ]");
    expect(parsed.refresh_token).toBe("[SECRET_MASQUÉ]");
    expect(parsed["x-api-key"]).toBe("[SECRET_MASQUÉ]");
    expect(parsed.nullable_key).toBeNull();
    expect(parsed.safe_label).toBe("workflow-audit");
    expect(redactSecretsForAiPrompt('{"password":""}').redacted).toBe('{"password":""}');
  });

  it("cldb_329_masque_aussi_cles_simples_guillemets_et_formats_non_json", () => {
    const v1 = "demo_sq_" + "val_701";
    const v2 = "demo_raw_" + "val_702";
    const v3 = "demo_unclosed_" + "val_703";
    const sample = [
      `{'api_key': '${v1}', 'password': 'mot de passe'}`,
      ["password", v2].join("="),
      ["client_secret", `"${v3}`].join("="),
    ].join("\n");

    const result = redactSecretsForAiPrompt(sample);
    expect(result.redacted).not.toContain(v1);
    expect(result.redacted).not.toContain("mot de passe");
    expect(result.redacted).not.toContain(v2);
    expect(result.redacted).not.toContain(v3);
    expect(result.redacted).toContain(
      "{'api_key': '[SECRET_MASQUÉ]', 'password': '[SECRET_MASQUÉ]'}",
    );
    expect(result.redacted).toContain("password=[SECRET_MASQUÉ]");
    expect(result.redacted).toContain('client_secret="[SECRET_MASQUÉ]');
  });

  it("cldb_329_bloque_contournements_guillemets_echappes_espaces_et_prefixes_null", () => {
    const nestedApi = "demo_nested_" + "secret_901";
    const nestedPwd = "demo_nested_" + 'avec "guillemets" 902';
    const outerJson = JSON.stringify({
      body: JSON.stringify({
        api_key: nestedApi,
        password: nestedPwd,
        client_secret: "",
        refresh_token: null,
      }),
    });
    const rNested = redactSecretsForAiPrompt(outerJson);
    expect(rNested.redacted, "secret JSON imbriqué échappé exposé en clair").not.toContain(
      nestedApi,
    );
    expect(rNested.redacted, "mot de passe JSON imbriqué avec guillemets exposé").not.toContain(
      "guillemets",
    );
    const outerParsed = JSON.parse(rNested.redacted) as { body: string };
    const innerParsed = JSON.parse(outerParsed.body) as Record<string, unknown>;
    expect(innerParsed.api_key).toBe("[SECRET_MASQUÉ]");
    expect(innerParsed.password).toBe("[SECRET_MASQUÉ]");
    expect(innerParsed.client_secret).toBe("");
    expect(innerParsed.refresh_token).toBeNull();

    const vSpace = "demo_space_" + "colon_903";
    const vQuoted = "val" + '\\"quote\\"' + "end";
    const vTrail = "trail" + "\\\\";
    const spacedAndEscaped = `{${JSON.stringify("api_key")} : ${JSON.stringify(vSpace)}, ${JSON.stringify("password")} : "${vQuoted}", ${JSON.stringify("access_token")}: "${vTrail}"}`;
    const rSpaced = redactSecretsForAiPrompt(spacedAndEscaped);
    expect(rSpaced.redacted).not.toContain(vSpace);
    expect(rSpaced.redacted).not.toContain("quote");
    expect(rSpaced.redacted).not.toContain("trail");
    const parsedSpaced = JSON.parse(rSpaced.redacted) as Record<string, unknown>;
    expect(parsedSpaced.api_key).toBe("[SECRET_MASQUÉ]");
    expect(parsedSpaced.password).toBe("[SECRET_MASQUÉ]");
    expect(parsedSpaced.access_token).toBe("[SECRET_MASQUÉ]");

    const vNull = "null" + "-demo-904";
    const vTrue = "true" + "$demo905";
    const vFalse = "false" + ".demo906";
    const nullPrefixed = [
      ["password", vNull].join("="),
      ["api_key", vTrue].join("="),
      ["client_secret", vFalse].join("="),
    ].join(" ");
    const rNullPrefixed = redactSecretsForAiPrompt(nullPrefixed);
    expect(
      rNullPrefixed.redacted,
      "secret non quoté préfixé par null- exposé en clair",
    ).not.toContain(vNull);
    expect(rNullPrefixed.redacted).not.toContain(vTrue);
    expect(rNullPrefixed.redacted).not.toContain(vFalse);
    expect(rNullPrefixed.redacted).toBe(
      "password=[SECRET_MASQUÉ] api_key=[SECRET_MASQUÉ] client_secret=[SECRET_MASQUÉ]",
    );
  });

  it("cldb_329_expurge_les_secrets_json_dans_downloadJsonFile_et_buildWorkflowMarkdown", async () => {
    const secretVal = "demo_export_" + "json_808";
    const sourceJson = JSON.stringify({
      name: "Export",
      auth: { client_secret: secretVal, api_key: null },
    });

    const md = buildWorkflowMarkdown({
      name: "Workflow JSON",
      steps: [],
      sourceJson,
    });
    expect(md, "le secret JSON fuit dans buildWorkflowMarkdown").not.toContain(secretVal);
    expect(md).toContain('"client_secret":"[SECRET_MASQUÉ]"');
    expect(md).toContain('"api_key":null');

    const capturedBlobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((obj: Blob | MediaSource) => {
      capturedBlobs.push(obj as Blob);
      return "blob:cldb-329-test";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    expect(downloadJsonFile("workflow.json", sourceJson)).toBe(true);
    expect(capturedBlobs).toHaveLength(1);
    const blobToRead = capturedBlobs[0];
    if (blobToRead === undefined) {
      throw new Error("blob manquant");
    }
    const exportedText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(typeof reader.result === "string" ? reader.result : "");
      };
      reader.onerror = () => {
        reject(reader.error ?? new Error("FileReader error"));
      };
      reader.readAsText(blobToRead);
    });
    expect(exportedText, "le secret JSON fuit dans downloadJsonFile").not.toContain(secretVal);
    const exportedObj = JSON.parse(exportedText) as {
      auth: { client_secret: string; api_key: null };
    };
    expect(exportedObj.auth.client_secret).toBe("[SECRET_MASQUÉ]");
    expect(exportedObj.auth.api_key).toBeNull();
  });
});
