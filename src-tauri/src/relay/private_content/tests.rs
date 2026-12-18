use super::*;
use serde_json::json;
use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};

const CHANNEL: &str = "9b353519-f4fe-4757-aef4-bec6cc0ae54c";
const ID: &str = "04737c81-e5e8-4412-bb47-f446813cfeba";
const TYPE: &str = "example.saved_filter-v1";
const COMMUNITY: &str = "https://relay.example.org";

fn device(host: IdentityHost) -> impl Fn(&str, Value) -> std::result::Result<Value, Value> {
    let app = mock_builder()
        .manage(host)
        .invoke_handler(crate::commands())
        .build(crate::app_context())
        .unwrap();
    let view = tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default())
        .build()
        .unwrap();
    move |cmd, body| {
        get_ipc_response(
            &view,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: view.url().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize().unwrap())
    }
}

fn scope() -> Value {
    json!({
        "viewer": IdentityHost::fixture().current_viewer().unwrap().unwrap(),
        "community": COMMUNITY, "plugin": "example.search",
        "collection": "filters", "type": TYPE
    })
}

fn seal(content: &str, prev: Value) -> Value {
    json!({"scope": scope(), "operation": {
        "action": "seal", "channelId": CHANNEL, "id": ID, "prev": prev, "content": content
    }})
}

fn snapshot(ciphertext: &Value) -> Value {
    json!({"community": COMMUNITY, "event": {
        "kind": 45010, "created_at": 1700000000, "content": ciphertext,
        "tags": [["ar","1"],["h",CHANNEL],["d",ID],["type",TYPE],
                 ["title","Private configuration"],["op","create"]]
    }})
}

fn read(event: &Value) -> Value {
    json!({"scope": scope(), "operation": {"action": "read", "event": event}})
}

const CODEC: &str = "relay_private_artifact_content";

#[test]
fn signed_revisions_open_on_another_device_with_the_same_identity() {
    let first = device(IdentityHost::fixture());
    let second = device(IdentityHost::fixture());
    let content = "private search terms\n\"🚀\"";
    let encrypted = first(CODEC, seal(content, Value::Null)).unwrap();
    assert_ne!(first(CODEC, seal(content, Value::Null)).unwrap(), encrypted);
    let created = first("relay_sign", snapshot(&encrypted)).unwrap();
    for hidden in [
        content,
        "private search terms",
        "example.search",
        "filters",
        COMMUNITY,
    ] {
        assert!(!created.to_string().contains(hidden));
    }
    assert_eq!(second(CODEC, read(&created)).unwrap(), content);
    let large = "🚀".repeat(MAX_CONTENT / 4);
    let prev = created["id"].clone();
    let mut update = snapshot(&second(CODEC, seal(&large, prev.clone())).unwrap());
    let tags = update["event"]["tags"].as_array_mut().unwrap();
    tags[5][1] = json!("update");
    tags.push(json!(["prev", prev]));
    tags.reverse();
    let updated = second("relay_sign", update.clone()).unwrap();
    assert_eq!(first(CODEC, read(&updated)).unwrap(), large);
    update["event"]["tags"][0][1] = json!("a".repeat(64));
    let replay = second("relay_sign", update).unwrap();
    assert_eq!(first(CODEC, read(&replay)), Err(json!(INVALID)));
    assert_eq!(
        second(CODEC, seal(&(large + "a"), prev)),
        Err(json!(INVALID))
    );
}

