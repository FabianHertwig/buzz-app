//! A bounded community admin read using the host's active identity and relay policy.

use super::{evidence, hex_key, origin, relay_info, send_authorized, AuthorizationContext};
use super::{RelayResponse, Result, MAX_BODY};
use crate::{federated_identity::FederatedIdentity, identity::IdentityHost};

async fn read(
    host: &IdentityHost,
    fi: &FederatedIdentity,
    community: &str,
    viewer: &str,
    after: Option<&str>,
) -> Result<Option<RelayResponse>> {
    if !hex_key(viewer) || after.is_some_and(|cursor| !hex_key(cursor)) {
        return Err("Invalid community agent directory request".into());
    }
    let mut url = origin(community)?;
    url.set_path("/buzz/v1/community/agents");
    if let Some(cursor) = after {
        url.query_pairs_mut().append_pair("after", cursor);
    } else {
        let info = relay_info(community).await?;
        let accessory = &info["buzz_v1"];
        // Versions 1 and 2 share the directory contract.
        if !matches!(accessory["version"].as_u64(), Some(1 | 2))
            || accessory["base_path"].as_str() != Some("/buzz/v1")
        {
            return Ok(None);
        }
    }

    if host.viewer().await? != viewer {
        return Err("Community identity changed".into());
    }
    let result = async {
        let assertion = evidence(host, Some(fi), &url).await?;
        send_authorized(
            host,
            AuthorizationContext {
                fi: Some(fi),
                assertion: assertion.as_ref(),
                expected_viewer: Some(viewer),
            },
            url.clone(),
            "GET",
            None,
            true,
            MAX_BODY,
        )
        .await
    }
    .await;
    if host.viewer().await? != viewer {
        return Err("Community identity changed".into());
    }
    // Losing the directory role alone does not end community access.
    if super::community_refusal(&result) == Some("sign-in") {
        super::observe_refusal(&url, &result);
    }
    result.map(Some)
}

#[tauri::command]
pub(crate) async fn relay_community_agents(
    host: tauri::State<'_, IdentityHost>,
    fi: tauri::State<'_, FederatedIdentity>,
    community: String,
    viewer: String,
    after: Option<String>,
) -> Result<Option<RelayResponse>> {
    read(
        host.inner(),
        fi.inner(),
        &community,
        &viewer,
        after.as_deref(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::federated_identity::testing::{community, reply};
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use serde_json::json;

    #[test]
    fn directory_ipc_is_available_only_to_the_main_webview() {
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};

        let app = mock_builder()
            .manage(IdentityHost::fixture())
            .manage(FederatedIdentity::new().unwrap())
            .invoke_handler(crate::commands())
            .build(crate::app_context())
            .unwrap();
        let refusal = |label| {
            let view = tauri::WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .unwrap();
            get_ipc_response(
                &view,
                tauri::webview::InvokeRequest {
                    cmd: "relay_community_agents".into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: view.url().unwrap(),
                    body: tauri::ipc::InvokeBody::Json(json!({
                        "community": "https://relay.example", "viewer": "invalid"
                    })),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.into(),
                },
            )
            .unwrap_err()
            .to_string()
        };

        assert!(refusal("main").contains("Invalid community agent directory request"));
        let denied = refusal("huddle");
        assert!(denied.contains("not allowed"), "{denied}");
    }

    #[tokio::test]
    async fn directory_uses_advertised_capability_and_signs_the_exact_scoped_url() {
        for version in [1, 2] {
            read_directory_at_version(version).await;
        }
    }

    async fn read_directory_at_version(version: u64) {
        let community = community(true).await;
        let viewer = community.host.viewer().await.unwrap();
        let other_viewer = "34".repeat(32);
        let address = community.origin.as_str();
        let cursor = "ab".repeat(32);
        let discovery = |version, base_path| {
            json!({
                "buzz_v1": {
                    "version": version,
                    "base_path": base_path,
                    "retention_seconds": 2_592_000,
                    "max_intents": 100,
                    "eligible_kinds": [9, 40002, 45001, 45003]
                }
            })
            .to_string()
        };
        let server = community.serve(vec![
            reply("200 OK", "{}"),
            reply("200 OK", &discovery(3, "/buzz/v1")),
            reply("200 OK", &discovery(version, "/different")),
            reply("200 OK", &discovery(version, "/buzz/v1")),
            reply("200 OK", r#"{"agents":[],"next_cursor":null}"#),
            reply("403 Forbidden", "authorization denied\n"),
            reply("403 Forbidden", "evidence rejected\n"),
        ]);
        let read_as = |viewer, after| read(&community.host, &community.fi, address, viewer, after);
        for unadvertised in ["missing capability", "unknown version", "wrong base path"] {
            assert!(
                read_as(&viewer, None).await.unwrap().is_none(),
                "{unadvertised}"
            );
        }
        assert_eq!(read_as(&viewer, None).await.unwrap().unwrap().status, 200);
        assert!(read_as(&other_viewer, Some(&cursor)).await.is_err());
        assert!(read_as(&viewer, Some("key&unsafe")).await.is_err());
        let mut refusals = super::super::refusals().subscribe();
        for _ in 0..2 {
            assert_eq!(
                read_as(&viewer, Some(&cursor))
                    .await
                    .unwrap()
                    .unwrap()
                    .status,
                403
            );
        }
        let mut observed = Vec::new();
        while let Ok(event) = refusals.try_recv() {
            if event.community == community.origin.origin().ascii_serialization() {
                observed.push(event.refusal);
            }
        }
        assert_eq!(observed, ["sign-in"]);

        let heads = server.heads().await;
        assert!(heads[..4].iter().all(|head| head.starts_with("GET / ")));
        assert!(heads[..4]
            .iter()
            .all(|head| !head.lines().any(|line| line.starts_with("authorization:"))));
        let with_cursor = format!("/buzz/v1/community/agents?after={cursor}");
        let mut event_ids = Vec::new();
        for (head, path) in
            heads[4..]
                .iter()
                .zip(["/buzz/v1/community/agents", &with_cursor, &with_cursor])
        {
            assert!(head.starts_with(&format!("GET {path} ")), "{head}");
            community.assert_carried(head);
            let encoded = head
                .lines()
                .find_map(|line| line.strip_prefix("authorization: Nostr "))
                .expect("directory read needs a signed proof");
            let event: serde_json::Value =
                serde_json::from_slice(&STANDARD.decode(encoded).unwrap()).unwrap();
            super::super::verify_signature(&event).unwrap();
            assert_eq!(event["pubkey"], viewer);
            assert_eq!(
                event["tags"][0],
                json!(["u", community.origin.join(path).unwrap().as_str()])
            );
            assert_eq!(event["tags"][1], json!(["method", "GET"]));
            event_ids.push(event["id"].clone());
        }
        assert_ne!(event_ids[0], event_ids[1]);
    }
}
