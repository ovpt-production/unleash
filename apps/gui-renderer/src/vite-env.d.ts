/// <reference types="vite/client" />
// SPDX-License-Identifier: Apache-2.0

interface ImportMetaEnv {
  readonly VITE_OVPT_RELEASE_TAG?: string;
  readonly VITE_OVPT_BUILD_VERSION?: string;
  readonly VITE_OVPT_GIT_SHA?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __OVPT_PKG_VERSION__: string;

declare module "virtual:tokens-css" {
  const css: string;
  export default css;
}

declare module "virtual:app-css" {
  const css: string;
  export default css;
}

declare module "virtual:workflow-graph-css" {
  const css: string;
  export default css;
}

declare module "virtual:hierarchy-panel-css" {
  const css: string;
  export default css;
}
