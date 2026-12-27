// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-039"
)]

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use fantoccini::error::{CmdError, ErrorStatus, WebDriver};
use tempfile::tempdir;
use unleash_domain::{
    AuthorityGeneration, DaemonEpoch, Fence, LeaseId, LineageFence, ModelPolicy, RunId, SessionId,
    Sha256Digest,
};
use url::Url;

use super::*;
use crate::locator::{ExpectedTargetIdentity, RawLocatorRequest};
use crate::policy::{ConfinementProof, ExecutionMode, IsolationLevel, ScriptOrigin};
use crate::runtime::{PinnedBinary, TargetPlatform};

fn sample_open_request(
    dir: &Path,
    engine: BrowserEngineKind,
    headless: bool,
    proxy_url: Option<Url>,
    model_policy: ModelPolicy,
) -> OpenContextRequest {
    let digest = Sha256Digest::from_bytes(b"bin-039");
    OpenContextRequest {
        run_id: RunId::from_u128(0x3901),
        session_id: SessionId::from_u128(0x3902),
        lease_id: LeaseId::from_u128(0x3903),
        fence: LineageFence::new(
            AuthorityGeneration::from_u128(0x3904),
            DaemonEpoch::new(1),
            Fence::new(1),
        ),
        webdriver_endpoint: Url::parse("http://127.0.0.1:9515").unwrap(),
        runtime: PinnedBrowserRuntime {
            engine,
            platform: TargetPlatform::MacOsArm64,
            browser: PinnedBinary {
                path: dir.join("chrome"),
                expected_version: "156.0.8078.4".into(),
                expected_sha256: digest,
            },
            driver: PinnedBinary {
                path: dir.join("chromedriver"),
                expected_version: "156.0.8078.4".into(),
                expected_sha256: digest,
            },
            mapping_version: "v1".into(),
        },
        execution_mode: ExecutionMode::Mediated,
        model_policy,
        isolation_level: IsolationLevel::Standard,
        confinement_proof: ConfinementProof::Unconfined,
        egress_policy: EgressPolicy::default(),
        proxy_url,
        user_data_dir: dir.join("profile"),
        headless,
        script_timeout: Duration::from_secs(5),
        page_load_timeout: Duration::from_secs(10),
    }
}

#[test]
fn cldut_039_url_webdriver_loopback_et_user_data_dir_isole() {
    // Loopback HTTP autorise (127.0.0.1, ::1, localhost insensible a la casse).
    for ok_url in [
        "http://127.0.0.1:9515",
        "http://localhost:9515",
        "http://LOCALHOST:4444",
    ] {
        validate_loopback_webdriver_url(&Url::parse(ok_url).unwrap()).unwrap();
    }

    // HTTPS -> CapabilityMissing ; autres schemas -> InvalidConfiguration.
    assert!(matches!(
        validate_loopback_webdriver_url(&Url::parse("https://127.0.0.1:9515").unwrap()),
        Err(BrowserError::CapabilityMissing { .. })
    ));
    for bad_scheme in ["ftp://127.0.0.1:9515", "file:///tmp/wd"] {
        assert!(matches!(
            validate_loopback_webdriver_url(&Url::parse(bad_scheme).unwrap()),
            Err(BrowserError::InvalidConfiguration { .. })
        ));
    }

    // Hote HTTP non-loopback strictement refuse.
    for remote in [
        "http://example.com:9515",
        "http://10.0.0.5:9515",
        "http://169.254.169.254:80",
    ] {
        assert!(matches!(
            validate_loopback_webdriver_url(&Url::parse(remote).unwrap()),
            Err(BrowserError::InvalidConfiguration { .. })
        ));
    }

    // user_data_dir relatif refuse ; chemin absolu cree avec permissions 0700 sous Unix.
    assert!(matches!(
        ensure_isolated_user_data_dir(Path::new("rel/profile")),
        Err(BrowserError::InvalidConfiguration { .. })
    ));
    let dir = tempdir().unwrap();
    let profile_dir = dir.path().join("isolated-profile");
    ensure_isolated_user_data_dir(&profile_dir).unwrap();
    assert!(profile_dir.is_dir());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&profile_dir)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);
    }
}

