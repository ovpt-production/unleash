// SPDX-License-Identifier: Apache-2.0
//! Déclare les variables d'environnement de build `OVPT-VERSION-1` pour `unleash-web`.

fn main() {
    println!("cargo:rerun-if-env-changed=OVPT_BUILD_VERSION");
    println!("cargo:rerun-if-env-changed=OVPT_GIT_SHA");
    println!("cargo:rerun-if-env-changed=UNLEASH_RELEASE_VERSION");
    println!("cargo:rerun-if-env-changed=UNLEASH_GIT_REVISION");
    println!("cargo:rerun-if-env-changed=VCS_REF");
}
