//! Native webhook gateway client for plugins granted `host.webhookGateway`.
//! The plugin names a community and, for a write, an integration ID and JSON
//! body. This module reads the gateway origin from that community's relay
//! info, builds the integration URL itself, connects only to
//! vetted addresses and signs NIP-98 as the signed-in identity over the exact
//! bytes it sends.

#[cfg(test)]
mod tests;

use crate::identity::IdentityHost;
use crate::relay_admin::{
    intercepted,
    net::{admin_origin, Net},
    read_capped,
    route::{uuid, ERROR_CAP},
    sign_nip98, Read,
};
use crate::{with_manager, PluginManager};
use serde::Serialize;
use serde_json::Value;
use url::Url;

const SUCCESS_CAP: usize = 64 * 1024;
const BODY_MAX: usize = 64 * 1024;
const TEXT_MAX: usize = 128;
const REVISION_MAX: u64 = (1 << 53) - 1;

/// What the plugin sees on failure: the gateway's status and `error` code when
/// it answered, neither when the request never got that far. `current` is the
/// gateway's revision when it reports one, as with `stale_revision`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Failure {
    status: Option<u16>,
    code: Option<String>,
    current: Option<u64>,
    message: String,
}

impl Failure {
    fn local(message: impl Into<String>) -> Self {
        Self {
            status: None,
            code: None,
            current: None,
            message: message.into(),
        }
    }
}

fn gateway(info: &Value) -> Option<Url> {
    admin_origin(info.get("webhook_gateway_api")?.as_str()?).ok()
}

struct Request {
    method: reqwest::Method,
    path: String,
    body: Vec<u8>,
}

#[derive(Debug)]
struct Built {
    url: Url,
    body: Vec<u8>,
}

impl Request {
    fn create_integration(body: &Value) -> Result<Self, String> {
        Self::json(reqwest::Method::POST, "/v1/integrations".into(), body)
    }

    fn put_integration(id: &str, body: &Value) -> Result<Self, String> {
        Self::json(
            reqwest::Method::PUT,
            format!("/v1/integrations/{}", uuid(id)?),
            body,
        )
    }

    fn put_integration_secret(id: &str, body: &Value) -> Result<Self, String> {
        Self::json(
            reqwest::Method::PUT,
            format!("/v1/integrations/{}/secret", uuid(id)?),
            body,
        )
    }

    fn json(method: reqwest::Method, path: String, body: &Value) -> Result<Self, String> {
        if !body.is_object() {
            return Err("Expected a JSON object".into());
        }
        let body = serde_json::to_vec(body).map_err(|_| "Could not encode the request")?;
        if body.len() > BODY_MAX {
            return Err("The request is too large".into());
        }
        Ok(Self { method, path, body })
    }

    fn list_integrations(after: Option<&str>) -> Result<Self, String> {
        let path = match after {
            Some(after) => format!("/v1/integrations?after={}", uuid(after)?),
            None => "/v1/integrations".into(),
        };
        Ok(Self {
            method: reqwest::Method::GET,
            path,
            body: Vec::new(),
        })
    }

    fn delete_integration(id: &str) -> Result<Self, String> {
        Ok(Self {
            method: reqwest::Method::POST,
            path: format!("/v1/integrations/{}/delete", uuid(id)?),
            body: Vec::new(),
        })
    }

    fn build(&self, origin: &Url) -> Result<Built, String> {
        let url = origin
            .join(&self.path)
            .map_err(|_| "Invalid gateway path")?;
        Ok(Built {
            url,
            body: self.body.clone(),
        })
    }
}

async fn granted(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
) -> Result<(), Failure> {
    let granted = with_manager(manager, move |manager| {
        Ok(manager.host_grants(&id, &revision)?.webhook_gateway)
    })
    .await
    .map_err(|_| Failure::local("The webhook gateway is unavailable"))?;
    if granted {
        Ok(())
    } else {
        Err(Failure::local("The webhook gateway is not declared"))
    }
}

async fn discovered(relay: &str) -> Result<Option<Url>, Failure> {
    let info = crate::relay::relay_info(relay)
        .await
        .map_err(Failure::local)?;
    Ok(gateway(&info))
}

#[tauri::command]
pub(crate) async fn webhook_gateway_discover(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    relay: String,
) -> Result<Option<String>, Failure> {
    granted(manager, id, revision).await?;
    let gateway = discovered(&relay).await?;
    Ok(gateway.map(|origin| origin.origin().ascii_serialization()))
}

