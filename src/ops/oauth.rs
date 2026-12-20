//! Administrator-initiated OAuth authorization-code flow. Only the one-time
//! state is looked up by the public callback; every destination comes from the
//! admin-confirmed configuration, never from the callback.
use super::*;
use accounts::Account;
use axum::extract::Query;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/oauth/start", post(start))
        .route("/oauth/complete", post(complete))
        .route("/oauth/status", get(status))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    upstream_id: i64,
    base_url: String,
    label: String,
    provider: String,
    client_id: String,
    client_secret: Option<String>,
    authorize_url: String,
    token_url: String,
    redirect_uri: String,
    #[serde(default)]
    scope: String,
    #[serde(default)]
    client_auth: ClientAuth,
    access_type: Option<String>,
    prompt: Option<String>,
    confirm: bool,
}

#[derive(Serialize, Deserialize)]
struct Pending {
    init: Start,
    verifier: String,
}

#[derive(Default, Serialize, Deserialize, Copy, Clone)]
#[serde(rename_all = "snake_case")]
enum ClientAuth {
    #[default]
    Body,
    Basic,
}

#[derive(Serialize, Deserialize)]
struct Renewal {
    #[serde(default)]
    client_auth: ClientAuth,
    #[serde(default)]
    current_hash: Option<[u8; 32]>,
    token_url: String,
    client_id: String,
    client_secret: Option<String>,
    refresh_token: Option<String>,
}

fn validate(c: &Start) -> Result<Url, ApiError> {
    confirm(c.confirm)?;
    label(&c.label)?;
    let auth = https(&c.authorize_url)?;
    let token_endpoint = https(&c.token_url)?;
    let rejected = || ApiError::bad("Invalid OAuth client or loopback callback");
    let redirect = Url::parse(&c.redirect_uri).map_err(|_| rejected())?;
    if !matches!(
        c.provider.as_str(),
        "codex" | "claude" | "gemini_cli" | "antigravity"
    ) || !token(&c.client_id)
        || c.client_id.len() > 512
        || c.client_secret.as_ref().is_some_and(|v| {
            !token(v)
                || c.label.contains(v)
                || c.authorize_url.contains(v)
                || c.scope.contains(v)
                || c.client_id.contains(v)
        })
        || (matches!(c.client_auth, ClientAuth::Basic) && c.client_secret.is_none())
        || c.access_type
            .as_deref()
            .is_some_and(|v| !matches!(v, "online" | "offline"))
        || c.prompt
            .as_deref()
            .is_some_and(|v| !matches!(v, "consent" | "select_account" | "login"))
        || auth.query().is_some()
        || token_endpoint.query().is_some()
        || c.scope.len() > 2048
        || c.scope.chars().any(char::is_control)
        || redirect.scheme() != "http"
        || redirect.host_str() != Some("127.0.0.1")
        || redirect.path() != "/oauth/callback"
        || redirect.query().is_some()
        || redirect.fragment().is_some()
        || redirect.port().is_none_or(|port| port == 0)
        || !redirect.username().is_empty()
        || redirect.password().is_some()
        || redirect.as_str() != c.redirect_uri
    {
        return Err(rejected());
    }
    Ok(auth)
}

