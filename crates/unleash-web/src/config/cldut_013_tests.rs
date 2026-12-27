// SPDX-License-Identifier: Apache-2.0
//! `CLDUT-013` : bornes des durées de session acceptées au démarrage de l'hôte web.

use super::*;

/// Motif du refus de démarrer ; `None` si les durées sont acceptées.
fn refus(session_ttl_secs: u64, session_idle_timeout_secs: u64) -> Option<String> {
    let config = WebConfig {
        session_ttl_secs,
        session_idle_timeout_secs,
        ..WebConfig::default()
    };
    config.validate().err().map(|err| err.to_string())
}

#[test]
fn cldut_013_durees_de_session_hors_bornes_empechent_le_demarrage() {
    for (absolue, inactivite) in [(60, 60), (28_800, 28_800), (604_800, 60)] {
        assert_eq!(refus(absolue, inactivite), None, "{absolue}/{inactivite}");
    }
    for (absolue, inactivite, fautive) in [
        (0, 60, "session_ttl_secs=0"),
        (59, 59, "session_ttl_secs=59"),
        (604_801, 3_600, "session_ttl_secs=604801"),
        (3_600, 0, "session_idle_timeout_secs=0"),
        (3_600, 59, "session_idle_timeout_secs=59"),
        // Plus longue que la durée absolue, l'inactivité configurée ne s'appliquerait jamais.
        (3_600, 3_601, "session_idle_timeout_secs=3601"),
    ] {
        let motif = refus(absolue, inactivite).expect("durées refusées");
        assert!(motif.contains(&format!("{fautive} hors bornes")), "{motif}");
    }
}
