// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::process::Command;
use std::sync::mpsc;
use std::time::Duration;

use unleash_domain::CommandId;

use super::try_read_under_canon_root;

#[test]
fn cldb_387_fifo_and_symlink_fail_fast_without_blocking() {
    let dir = tempfile::tempdir().unwrap();
    let canon_root = std::fs::canonicalize(dir.path()).unwrap();

    // Fichier regulier temoin.
    std::fs::write(canon_root.join("ok.csv"), b"id,val\n1,a\n").unwrap();

    // Lien symbolique interdit.
    #[cfg(unix)]
    std::os::unix::fs::symlink(canon_root.join("ok.csv"), canon_root.join("sym.csv")).unwrap();

    // Tube nomme (FIFO) piege : un open() bloquant ne rendrait jamais la main.
    let fifo_path = canon_root.join("trap.csv");
    let st = Command::new("mkfifo").arg(&fifo_path).status().unwrap();
    assert!(st.success(), "mkfifo doit reussir");

    let (tx, rx) = mpsc::channel();
    let root_bg = canon_root.clone();
    std::thread::spawn(move || {
        let res =
            try_read_under_canon_root(&root_bg, "trap.csv", CommandId::from_u128(0x3870_0001));
        let _ = tx.send(res);
    });

    match rx.recv_timeout(Duration::from_secs(2)) {
        Ok(Err(err)) => {
            assert!(
                err.message.contains("La cible n'est pas un fichier"),
                "CLDB-387: attendu refus non-fichier sur FIFO, obtenu: {}",
                err.message
            );
        }
        Ok(Ok(val)) => {
            panic!("CLDB-387: un FIFO ne doit jamais etre lu comme un fichier (obtenu: {val:?})");
        }
        Err(_) => {
            // Debloquer le fil coincé dans open() afin que le processus de test se termine proprement.
            let _ = std::fs::OpenOptions::new().write(true).open(&fifo_path);
            panic!("CLDB-387: try_read_under_canon_root bloque sans fin sur un FIFO");
        }
    }

    // Verification lien symbolique refuse.
    let sym_err =
        try_read_under_canon_root(&canon_root, "sym.csv", CommandId::from_u128(0x3870_0002))
            .expect_err("CLDB-387: un lien symbolique doit etre refuse");
    assert!(
        sym_err.message.contains("Lien symbolique"),
        "CLDB-387: attendu refus lien symbolique, obtenu: {}",
        sym_err.message
    );

    // Temoins nominaux : fichier regulier lu, fichier absent -> Ok(None).
    let ok_bytes =
        try_read_under_canon_root(&canon_root, "ok.csv", CommandId::from_u128(0x3870_0003))
            .expect("temoin: fichier regulier lisible")
            .expect("temoin: fichier regulier present");
    assert_eq!(ok_bytes, b"id,val\n1,a\n");

    let absent =
        try_read_under_canon_root(&canon_root, "absent.csv", CommandId::from_u128(0x3870_0004))
            .expect("temoin: fichier absent retourne Ok(None)");
    assert!(absent.is_none());
}
