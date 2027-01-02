// SPDX-License-Identifier: Apache-2.0
// Requires rustc and an existing renderer build. No external Rust dependency.
import { afterAll, beforeAll, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { buildCanonicalUrl, parseUnleashRoute } from "../ipc/router";

const root = process.env.UNLEASH_REPO_ROOT ?? resolve(import.meta.dirname, "../../../..");
const dist = resolve(import.meta.dirname, "../../dist");
const dir = mkdtempSync(resolve(tmpdir(), "codex-m338-assets-"));
const bin = resolve(dir, "probe");
const prefix = "/ui-proxy/workspaces/one";
beforeAll(() => {
  const publication = readFileSync(
    resolve(root, "crates/unleash-protocol/src/workflow_publication.rs"),
    "utf8",
  );
  const bound = publication.match(/pub const MAX_WORKFLOW_ID_LEN[^;]+;/)?.[0];
  const validate = publication.match(/fn is_valid_workflow_id[^]*?\n\}/)?.[0];
  if (!bound || !validate) throw new Error("Missing workflow ID validator");
  const source = `
#[path=${JSON.stringify(resolve(root, "crates/unleash-web/src/assets.rs"))}]
mod assets;
mod version {
    pub struct ProductVersionInfo { pub release:String, pub revision:String }
    pub fn resolve_product_version_from_env()->ProductVersionInfo {
        ProductVersionInfo {release:"v26.12.29.0".into(), revision:"unknown".into()}
    }
}
mod error {
    pub struct HttpApiError(pub u16);
    impl HttpApiError {
        pub fn not_found(_: &str)->Self{Self(404)}
        pub fn forbidden(_: &str)->Self{Self(403)}
        pub fn bad_request(_: &str)->Self{Self(400)}
        pub fn internal(_: &str)->Self{Self(500)}
        pub fn payload_too_large(_: usize)->Self{Self(413)}
    }
}
${bound}
${validate}
fn main() {
    let a:Vec<String>=std::env::args().collect();
    if !a[1].is_empty(){assert!(is_valid_workflow_id(&a[1]));}
    let service=assets::StaticAssets::new(Some(std::path::Path::new(&a[2])));
    match service.resolve_with_base_path(&a[3],Some(&a[4])) {
        Ok(r) => {
            println!("200 {}",r.content_type);
            if r.content_type.starts_with("text/html"){print!("{}",String::from_utf8(r.bytes).unwrap());}
        }
        Err(e)=>println!("{}",e.0)
    }
}`;
  writeFileSync(resolve(dir, "probe.rs"), source);
  execFileSync(
    process.env.RUSTC ?? "rustc",
    ["--edition=2024", "-A", "dead_code", "probe.rs", "-o", bin],
    { cwd: dir, timeout: 30000 },
  );
}, 35000);
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
function serve(path: string, workflow = "", base = prefix) {
  return execFileSync(bin, [workflow, dist, path, base], { encoding: "utf8", timeout: 5000 });
}
it.each(["revue.v1", "revue.js", "revue.json", "revue.svg", "revue.html", "revue.css"])(
  "B023 / reload of an accepted workflow ID %s reaches the built SPA",
  (workflow) => {
    const url = buildCanonicalUrl({ destination: "workflows", itemId: workflow }, prefix);
    const target = parseUnleashRoute(new URL(url, "https://unleash.example"), { basePath: prefix });
    expect(target.notFound).toBe(false);
    expect(target.itemId).toBe(workflow);
    const raw = serve(target.canonicalPath, workflow);
    expect(raw.split("\n")[0]).toMatch(/^200 text\/html/);
  },
);
it.each(["", prefix])(
  "control / built assets and injected metadata resolve under prefix '%s'",
  (base) => {
    const html = serve("/workflows/revue.v1", "revue.v1", base);
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector('meta[name="unleash-base-path"]')?.getAttribute("content") ?? "").toBe(
      base,
    );
    const paths = Array.from(
      doc.querySelectorAll("script[src],link[href]"),
      (node) => node.getAttribute("src") ?? node.getAttribute("href") ?? "",
    );
    expect(paths.some((path) => path.endsWith("theme-sync.js"))).toBe(true);
    let raw = 0,
      compressed = 0;
    for (const path of paths) {
      expect(path.startsWith(base + "/")).toBe(true);
      const local = path.slice(base.length);
      expect(serve(local, "", base).split("\n")[0]).toMatch(/^200 (?!text\/html)/);
      const target = resolve(dist, local.slice(1));
      raw += statSync(target).size;
      compressed += gzipSync(readFileSync(target)).length;
    }
    console.info("initial assets", paths.length, "bytes", raw, "gzip", compressed);
  },
);