#[test]
fn cldut_039_capacites_webdriver_proxy_isolation_et_modele_interdit() {
    let dir = tempdir().unwrap();

    // 1. Chrome headless + proxy + ModelPolicy::Forbidden.
    let req_strict = sample_open_request(
        dir.path(),
        BrowserEngineKind::ChromeForTesting,
        true,
        Some(Url::parse("http://127.0.0.1:8888/").unwrap()),
        ModelPolicy::Forbidden,
    );
    let caps = build_webdriver_capabilities(&req_strict).unwrap();
    assert_eq!(
        caps.get("browserName").and_then(Value::as_str),
        Some("chrome")
    );
    assert_eq!(
        caps.get("unleash:modelPolicy").and_then(Value::as_str),
        Some("forbidden")
    );
    let args = caps
        .get("goog:chromeOptions")
        .and_then(|o| o.get("args"))
        .and_then(Value::as_array)
        .unwrap();
    assert!(args.iter().any(|v| v.as_str() == Some("--headless=new")));
    assert!(
        args.iter()
            .any(|v| v.as_str() == Some("--proxy-server=http://127.0.0.1:8888"))
    );
    assert!(
        args.iter()
            .any(|v| v.as_str() == Some("--proxy-bypass-list=<-loopback>"))
    );
    assert_eq!(
        caps.get("proxy")
            .and_then(|p| p.get("httpProxy"))
            .and_then(Value::as_str),
        Some("127.0.0.1:8888")
    );

    // 2. Chrome non-headless, sans proxy, ModelPolicy::AllowedBounded.
    let req_plain = sample_open_request(
        dir.path(),
        BrowserEngineKind::ChromeForTesting,
        false,
        None,
        ModelPolicy::AllowedBounded,
    );
    let caps_plain = build_webdriver_capabilities(&req_plain).unwrap();
    assert!(caps_plain.get("proxy").is_none());
    assert!(caps_plain.get("unleash:modelPolicy").is_none());
    let args_plain = caps_plain
        .get("goog:chromeOptions")
        .and_then(|o| o.get("args"))
        .and_then(Value::as_array)
        .unwrap();
    assert!(
        !args_plain
            .iter()
            .any(|v| v.as_str() == Some("--headless=new"))
    );

    // 3. FirefoxOptional -> browserName="firefox", sans goog:chromeOptions.
    let req_ff = sample_open_request(
        dir.path(),
        BrowserEngineKind::FirefoxOptional,
        true,
        None,
        ModelPolicy::AllowedBounded,
    );
    let caps_ff = build_webdriver_capabilities(&req_ff).unwrap();
    assert_eq!(
        caps_ff.get("browserName").and_then(Value::as_str),
        Some("firefox")
    );
    assert!(caps_ff.get("goog:chromeOptions").is_none());

    // 4. SafariUnsupported -> CapabilityMissing.
    let req_safari = sample_open_request(
        dir.path(),
        BrowserEngineKind::SafariUnsupported,
        true,
        None,
        ModelPolicy::Forbidden,
    );
    assert!(matches!(
        build_webdriver_capabilities(&req_safari),
        Err(BrowserError::CapabilityMissing { .. })
    ));

    // 5. URL de proxy sans hote/port -> InvalidConfiguration.
    let req_bad_proxy = sample_open_request(
        dir.path(),
        BrowserEngineKind::FirefoxOptional,
        false,
        Some(Url::parse("data:text/plain,nohost").unwrap()),
        ModelPolicy::AllowedBounded,
    );
    assert!(matches!(
        build_webdriver_capabilities(&req_bad_proxy),
        Err(BrowserError::InvalidConfiguration { .. })
    ));
}