async fn start(State(s): State<AppState>, input: Input<Start>) -> Reply {
    let c = parse(input)?;
    let mut target = validate(&c)?;
    site(&s, c.upstream_id, &c.base_url).await?;
    let state = secrets::new_token("");
    let verifier = secrets::new_token("");
    let challenge = B64.encode(secrets::hash(&verifier));
    {
        let mut q = target.query_pairs_mut();
        q.append_pair("response_type", "code")
            .append_pair("client_id", &c.client_id)
            .append_pair("redirect_uri", &c.redirect_uri)
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        if let Some(value) = &c.access_type {
            q.append_pair("access_type", value);
        }
        if let Some(value) = &c.prompt {
            q.append_pair("prompt", value);
        }
        if !c.scope.is_empty() {
            q.append_pair("scope", &c.scope);
        }
    }
    let pending = Pending { init: c, verifier };
    let cipher = seal(&s, &pending, &format!("ops:pkce:{state}"))?;
    let c = &pending.init;
    let expires = now() + 600;
    let mut tx = crate::db::write(&s.db).await?;
    let used: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT id FROM ops_accounts WHERE upstream_id=$1 AND label=$2)",
    )
    .bind(c.upstream_id)
    .bind(&c.label)
    .fetch_one(&mut *tx)
    .await?;
    if used {
        return Err(ApiError::conflict("Account label already exists"));
    }
    sqlx::query("DELETE FROM ops_sessions WHERE expires_at<=$1 OR (upstream_id=$2 AND label=$3)")
        .bind(now())
        .bind(c.upstream_id)
        .bind(&c.label)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO ops_sessions(state_hash,upstream_id,base_url,provider,label,config,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)")
        .bind(secrets::hash(&state).as_slice()).bind(c.upstream_id).bind(&c.base_url)
        .bind(&c.provider).bind(&c.label).bind(cipher).bind(expires).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(
        json!({"authorization_url":target.as_str(),"state":state,"expires_at":expires}),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manual {
    state: String,
    code: String,
    confirm: bool,
}

async fn complete(State(s): State<AppState>, input: Input<Manual>) -> Reply {
    let body = parse(input)?;
    confirm(body.confirm)?;
    exchange(&s, &body.state, &body.code).await
}

#[derive(Deserialize)]
pub(super) struct Callback {
    state: String,
    code: Option<String>,
    error: Option<String>,
}

pub(super) async fn callback(
    State(s): State<AppState>,
    input: Result<Query<Callback>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let ok = match input {
        Ok(Query(Callback {
            state,
            code: Some(code),
            error: None,
        })) => exchange(&s, &state, &code).await.is_ok(),
        Ok(Query(Callback {
            state,
            error: Some(_),
            ..
        })) => {
            let _ = sqlx::query("DELETE FROM ops_sessions WHERE state_hash=$1")
                .bind(secrets::hash(&state).as_slice())
                .execute(&s.db)
                .await;
            false
        }
        _ => false,
    };
    let (status, text) = if ok {
        (StatusCode::OK, "授权完成，可以关闭此页。")
    } else {
        (
            StatusCode::BAD_REQUEST,
            "授权未完成或已失效，请返回管理台重新授权。",
        )
    };
    (
        status,
        [
            (header::REFERRER_POLICY, "no-referrer"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; frame-ancestors 'none'",
            ),
        ],
        text,
    )
        .into_response()
}

#[derive(Deserialize)]
struct Grant {
    access_token: String,
    token_type: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    error: Option<Value>,
}

async fn grant(
    s: &AppState,
    client: &mut Renewal,
    params: Vec<(&str, &str)>,
) -> Result<(String, Option<i64>), ApiError> {
    https(&client.token_url)?;
    let mut form: Vec<(&str, &str)> = params;
    let req = s.http.post(&client.token_url);
    let req = match client.client_auth {
        ClientAuth::Body => {
            form.push(("client_id", &client.client_id));
            if let Some(secret) = &client.client_secret {
                form.push(("client_secret", secret));
            }
            req
        }
        ClientAuth::Basic => {
            let encode =
                |s: &str| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>();
            req.basic_auth(
                encode(&client.client_id),
                client.client_secret.as_deref().map(encode),
            )
        }
    };
    let response = document(req.form(&form)).await?;
    let bad = || ApiError::upstream("OAuth grant rejected or unsupported");
    let grant: Grant = serde_json::from_value(response).map_err(|_| bad())?;
    if grant.error.is_some()
        || !token(&grant.access_token)
        || grant.access_token.len() > 4096
        || grant
            .token_type
            .is_some_and(|kind| !kind.eq_ignore_ascii_case("bearer"))
        || grant.refresh_token.as_ref().is_some_and(|v| !token(v))
        || grant.expires_in.is_some_and(|v| v <= 0 || v > 315_360_000)
    {
        return Err(bad());
    }
    if grant.refresh_token.is_some() {
        client.refresh_token = grant.refresh_token;
    }
    Ok((grant.access_token, grant.expires_in.map(|v| now() + v)))
}

async fn exchange(s: &AppState, state: &str, code: &str) -> Reply {
    if !token(state) || state.len() != 43 || !token(code) || code.len() > 4096 {
        return Err(ApiError::bad("Invalid authorization callback"));
    }
    let config: Vec<u8> = sqlx::query_scalar(
        "DELETE FROM ops_sessions WHERE state_hash=$1 AND expires_at>$2 RETURNING config",
    )
    .bind(secrets::hash(state).as_slice())
    .bind(now())
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| ApiError::bad("Expired or consumed authorization"))?;
    let Pending { init: c, verifier }: Pending = open(s, &config, &format!("ops:pkce:{state}"))?;
    site(s, c.upstream_id, &c.base_url).await?;
    let mut client = Renewal {
        client_auth: c.client_auth,
        current_hash: None,
        token_url: c.token_url,
        client_id: c.client_id,
        client_secret: c.client_secret,
        refresh_token: None,
    };
    let (access, expires) = grant(
        s,
        &mut client,
        vec![
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &c.redirect_uri),
            ("code_verifier", &verifier),
        ],
    )
    .await?;
    let aad = accounts::binding(c.upstream_id, &c.base_url, &c.provider, &c.label, 0);
    client.current_hash = Some(secrets::hash(&access));
    let data = seal(s, &client, &aad)?;
    let id:i64=sqlx::query_scalar("INSERT INTO ops_accounts(upstream_id,base_url,label,provider,secret,enabled,expires_at,last_refresh)
        SELECT id,base_url,$1,$2,$3,FALSE,$4,$5 FROM upstreams WHERE id=$6 AND base_url=$7 RETURNING id")
        .bind(&c.label).bind(&c.provider).bind(data).bind(expires).bind(now())
        .bind(c.upstream_id).bind(&c.base_url).fetch_one(&s.db).await?;
    let label = format!("oauth-{}-{id}", c.provider);
    let credential =
        match crate::pool::add_credential(s, c.upstream_id, &label, &access, &c.base_url).await {
            Ok(cid) => cid,
            Err(err) => {
                sqlx::query("DELETE FROM ops_accounts WHERE id=$1")
                    .bind(id)
                    .execute(&s.db)
                    .await?;
                return Err(err);
            }
        };
    let result = sqlx::query("UPDATE ops_accounts SET credential_id=$1,enabled=TRUE WHERE id=$2")
        .bind(credential)
        .bind(id)
        .execute(&s.db)
        .await;
    if !result.is_ok_and(|v| v.rows_affected() == 1) {
        let _ = sqlx::query("DELETE FROM credentials WHERE id=$1 AND upstream_id=$2 AND label=$3")
            .bind(credential)
            .bind(c.upstream_id)
            .bind(label)
            .execute(&s.db)
            .await;
        return Err(ApiError::conflict("Account changed while connecting"));
    }
    Ok(Json(json!({"id":id,"credential_id":credential})))
}

