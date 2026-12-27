// SPDX-License-Identifier: Apache-2.0
//! CLDB-618 : une connexion loopback coupée par RST ne doit pas interrompre l'attente du callback OAuth.

#![expect(
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-618 sur l'écouteur OAuth loopback"
)]

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use unleash_connectors::{LoopbackCallbackListener, LoopbackHost};

#[tokio::test]
async fn cldb_618_connexion_rst_apres_entete_partiel_laisse_l_attente_active() {
    let listener = LoopbackCallbackListener::bind(LoopbackHost::Ipv4Localhost, "/callback")
        .await
        .expect("écouteur loopback disponible");
    let port = listener.port();
    let wait_task = tokio::spawn(async move {
        listener
            .await_verified_callback("etat-legitime-618-a", Duration::from_secs(5))
            .await
    });

    let mut aborted = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connexion parasite");
    aborted
        .write_all(b"GET /favicon.ico HTTP/1.1\r\n")
        .await
        .expect("envoi partiel");
    tokio::time::sleep(Duration::from_millis(80)).await;
    aborted.set_zero_linger().expect("SO_LINGER=0");
    drop(aborted);
    tokio::time::sleep(Duration::from_millis(80)).await;

    let browser_reply = async {
        let mut browser = TcpStream::connect(("127.0.0.1", port)).await?;
        browser
            .write_all(b"GET /callback?code=ok-618-a&state=etat-legitime-618-a HTTP/1.1\r\n\r\n")
            .await?;
        let mut response = String::new();
        browser.read_to_string(&mut response).await?;
        Ok::<_, std::io::Error>(response)
    }
    .await;

    let outcome = wait_task.await.expect("tâche d'attente jointe");
    assert!(
        outcome.is_ok(),
        "CLDB-618 : une connexion coupée par RST ferme l'attente OAuth : {outcome:?} ; retour navigateur : {browser_reply:?}"
    );
    let response = browser_reply.expect("le retour navigateur doit recevoir une réponse HTTP 200");
    assert!(
        response.starts_with("HTTP/1.1 200 "),
        "réponse HTTP 200 attendue, reçu : {response}"
    );
    assert!(
        outcome
            .expect("url callback")
            .contains("code=ok-618-a&state=etat-legitime-618-a")
    );
}

#[tokio::test]
async fn cldb_618_connexion_rst_sans_donnees_laisse_l_attente_active() {
    let listener = LoopbackCallbackListener::bind(LoopbackHost::Ipv4Localhost, "/callback")
        .await
        .expect("écouteur loopback disponible");
    let port = listener.port();
    let wait_task = tokio::spawn(async move {
        listener
            .await_verified_callback("etat-legitime-618-b", Duration::from_secs(5))
            .await
    });

    let aborted = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connexion parasite vide");
    tokio::time::sleep(Duration::from_millis(40)).await;
    aborted.set_zero_linger().expect("SO_LINGER=0");
    drop(aborted);
    tokio::time::sleep(Duration::from_millis(60)).await;

    let browser_reply = async {
        let mut browser = TcpStream::connect(("127.0.0.1", port)).await?;
        browser
            .write_all(b"GET /callback?code=ok-618-b&state=etat-legitime-618-b HTTP/1.1\r\n\r\n")
            .await?;
        let mut response = String::new();
        browser.read_to_string(&mut response).await?;
        Ok::<_, std::io::Error>(response)
    }
    .await;

    let outcome = wait_task.await.expect("tâche d'attente jointe");
    assert!(
        outcome.is_ok(),
        "CLDB-618 : une connexion vide coupée par RST ferme l'attente OAuth : {outcome:?} ; retour navigateur : {browser_reply:?}"
    );
    assert!(
        browser_reply
            .expect("retour navigateur")
            .starts_with("HTTP/1.1 200 ")
    );
}