#[test]
fn cldut_039_classification_erreurs_webdriver_et_troncature_utf8() {
    let mk = |status: ErrorStatus| CmdError::Standard(WebDriver::new(status, "msg"));

    // Pre-mutation concluantes vs non concluantes.
    for conclusive in [
        ErrorStatus::NoSuchElement,
        ErrorStatus::ElementNotInteractable,
        ErrorStatus::StaleElementReference,
        ErrorStatus::InvalidSelector,
        ErrorStatus::InvalidArgument,
    ] {
        assert!(is_conclusive_pre_mutation_error(&mk(conclusive)));
    }
    assert!(!is_conclusive_pre_mutation_error(&mk(ErrorStatus::Timeout)));
    assert!(!is_conclusive_pre_mutation_error(&mk(
        ErrorStatus::UnknownError
    )));

    // Mapping des erreurs WebDriver pre-dispatch.
    assert!(matches!(
        map_pre_dispatch_cmd_error(&mk(ErrorStatus::NoSuchElement), "op"),
        BrowserError::TargetMissing { .. }
    ));
    assert!(matches!(
        map_pre_dispatch_cmd_error(&mk(ErrorStatus::ElementNotInteractable), "op"),
        BrowserError::ActionabilityTimeout { .. }
    ));
    assert!(matches!(
        map_pre_dispatch_cmd_error(&mk(ErrorStatus::Timeout), "op"),
        BrowserError::ActionabilityTimeout { .. }
    ));
    assert!(matches!(
        map_pre_dispatch_cmd_error(&mk(ErrorStatus::ScriptTimeout), "op"),
        BrowserError::ActionabilityTimeout { .. }
    ));
    assert!(matches!(
        map_pre_dispatch_cmd_error(&mk(ErrorStatus::StaleElementReference), "op"),
        BrowserError::StaleFenceOrContext { .. }
    ));
    assert!(matches!(
        map_pre_dispatch_cmd_error(&mk(ErrorStatus::InvalidArgument), "op"),
        BrowserError::InvalidConfiguration { .. }
    ));
    assert!(matches!(
        map_pre_dispatch_cmd_error(&mk(ErrorStatus::InvalidSelector), "op"),
        BrowserError::InvalidConfiguration { .. }
    ));
    assert!(matches!(
        map_pre_dispatch_cmd_error(&mk(ErrorStatus::UnknownError), "op"),
        BrowserError::ActionabilityTimeout { .. }
    ));

    // Troncature UTF-8 sur frontiere multi-octets.
    assert_eq!(truncate_utf8("bonjour", 10), "bonjour");
    assert_eq!(truncate_utf8("éà🚀", 3), "é");
    assert_eq!(truncate_utf8("éà🚀", 4), "éà");
    assert_eq!(truncate_utf8("éà🚀", 0), "");
}