#[tauri::command]
pub(crate) async fn webhook_gateway_create_integration(
    manager: tauri::State<'_, PluginManager>,
    host: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    relay: String,
    body: Value,
) -> Result<Value, Failure> {
    granted(manager, id, revision).await?;
    let request = Request::create_integration(&body).map_err(Failure::local)?;
    call(host.inner(), &relay, &request).await
}

#[tauri::command]
pub(crate) async fn webhook_gateway_put_integration(
    manager: tauri::State<'_, PluginManager>,
    host: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    relay: String,
    integration_id: String,
    body: Value,
) -> Result<Value, Failure> {
    granted(manager, id, revision).await?;
    let request = Request::put_integration(&integration_id, &body).map_err(Failure::local)?;
    call(host.inner(), &relay, &request).await
}

#[tauri::command]
pub(crate) async fn webhook_gateway_put_integration_secret(
    manager: tauri::State<'_, PluginManager>,
    host: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    relay: String,
    integration_id: String,
    body: Value,
) -> Result<Value, Failure> {
    granted(manager, id, revision).await?;
    let request =
        Request::put_integration_secret(&integration_id, &body).map_err(Failure::local)?;
    call(host.inner(), &relay, &request).await
}

#[tauri::command]
pub(crate) async fn webhook_gateway_list_integrations(
    manager: tauri::State<'_, PluginManager>,
    host: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    relay: String,
    after: Option<String>,
) -> Result<Value, Failure> {
    granted(manager, id, revision).await?;
    let request = Request::list_integrations(after.as_deref()).map_err(Failure::local)?;
    call(host.inner(), &relay, &request).await
}

#[tauri::command]
pub(crate) async fn webhook_gateway_delete_integration(
    manager: tauri::State<'_, PluginManager>,
    host: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    relay: String,
    integration_id: String,
) -> Result<Value, Failure> {
    granted(manager, id, revision).await?;
    let request = Request::delete_integration(&integration_id).map_err(Failure::local)?;
    call(host.inner(), &relay, &request).await
}

async fn call(host: &IdentityHost, relay: &str, request: &Request) -> Result<Value, Failure> {
    let origin = discovered(relay)
        .await?
        .ok_or_else(|| Failure::local("This community has no webhook gateway"))?;
    execute(&Net::system(), host, &origin, request).await
}

async fn execute(
    net: &Net,
    host: &IdentityHost,
    origin: &Url,
    request: &Request,
) -> Result<Value, Failure> {
    let built = request.build(origin).map_err(Failure::local)?;
    let client = net.client(origin).await.map_err(|_| {
        Failure::local("The webhook gateway could not be reached at a public address")
    })?;
    let signer = host.viewer().await.map_err(Failure::local)?;
    let auth = sign_nip98(
        host,
        &signer,
        request.method.as_str(),
        &built.url,
        &built.body,
    )
    .await
    .map_err(Failure::local)?;
    let response = client
        .request(request.method.clone(), built.url)
        .header("Authorization", auth)
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .body(built.body)
        .send()
        .await
        .map_err(|_| Failure::local("The webhook gateway request could not be confirmed"))?;
    classify(response).await
}

async fn classify(mut response: reqwest::Response) -> Result<Value, Failure> {
    let status = response.status().as_u16();
    let failure = |code: Option<String>, message: &str| Failure {
        status: Some(status),
        code,
        current: None,
        message: message.into(),
    };
    if intercepted(&response) {
        return Err(failure(
            None,
            "A sign-in page or proxy answered instead of the webhook gateway",
        ));
    }
    let success = response.status().is_success();
    let cap = if success { SUCCESS_CAP } else { ERROR_CAP };
    let body = match read_capped(&mut response, cap).await {
        Read::Complete(body) => body,
        Read::Interrupted => return Err(failure(None, "The webhook gateway response was cut off")),
        Read::Oversized => return Err(failure(None, "The webhook gateway response was too large")),
    };
    let value = serde_json::from_slice::<Value>(&body).ok();
    if !success {
        let code = value
            .as_ref()
            .and_then(|value| value.get("error")?.as_str())
            .filter(|code| code_shape(code))
            .map(str::to_owned);
        let current = value
            .as_ref()
            .and_then(|value| value.get("current")?.as_u64())
            .filter(|current| *current <= REVISION_MAX);
        return Err(Failure {
            current,
            ..failure(code, "The webhook gateway rejected the request")
        });
    }
    value
        .filter(Value::is_object)
        .ok_or_else(|| failure(None, "The webhook gateway returned an unexpected response"))
}

fn code_shape(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= TEXT_MAX
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}
