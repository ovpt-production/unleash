// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::*;

#[tokio::test]
async fn cldb_439_closed_port_conversation_is_confirmed_failure_no_effect() -> TestResult {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let closed_port = listener.local_addr()?.port();
    drop(listener);

    let broker = BrokerFixture::new()?;
    let adopt = Adoption::new(false);
    let r = request(closed_port, ConversationDialect::OpenaiChatCompletions)?;
    let a = authority(true);
    let action = intent(&broker, &r, &a)?;
    let AuthorizationOutcome::Authorized(d) =
        broker.broker.authorize_action(action.clone(), &a).await?
    else {
        return Err("unexpected fixture approval".into());
    };
    let result = super::remote::execute_remote(
        r,
        BrokerDispatch {
            broker: &broker.broker,
            action: action.action_id,
            decision: &d.decision_ref,
            fence: broker.fence,
            authority: &a,
            secrets: &broker.secrets,
            clock: broker.clock.clone(),
        },
        &adopt,
    )
    .await?;
    assert!(
        matches!(
            result.receipt,
            Err(ActionBrokerError::ContractViolation { ref reason, .. })
                if reason == "provider_unreachable"
        ),
        "CLDB-439: un echec de connexion avant envoi (port ferme) doit etre ContractViolation(provider_unreachable) et non OutcomeUnknown, recu {:?}",
        result.receipt
    );
    assert_eq!(adopt.calls.load(Ordering::SeqCst), 0);
    assert!(
        unleash_protocol::provider_probe::is_remote_probe_terminal_failure_reason(
            "provider_unreachable"
        ),
        "CLDB-439: provider_unreachable doit appartenir a la liste fermee des motifs d'echec terminal sans effet"
    );
    Ok(())
}