#[test]
fn cldut_039_matrice_locators_identite_cible_et_anti_javascript() {
    // frame_scope vide rejete.
    assert!(matches!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::Label {
                text: "Email".into(),
                exact: true
            },
            Some("   ".into()),
            None,
        ),
        Err(BrowserError::InvalidConfiguration { .. })
    ));

    // RoleName vide vs valide.
    assert!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::RoleName {
                role: " ".into(),
                name: "Valider".into(),
                exact: true
            },
            None,
            None
        )
        .is_err()
    );
    assert!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::RoleName {
                role: "button".into(),
                name: " ".into(),
                exact: true
            },
            None,
            None
        )
        .is_err()
    );
    let role_ok = TargetSpec::try_from_raw(
        RawLocatorRequest::RoleName {
            role: "button".into(),
            name: "Valider".into(),
            exact: false,
        },
        None,
        None,
    )
    .unwrap();
    assert!(role_ok.strategy.as_direct_css().is_none());

    // Label vide vs valide.
    assert!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::Label {
                text: "  ".into(),
                exact: true
            },
            None,
            None
        )
        .is_err()
    );
    assert!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::Label {
                text: "Mot de passe".into(),
                exact: false
            },
            None,
            None
        )
        .is_ok()
    );

    // TestId : valeur vide, attribut dangereux, attribut sur valide.
    assert!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::TestId {
                attribute: None,
                value: " ".into()
            },
            None,
            None
        )
        .is_err()
    );
    for bad_attr in ["", "data-id\" onclick=x", "bad attr"] {
        assert!(matches!(
            TargetSpec::try_from_raw(
                RawLocatorRequest::TestId {
                    attribute: Some(bad_attr.into()),
                    value: "ok".into(),
                },
                None,
                None
            ),
            Err(BrowserError::InvalidConfiguration { .. })
        ));
    }
    let tid = TargetSpec::try_from_raw(
        RawLocatorRequest::TestId {
            attribute: Some("data_qa-1".into()),
            value: "item\"\\1".into(),
        },
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        tid.strategy.as_direct_css().as_deref(),
        Some("[data_qa-1=\"item\\\"\\\\1\"]")
    );

    // Css : vide, sans justification, pseudo-protocole javascript: (insensible a la casse), valide.
    assert!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::Css {
                selector: " ".into(),
                rationale: "ok".into()
            },
            None,
            None
        )
        .is_err()
    );
    assert!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::Css {
                selector: ".btn".into(),
                rationale: " ".into()
            },
            None,
            None
        )
        .is_err()
    );
    assert!(matches!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::Css {
                selector: "a[href^='JaVaScRiPt:alert(1)']".into(),
                rationale: "injection".into(),
            },
            None,
            None
        ),
        Err(BrowserError::UnsupportedLocatorOrScript { .. })
    ));
    let css_ok = TargetSpec::try_from_raw(
        RawLocatorRequest::Css {
            selector: "#checkout-submit".into(),
            rationale: "bouton stable".into(),
        },
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        css_ok.strategy.as_direct_css().as_deref(),
        Some("#checkout-submit")
    );

    // ExecuteScript AdapterVersioned egalement refuse comme locator.
    assert!(matches!(
        TargetSpec::try_from_raw(
            RawLocatorRequest::ExecuteScript {
                script: "return 1;".into(),
                origin: ScriptOrigin::AdapterVersioned,
            },
            None,
            None
        ),
        Err(BrowserError::UnsupportedLocatorOrScript { .. })
    ));

    // verify_target_identity : text, sku, account, expected_attributes (succes + derives).
    let mut attrs = BTreeMap::new();
    attrs.insert("data-sku".into(), "SKU-42".into());
    attrs.insert("data-account".into(), "ACC-9".into());
    attrs.insert("data-currency".into(), "EUR".into());

    let mut exp_attrs = BTreeMap::new();
    exp_attrs.insert("data-currency".into(), "EUR".into());
    let expected = ExpectedTargetIdentity {
        expected_text: Some("Commander".into()),
        expected_sku: Some("SKU-42".into()),
        expected_account: Some("ACC-9".into()),
        expected_attributes: exp_attrs,
    };
    verify_target_identity(&expected, "  Commander  ", &attrs).unwrap();

    // Derive sur texte.
    assert!(matches!(
        verify_target_identity(&expected, "Annuler", &attrs),
        Err(BrowserError::TargetDrift { .. })
    ));
    // Derive sur data-account.
    let mut wrong_acc = attrs.clone();
    wrong_acc.insert("data-account".into(), "ACC-AUTRE".into());
    assert!(matches!(
        verify_target_identity(&expected, "Commander", &wrong_acc),
        Err(BrowserError::TargetDrift { .. })
    ));
    // Derive sur attribut personnalise.
    let mut wrong_cur = attrs.clone();
    wrong_cur.insert("data-currency".into(), "USD".into());
    assert!(matches!(
        verify_target_identity(&expected, "Commander", &wrong_cur),
        Err(BrowserError::TargetDrift { .. })
    ));
    // Sans expected_sku -> passe meme si absent.
    let no_sku = ExpectedTargetIdentity {
        expected_text: None,
        expected_sku: None,
        expected_account: Some("ACC-9".into()),
        expected_attributes: BTreeMap::new(),
    };
    verify_target_identity(&no_sku, "nimporte", &attrs).unwrap();

    // text_matches : exact vs insensible a la casse.
    assert!(text_matches("Valider", "  Valider ", true));
    assert!(!text_matches("Valider", "valider", true));
    assert!(text_matches("Valider", "  vAlIdEr ", false));
}
