// SPDX-License-Identifier: Apache-2.0
//! Contre-audit BARB2-116 (groupe M-UNL2) : contrat ASCII, lecture lineaire, statuts reels du daemon.
#![allow(clippy::print_stdout, clippy::option_option)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use ratatui::Terminal;
use ratatui::backend::TestBackend;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use unleash_domain::{AuthorityGeneration, ProjectId};
use unleash_protocol::{OperationKind, OperationName as Op};
use unleash_tui::{
    BackendCommand, BackendUpdate, Space, TerminalCapabilities, TuiState, apply_backend_update,
    handle_terminal_event, render_once,
};

const A: &str = "11111111-1111-4111-8111-111111111111";
const B: &str = "22222222-2222-4222-8222-222222222222";

fn state(ascii: bool, linear: bool, space: Space) -> TuiState {
    let mut s = TuiState::new(TerminalCapabilities {
        no_color: true,
        ascii_only: ascii,
        enable_mouse: false,
        linear_reader_mode: linear,
    });
    s.active_space = space;
    apply_backend_update(&mut s, BackendUpdate::Connected { cursor: None });
    apply_backend_update(
        &mut s,
        BackendUpdate::Lineage {
            authority_generation: AuthorityGeneration::from_u128(42),
        },
    );
    s.spaces.overview.selected_project = Some(ProjectId::from_u128(23));
    s
}

fn answer(s: &mut TuiState, op: Op, result: Value) {
    s.last_palette_query = Some(op);
    let project_id = s.spaces.overview.selected_project;
    apply_backend_update(
        s,
        BackendUpdate::QueryAnswered {
            operation: op,
            project_id,
            result,
            watermark: None,
        },
    );
}

fn screen(s: &mut TuiState, w: u16, h: u16) -> String {
    let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
    render_once(&mut term, s).unwrap();
    let buf = term.backend().buffer();
    (0..h)
        .map(|y| (0..w).map(|x| buf[(x, y)].symbol()).collect::<String>())
        .collect::<Vec<_>>()
        .join("\n")
}

fn comparison() -> Value {
    json!({"left_report_id":A,"right_report_id":B,"entries":[
        {"key":"costs","summary":"costs (modified)"},
        {"key":"deliverables","summary":"deliverables (added)"},
        {"key":"discovery","summary":"discovery (removed)"},
        {"key":"outcome","summary":"outcome (unchanged)"}
    ],"missing_sections":[],"truncated":false})
}

/// TUI-005 / REQ-CLI-013 : en --ascii, le chrome est 100 % ASCII. Aucune donnee metier accentuee ici.
#[test]
fn contre_116_ascii_lineaire_et_standard() {
    let mut fautes = Vec::new();
    for linear in [true, false] {
        let mut s = state(true, linear, Space::Reports);
        answer(&mut s, Op::CompareReports, comparison());
        let text = screen(&mut s, 80, 24);
        let bad: Vec<char> = text.chars().filter(|c| !c.is_ascii()).collect();
        println!("--- ascii=true lineaire={linear}\n{text}");
        if !bad.is_empty() {
            fautes.push(format!("lineaire={linear} : {bad:?}"));
        }
    }
    assert!(
        fautes.is_empty(),
        "chrome non ASCII en --ascii : {fautes:?}"
    );
}

/// Ouvre la palette au clavier, tape le nom exact, valide, et rend le projet de la requete emise.
fn palette(s: &mut TuiState, op: Op) -> Option<Option<ProjectId>> {
    let (tx, mut rx) = mpsc::channel::<BackendCommand>(32);
    let press = |s: &mut TuiState, code, m| {
        handle_terminal_event(s, Event::Key(KeyEvent::new(code, m)), Some(&tx));
    };
    press(s, KeyCode::Char('p'), KeyModifiers::CONTROL);
    for ch in op.as_str().chars() {
        press(s, KeyCode::Char(ch), KeyModifiers::NONE);
    }
    press(s, KeyCode::Enter, KeyModifiers::NONE);
    while let Ok(cmd) = rx.try_recv() {
        if let BackendCommand::Query {
            operation,
            project_id,
            ..
        } = cmd
            && operation == op
        {
            return Some(project_id);
        }
    }
    None
}

/// Meme cause (« le chemin de rendu lineaire omet cette reponse ») pour les autres lectures de palette.
/// Parcours reel : Ctrl+P, saisie du nom, Entree, requete emise, reponse du daemon, rendu.
#[test]
fn contre_116_autres_lectures_en_lineaire() {
    let mut uniques: Vec<Op> = Vec::new();
    for c in &TuiState::new(TerminalCapabilities::default()).palette_commands {
        if c.operation.kind() == OperationKind::Query && !uniques.contains(&c.operation) {
            uniques.push(c.operation);
        }
    }
    let (mut emises, mut omises) = (0usize, Vec::new());
    for op in uniques {
        let mut vu = [false, false];
        let mut emise = false;
        for (k, linear) in [false, true].into_iter().enumerate() {
            let mut s = state(false, linear, Space::Overview);
            let Some(project_id) = palette(&mut s, op) else {
                break;
            };
            emise = true;
            apply_backend_update(
                &mut s,
                BackendUpdate::QueryAnswered {
                    operation: op,
                    project_id,
                    result: json!({"temoin":"VALEUR-TEMOIN-42"}),
                    watermark: None,
                },
            );
            let text = screen(&mut s, 100, 40);
            vu[k] = text.contains("VALEUR-TEMOIN-42");
            // Aucun espace ne traite cette lecture : l'inspecteur est sa seule restitution.
            if op == Op::GetClientCapabilities {
                println!(
                    "--- {} lineaire={linear}, reponse visible={}",
                    op.as_str(),
                    vu[k]
                );
                println!(
                    "{}",
                    text.lines()
                        .map(str::trim_end)
                        .filter(|l| !l.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n")
                );
            }
        }
        if emise {
            emises += 1;
        }
        if vu[0] && !vu[1] {
            omises.push(op.as_str());
        }
    }
    println!(
        "lectures emises au clavier sans selection : {emises} ; lisibles en standard mais pas en lineaire : {}",
        omises.len()
    );
    println!("{}", omises.join(", "));
    assert!(
        omises.is_empty(),
        "{} reponses annoncees lues restent invisibles en lecture lineaire",
        omises.len()
    );
}