#[test]
fn rejects_foreign_ciphertext_invalid_signatures_and_resigned_replays() {
    let call = device(IdentityHost::fixture());
    let encrypted = call(CODEC, seal("private", Value::Null)).unwrap();
    let created = call("relay_sign", snapshot(&encrypted)).unwrap();
    // A different signer can copy the receiver's ciphertext verbatim.
    use nostr::event::{EventBuilder, FinalizeEvent as _, Kind, Tag};
    let other = Keys::generate();
    let forged = EventBuilder::new(Kind::Custom(45010), encrypted.as_str().unwrap())
        .tags(serde_json::from_value::<Vec<Tag>>(created["tags"].clone()).unwrap())
        .finalize(&other)
        .unwrap();
    assert_eq!(call(CODEC, read(&json!(forged))), Err(json!(INVALID)));
    let mut stale = seal("private", Value::Null);
    stale["scope"]["viewer"] = json!(other.public_key().to_hex());
    assert_eq!(call(CODEC, stale), Err(json!(INVALID)));
    let mut altered = created.clone();
    altered["created_at"] = json!(1700000001);
    assert_eq!(call(CODEC, read(&altered)), Err(json!(INVALID)));
    for (key, value) in [
        ("viewer", "c".repeat(64)),
        ("plugin", "example.notes".into()),
        ("collection", "other".into()),
        ("community", "https://other.example.org".into()),
    ] {
        let mut request = read(&created);
        request["scope"][key] = json!(value);
        assert_eq!(call(CODEC, request), Err(json!(INVALID)));
    }
    let signed_out = device(IdentityHost::fixture_without_key(false));
    assert_eq!(signed_out(CODEC, read(&created)), Err(json!(INVALID)));
    let secret = SecretKey::from_slice(&[1; 32]).unwrap();
    let public = Keys::new(secret.clone()).public_key();
    let foreign = nip44::encrypt(
        &secret,
        &public,
        "another private format",
        nip44::Version::V2,
    )
    .unwrap();
    let mut damaged = encrypted.as_str().unwrap().to_owned().into_bytes();
    damaged[50] = if damaged[50] == b'A' { b'B' } else { b'A' };
    for content in [
        "plaintext".into(),
        foreign,
        String::from_utf8(damaged).unwrap(),
        "A".repeat(MAX_CIPHERTEXT + 1),
    ] {
        let signed = call("relay_sign", snapshot(&json!(content))).unwrap();
        assert_eq!(call(CODEC, read(&signed)), Err(json!(INVALID)));
    }
    for (position, tag) in [
        (0, json!(["ar", "2"])),
        (1, json!(["h", ID])),
        (2, json!(["d", CHANNEL])),
        (3, json!(["type", "example.notes"])),
        (4, json!(["title", "private"])),
        (5, json!(["op", "update"])),
        (6, json!(["prev", "a".repeat(64)])),
        (6, json!(["d", ID])),
        (6, json!(["preview", "private"])),
    ] {
        let mut request = snapshot(&encrypted);
        let tags = request["event"]["tags"].as_array_mut().unwrap();
        if position == tags.len() {
            tags.push(tag);
        } else {
            tags[position] = tag;
        }
        let event = call("relay_sign", request).unwrap();
        let mut replay = read(&event);
        replay["scope"]["type"] = event["tags"][3][1].clone();
        assert_eq!(call(CODEC, replay), Err(json!(INVALID)));
    }
}

#[test]
fn seal_requires_publishable_coordinates() {
    let call = device(IdentityHost::fixture());
    let mut request = seal("private", Value::Null);
    request["scope"]["type"] = json!(format!("a.{}", "x".repeat(126)));
    assert!(call(CODEC, request.clone()).is_ok());
    for name in [
        "single",
        "a..b",
        "a.C",
        "a.1",
        &format!("a.{}", "x".repeat(127)),
    ] {
        request["scope"]["type"] = json!(name);
        assert_eq!(call(CODEC, request.clone()), Err(json!(INVALID)));
    }
    for (key, value) in [
        ("id", ID.to_uppercase()),
        ("channelId", uuid::Uuid::nil().to_string()),
        ("prev", "F".repeat(64)),
    ] {
        let mut request = seal("private", Value::Null);
        request["operation"][key] = json!(value);
        assert_eq!(call(CODEC, request), Err(json!(INVALID)));
    }
}

#[test]
fn reads_an_existing_v1_snapshot_from_nostr_tools() {
    // Stable cross-release fixture. NIP-44 v2 with the fixture identity,
    // nonce [3; 32], the create coordinates above and content "saved query".
    let ciphertext = concat!(
        "AgMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMD82ylEvOGi/nyLexqkzsSDiopwU9oKUa2fOwv",
        "CjX1/8oBavQsQv2OAzkfpvHYQN/8JGox3S1t36CIJkczCFQjF/1LFiB0WCSkmdftnMVdxotuOWBmj24L",
        "NCSdisSzw8e6XkhEUaA19K+KBRyStARrNO+3NANI/c453rwJFY8Y+gUz+4jCZGl2OKuk+FGxkgapGrEL",
        "K4HlMABYd8dBtbB4AK505xpdSO22OlTDSU9GmfirFeQltlLjZPYjsHxy5Kjq71ymyobjHb3dvWlSG2/L",
        "s4UMgO3jtYIDGZI8Cks7dppJpAwkGt5oOZOnwh9PeYJicSv08uMjSMzV0hsPEx8b5+vDyWrJXgxhNJ5K",
        "jz9TZLzM49gOd3bONhp79LR7hjJeRxHLn3FExC444w6UXOttUJQih2j5wj3aW4TP6PE1oqj6xbUyTspe",
        "Ajhbz3aP7z9tJFHM5ZO2yTPDRMUylSQNQziD",
    );
    let call = device(IdentityHost::fixture());
    let event = call("relay_sign", snapshot(&json!(ciphertext))).unwrap();
    assert_eq!(call(CODEC, read(&event)).unwrap(), "saved query");
}