pub(super) async fn refresh(s: &AppState, a: &Account) -> Reply {
    let credential = a
        .credential_id
        .ok_or_else(|| ApiError::bad("Missing OAuth credential"))?;
    let mut client: Renewal = open(s, &a.secret, &a.aad())?;
    let stored: Vec<u8> =
        sqlx::query_scalar("SELECT secret FROM credentials WHERE upstream_id=$1 AND id=$2")
            .bind(a.upstream_id)
            .bind(credential)
            .fetch_one(&s.db)
            .await?;
    let existing = s.vault.open(&stored, &a.base_url)?;
    if client
        .current_hash
        .is_some_and(|hash| hash != secrets::hash(&existing))
    {
        return Err(ApiError::conflict(
            "OAuth pool credential was manually replaced",
        ));
    }
    let refresh = client
        .refresh_token
        .clone()
        .ok_or_else(|| ApiError::bad("Reauthorization required"))?;
    let (access, expires) = grant(
        s,
        &mut client,
        vec![("grant_type", "refresh_token"), ("refresh_token", &refresh)],
    )
    .await?;
    // Store the rotated refresh grant first. A consumed one cannot be used again
    // even when replacing the inference credential fails.
    let updated = seal(s, &client, &a.aad())?;
    let result = sqlx::query(
        "UPDATE ops_accounts SET secret=$1 WHERE id=$2 AND credential_id=$3 AND secret=$4",
    )
    .bind(updated)
    .bind(a.id)
    .bind(credential)
    .bind(&a.secret)
    .execute(&s.db)
    .await?;
    if result.rows_affected() != 1 {
        return Err(ApiError::conflict("OAuth account changed"));
    }
    crate::pool::rotate_credential(s, a.upstream_id, credential, &access, &a.base_url).await?;
    client.current_hash = Some(secrets::hash(&access));
    let synced = seal(s, &client, &a.aad())?;
    sqlx::query("UPDATE ops_accounts SET secret=$1,expires_at=$2 WHERE id=$3")
        .bind(synced)
        .bind(expires)
        .bind(a.id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({"ok":true,"expires_at":expires})))
}

async fn status(State(s): State<AppState>) -> Reply {
    let rows=sqlx::query_as::<_,(i64,String,i64,String,bool,Option<i64>,Option<i64>,Option<String>,Option<i64>)>(
        "SELECT id,provider,upstream_id,label,enabled,expires_at,last_refresh,last_error,credential_id FROM ops_accounts
        WHERE provider IN ('codex','claude','gemini_cli','antigravity') ORDER BY id").fetch_all(&s.db).await?;
    let data=rows.into_iter().map(|(id,provider,upstream_id,label,enabled,expires_at,last_refresh,last_error,credential_id)|
        json!({"id":id,"provider":provider,"upstream_id":upstream_id,"label":label,"enabled":enabled,"expires_at":expires_at,"last_refresh":last_refresh,"last_error":last_error,"credential_id":credential_id})).collect::<Vec<_>>();
    let sessions = sqlx::query_as::<_, (String, String, i64, i64)>(
        "SELECT provider,label,upstream_id,expires_at FROM ops_sessions WHERE expires_at>$1",
    )
    .bind(now())
    .fetch_all(&s.db)
    .await?;
    let pending=sessions.into_iter().map(|(provider,label,upstream_id,expires_at)|
        json!({"provider":provider,"label":label,"upstream_id":upstream_id,"expires_at":expires_at})).collect::<Vec<_>>();
    Ok(Json(json!({"data":data,"pending":pending})))
}
