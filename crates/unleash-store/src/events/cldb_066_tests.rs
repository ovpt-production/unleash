// SPDX-License-Identifier: Apache-2.0
//! CLDB-066 : règle de garde de chaque sorte de propriétaire, lue sur le vrai schéma.
use super::*;

/// Schéma du produit sans clés étrangères, contrôles ni déclencheurs : le test n'écrit que les
/// lignes lues par la garde.
fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../schema.sql")).unwrap();
    db.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;")
        .unwrap();
    for trigger in names(
        &db,
        "SELECT name FROM sqlite_schema WHERE type = 'trigger'",
        "",
    ) {
        db.execute_batch(&format!("DROP TRIGGER {trigger}"))
            .unwrap();
    }
    db
}

fn names(db: &Connection, sql: &str, table: &str) -> Vec<String> {
    db.prepare(sql)
        .unwrap()
        .query_map(
            rusqlite::params_from_iter((!table.is_empty()).then_some(table)),
            |row| row.get(0),
        )
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// Insère les colonnes utiles ; les autres colonnes obligatoires reçoivent une valeur neutre.
fn row(db: &Connection, table: &str, given: &[(&str, &str)]) {
    let mut columns: Vec<String> = given.iter().map(|(name, _)| (*name).to_owned()).collect();
    let mut values: Vec<String> = given
        .iter()
        .map(|(_, value)| format!("'{value}'"))
        .collect();
    for (kind, neutral) in [("TEXT", "'x'"), ("INTEGER", "1")] {
        for name in names(
            db,
            &format!(
                "SELECT name FROM pragma_table_info(?1)
                 WHERE type = '{kind}' AND \"notnull\" = 1 AND dflt_value IS NULL"
            ),
            table,
        ) {
            if !columns.contains(&name) {
                columns.push(name);
                values.push(neutral.to_owned());
            }
        }
    }
    db.execute_batch(&format!(
        "INSERT INTO {table}({}) VALUES({})",
        columns.join(","),
        values.join(",")
    ))
    .unwrap();
}

fn kept(db: &Connection, owner_kind: &str, owner_id: &str) -> bool {
    db.execute_batch("DELETE FROM object_references").unwrap();
    row(
        db,
        "object_references",
        &[
            ("reference_id", "reference"),
            ("object_hash", "objet"),
            ("owner_kind", owner_kind),
            ("owner_id", owner_id),
            ("state", "live"),
        ],
    );
    is_object_protected_tx(&db.unchecked_transaction().unwrap(), "objet", false).unwrap()
}

#[test]
fn cldb_066_un_objet_est_garde_jusqu_a_la_fin_de_son_proprietaire() {
    let db = database();
    for (table, given) in [
        ("missions", [("mission_id", "m"), ("state", "active")]),
        ("agents", [("agent_id", "a"), ("state", "eligible")]),
        ("sessions", [("session_id", "s"), ("agent_id", "a")]),
        (
            "context_manifests",
            [("manifest_id", "contexte"), ("session_id", "s")],
        ),
        ("tasks", [("task_id", "tache"), ("mission_id", "m")]),
        ("workflow_runs", [("run_id", "r"), ("mission_id", "m")]),
        ("invocations", [("invocation_id", "i"), ("run_id", "r")]),
        (
            "invocation_attempts",
            [("attempt_id", "tentative"), ("invocation_id", "i")],
        ),
        (
            "conversation_turns",
            [("turn_id", "tour"), ("state", "outcome_unknown")],
        ),
        (
            "provider_probes",
            [("probe_id", "sonde"), ("state", "running")],
        ),
        (
            "automation_runs",
            [("run_id", "r"), ("data_revision_id", "donnees")],
        ),
        (
            "terminal_allocations",
            [("terminal_id", "terminal"), ("mission_id", "m")],
        ),
        (
            "terminal_input_intents",
            [("action_id", "saisie"), ("terminal_id", "terminal")],
        ),
    ] {
        row(&db, table, &given);
    }
    let check = |expected: bool, owners: &[(&str, &str)]| {
        for (kind, id) in owners {
            assert_eq!(kept(&db, kind, id), expected, "{kind} {id} gardé ?");
        }
    };
    let owners = [
        ("context_manifest", "contexte"),
        ("task", "tache"),
        ("invocation_attempt", "tentative"),
        ("conversation_turn", "tour"),
        ("provider_probe", "sonde"),
        ("automation_data_revision", "donnees"),
        ("terminal_launch_observation", "terminal"),
        ("terminal_input_observation", "saisie"),
    ];

    // Tout est en cours ; puis l'invocation et le terminal finissent, la mission retient encore.
    db.execute_batch(
        "UPDATE workflow_runs SET state = 'running';
         UPDATE invocations SET state = 'running';
         UPDATE terminal_allocations SET state = 'launch_resolved';",
    )
    .unwrap();
    check(true, &owners);
    db.execute_batch(
        "UPDATE invocations SET state = 'completed';
         UPDATE terminal_allocations SET state = 'retired';",
    )
    .unwrap();
    check(true, &owners);

    // La mission finit avant l'invocation et le terminal : eux seuls retiennent leurs objets.
    db.execute_batch(
        "UPDATE missions SET state = 'succeeded';
         UPDATE invocations SET state = 'running';
         UPDATE terminal_allocations SET state = 'launch_resolved';",
    )
    .unwrap();
    check(false, &[("task", "tache")]);
    check(
        true,
        &[
            ("invocation_attempt", "tentative"),
            ("terminal_launch_observation", "terminal"),
            ("terminal_input_observation", "saisie"),
        ],
    );

    db.execute_batch(
        "UPDATE agents SET state = 'retired';
         UPDATE workflow_runs SET state = 'succeeded';
         UPDATE invocations SET state = 'completed';
         UPDATE conversation_turns SET state = 'succeeded';
         UPDATE provider_probes SET state = 'ended';
         UPDATE terminal_allocations SET state = 'retired';",
    )
    .unwrap();
    check(false, &owners);
    // Données importées qu'aucun run n'a encore lues.
    check(true, &[("automation_data_revision", "jamais-lancees")]);
}

#[test]
fn cldb_066_une_fin_inconnue_garde_l_objet() {
    let db = database();
    for kind in [
        "provider_profile",
        "terminal_environment",
        "report_snapshot",
        "guided_setup_draft",
        "sorte_ajoutee_demain",
    ] {
        assert!(kept(&db, kind, "x"), "{kind} : contenu actif détruit");
    }
    for kind in [
        "effective_bundle",
        "connector_snapshot",
        "artifact_export",
        "discovery_receipt",
        "command_receipt",
        "command_wire_digest",
        "tool_log",
        "diagnostic",
        "provider_profile_preparation",
        "provider_probe_connect_eligibility",
    ] {
        assert!(!kept(&db, kind, "x"), "{kind} : la purge ne sert plus");
    }
}
