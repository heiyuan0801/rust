//! Isolated test gateways. Never read a real gateway home or contact a provider.
use super::*;
use axum::http::{HeaderMap, StatusCode};
use reqwest::Method;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokio::{net::TcpListener, task::JoinHandle};

const PANEL: &str = "panel-development-001";
const PRIMARY: &str = "sk-prima0123456789";
const TOKEN: &str = "temporary-test-admin";
struct TestApp {
    home: tempfile::TempDir,
    state: AppState,
    url: String,
    srv: JoinHandle<()>,
    writer: JoinHandle<()>,
}
impl Drop for TestApp {
    fn drop(&mut self) {
        self.srv.abort();
        self.writer.abort();
    }
}
async fn serve(app: Router) -> (String, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    (
        url,
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }),
    )
}
impl TestApp {
    async fn new(master: Option<&AppState>) -> Self {
        let home = tempfile::tempdir().unwrap();
        let (mut state, writer) = crate::initialize(home.path()).await.unwrap();
        state.admin_hash = secrets::hash(TOKEN);
        if let Some(s) = master {
            state.vault = s.vault.clone();
        }
        let (url, srv) = serve(crate::router(state.clone())).await;
        Self {
            home,
            state,
            url,
            srv,
            writer,
        }
    }
    async fn seed(&self, base: &str) {
        let cipher = self.state.vault.seal(PRIMARY, base).unwrap();
        sqlx::query("INSERT INTO upstreams(id,name,base_url,secret,key_hint,models,billing_provider) VALUES(1,'local',?,?,'****6789','[\"test\"]','newapi')")
            .bind(base).bind(cipher).execute(&self.state.db).await.unwrap();
        sqlx::query("INSERT INTO groups(id,name) VALUES(1,'group one')")
            .execute(&self.state.db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO upstream_groups(upstream_id,group_id) VALUES (1,1)")
            .execute(&self.state.db)
            .await
            .unwrap();
    }
    async fn request(&self, method: Method, path: &str, body: Value) -> (u16, Value) {
        let req = self
            .state
            .http
            .request(method, format!("{}/admin/ops{path}", self.url))
            .bearer_auth(TOKEN);
        let req = if body.is_null() { req } else { req.json(&body) };
        let res = req.send().await.unwrap();
        let code = res.status().as_u16();
        let text = res.text().await.unwrap();
        assert!(
            !text.contains(PANEL) && !text.contains(PRIMARY),
            "leaked secret"
        );
        (
            code,
            serde_json::from_str(&text)
                .unwrap_or_else(|_| panic!("Non-JSON response on {path} ({code})")),
        )
    }
    async fn get(&self, path: &str) -> Value {
        let (code, v) = self.request(Method::GET, path, Value::Null).await;
        assert_eq!(code, 200, "{path}: {v}");
        v
    }
    async fn post(&self, path: &str, value: Value) -> Value {
        let (code, v) = self.request(Method::POST, path, value).await;
        assert_eq!(code, 200, "{path}: {v}");
        v
    }
}
fn confirmed() -> Value {
    json!({"confirm":true})
}
fn action(base: &str) -> Value {
    json!({"confirm":true,"base_url":base})
}
fn account(base: &str) -> Value {
    json!({"confirm":true,"upstream_id":1,"base_url":base,"provider":"newapi","label":"panel A",
        "user_id":42,"access_token":PANEL,"enabled":true,"auto_sync":true,"auto_checkin":true,"auto_notice":true})
}
fn panel(data: Value) -> Json<Value> {
    Json(json!({"success":true,"data":data}))
}

#[tokio::test]
async fn panel_key_sync_rotates_only_owned_keys_and_deduplicates_daily_work() {
    let checkins = Arc::new(AtomicUsize::new(0));
    let performed = checkins.clone();
    let key = Arc::new(Mutex::new("first-panel-key"));
    let key2 = key.clone();
    let fake = Router::new()
        .route(
            "/prefix/api/user/self",
            get(|h: HeaderMap| async move {
                assert_eq!(h["authorization"], format!("Bearer {PANEL}"));
                assert_eq!(h["new-api-user"], "42");
                panel(json!({"id":42,"quota":32}))
            }),
        )
        .route(
            "/prefix/api/token/",
            get(move || async move {
                panel(json!({"items":[
                    {"id":1,"key":PRIMARY},{"id":2,"key":*key2.lock().unwrap(),"status":1},
                    {"id":3,"key":"sk-test-masked****"},{"id":4,"key":"disabled-secret","status":2}
                ]}))
            }),
        )
        .route(
            "/prefix/api/user/checkin",
            post(move || async move {
                performed.fetch_add(1, Ordering::SeqCst);
                panel(json!({"reward":"15 积分"}))
            }),
        )
        .route(
            "/prefix/api/notice",
            get(|h: HeaderMap| async move {
                assert!(!h.contains_key("authorization"));
                panel(json!("test notice"))
            }),
        );
    let (root, srv) = serve(fake).await;
    let base = format!("{root}/prefix/v1");
    let app = TestApp::new(None).await;
    app.seed(&base).await;
    app.post("/accounts", account(&base)).await;
    let a = app.get("/accounts").await;
    assert_eq!(a["data"][0]["auto_checkin"], true);
    assert!(a["data"][0].get("secret").is_none());
    let first = app.post("/accounts/1/sync", action(&base)).await;
    assert_eq!(first["added"], 1);
    assert_eq!(first["skipped"], 3);
    assert_eq!(first["balance"], 32.);
    let tokens = app.get("/accounts/1/tokens").await;
    assert_eq!(tokens["data"][1]["credential_id"], 1);
    assert_eq!(tokens["data"][2]["status"], "masked");
    assert_eq!(tokens["data"][3]["status"], "inactive");
    assert!(!tokens.to_string().contains("first-panel-key"));
    sqlx::query("UPDATE credentials SET enabled=0")
        .execute(&app.state.db)
        .await
        .unwrap();
    *key.lock().unwrap() = "second-panel-key";
    let next = app.post("/accounts/1/sync", action(&base)).await;
    assert_eq!(next["rotated"], 1);
    let (enabled, blob): (bool, Vec<u8>) = sqlx::query_as("SELECT enabled,secret FROM credentials")
        .fetch_one(&app.state.db)
        .await
        .unwrap();
    assert!(!enabled);
    assert_eq!(
        app.state.vault.open(&blob, &base).unwrap(),
        "sk-second-panel-key"
    );
    accounts::scheduled(&app.state).await.unwrap();
    let result = app.post("/accounts/1/checkin", action(&base)).await;
    assert_eq!(result["status"], "success");
    assert_eq!(result["reward"], 15.);
    assert_eq!(result["unit"], "POINTS");
    assert_eq!(checkins.load(Ordering::SeqCst), 1);
    assert_eq!(app.get("/summary").await["checkins"], 1);
    assert_eq!(
        app.get("/checkins").await["data"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        app.post("/accounts/1/notices", action(&base)).await["added"],
        0
    );
    assert_eq!(
        app.get("/notices").await["data"][0]["content"],
        "test notice"
    );
    app.post("/notices/1/read", Value::Null).await;
    assert!(app.get("/notices").await["data"][0]["read_at"].is_number());
    sqlx::query("UPDATE upstreams SET base_url='https://changed.invalid/v1'")
        .execute(&app.state.db)
        .await
        .unwrap();
    assert_eq!(
        app.request(Method::POST, "/accounts/1/sync", action(&base))
            .await
            .0,
        409
    );
    srv.abort();
}

#[tokio::test]
async fn temporary_group_lookup_validates_token_and_never_writes_prices() {
    let fake = Router::new()
        .route(
            "/api/log/token",
            get(|h: HeaderMap| async move {
                assert_eq!(h["authorization"], format!("Bearer {PRIMARY}"));
                panel(json!([{"type":2,"token_id":4,"created_at":7}]))
            }),
        )
        .route(
            "/api/token/4",
            get(|h: HeaderMap| async move {
                assert_eq!(h["authorization"], format!("Bearer {PANEL}"));
                panel(json!({"id":4,"user_id":42,"key":"prim**********6789","group":"blue"}))
            }),
        )
        .route(
            "/api/user/self/groups",
            get(|| async { panel(json!({"blue":{"ratio":"0.75"}})) }),
        );
    let (root, srv) = serve(fake).await;
    let base = format!("{root}/v1");
    let app = TestApp::new(None).await;
    app.seed(&base).await;
    let mut input =
        json!({"confirm":true,"base_url":base,"upstream_id":1,"user_id":42,"access_token":PANEL});
    let price = app.post("/newapi/verify", input.clone()).await;
    assert_eq!(price["effective_ratio"], 0.75);
    assert_eq!(price["source"], "panel");
    input["token_id"] = json!(9);
    assert_eq!(
        app.request(Method::POST, "/newapi/verify", input).await.0,
        400
    );
    let unchanged: bool = sqlx::query_scalar(
        "SELECT quote IS NULL AND (SELECT count(*) FROM ops_accounts)=0 FROM upstreams",
    )
    .fetch_one(&app.state.db)
    .await
    .unwrap();
    assert!(unchanged);
    srv.abort();
}

#[tokio::test]
async fn oauth_pkce_is_single_use_and_refresh_rotates_tokens() {
    let challenge = Arc::new(Mutex::new(String::new()));
    let trial = challenge.clone();
    let fake=Router::new().route("/token",post(move |axum::Form(form):axum::Form<std::collections::HashMap<String,String>>|async move {
        assert_eq!(form["client_secret"],"development-client-secret");
        assert_eq!(form["client_id"],"example-client");
        if form["grant_type"]=="authorization_code" {
            assert_eq!(B64.encode(secrets::hash(&form["code_verifier"])),*trial.lock().unwrap());
            assert_eq!(form["code"],"dummy-code");
            Json(json!({"token_type":"Bearer","access_token":"oauth-access-1","refresh_token":"refresh-one","expires_in":120}))
        } else {
            assert_eq!(form["grant_type"],"refresh_token");
            assert_eq!(form["refresh_token"],"refresh-one");
            Json(json!({"token_type":"Bearer","access_token":"oauth-access-2","refresh_token":"refresh-two","expires_in":3600}))
        }
    }));
    let (root, srv) = serve(fake).await;
    let base = format!("{root}/v1");
    let app = TestApp::new(None).await;
    app.seed(&base).await;
    let mut input = json!({"confirm":true,"provider":"codex","upstream_id":1,"base_url":base,"label":"oauth",
        "client_id":"example-client","client_secret":"development-client-secret","scope":"read offline",
        "authorize_url":format!("{root}/auth"),"token_url":format!("{root}/token"),"redirect_uri":format!("{}/oauth/callback",app.url)});
    let start = app.post("/oauth/start", input.clone()).await;
    let uri = Url::parse(start["authorization_url"].as_str().unwrap()).unwrap();
    let fields = uri
        .query_pairs()
        .into_owned()
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(fields["code_challenge_method"], "S256");
    assert!(!uri.as_str().contains("client-secret"));
    *challenge.lock().unwrap() = fields["code_challenge"].clone();
    assert_eq!(
        app.get("/oauth/status").await["pending"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let url = format!(
        "{}/oauth/callback?state={}&code=dummy-code",
        app.url, fields["state"]
    );
    let res = app.state.http.get(&url).send().await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert!(!res.text().await.unwrap().contains("dummy-code"));
    assert_eq!(
        app.state.http.get(&url).send().await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        app.get("/oauth/status").await["data"][0]["credential_id"],
        1
    );
    sqlx::query("UPDATE ops_accounts SET last_refresh=0")
        .execute(&app.state.db)
        .await
        .unwrap();
    accounts::scheduled(&app.state).await.unwrap();
    let secret: Vec<u8> = sqlx::query_scalar("SELECT secret FROM credentials")
        .fetch_one(&app.state.db)
        .await
        .unwrap();
    assert_eq!(
        app.state.vault.open(&secret, &base).unwrap(),
        "oauth-access-2"
    );
    input["redirect_uri"] = json!("https://example.invalid/callback");
    assert_eq!(
        app.request(Method::POST, "/oauth/start", input).await.0,
        400
    );
    srv.abort();
}

#[tokio::test]
async fn encrypted_restore_is_non_destructive_and_all_external_tasks_are_off() {
    let app = TestApp::new(None).await;
    let base = "https://example.invalid/v1";
    app.seed(base).await;
    app.post("/accounts", account(base)).await;
    app.post("/channels",json!({"confirm":true,"kind":"webhook","label":"outbox","enabled":true,"settings":{"url":"https://example.invalid/webhook","bearer":PANEL}})).await;
    let mut archive = app.post("/backup/export", confirmed()).await;
    assert!(!archive.to_string().contains("example.invalid"));
    archive["confirm"] = json!(true);
    let different = TestApp::new(None).await;
    assert_eq!(
        different
            .request(Method::POST, "/backup/import", archive.clone())
            .await
            .0,
        400
    );
    let restored = TestApp::new(Some(&app.state)).await;
    restored.post("/backup/import", archive.clone()).await;
    assert_eq!(restored.get("/accounts").await["data"][0]["enabled"], false);
    assert_eq!(
        restored.get("/accounts").await["data"][0]["auto_checkin"],
        false
    );
    assert_eq!(restored.get("/channels").await["data"][0]["enabled"], false);
    let enabled: bool = sqlx::query_scalar("SELECT enabled FROM upstreams")
        .fetch_one(&restored.state.db)
        .await
        .unwrap();
    assert!(!enabled);
    assert_eq!(
        restored
            .request(Method::POST, "/backup/import", archive.clone())
            .await
            .0,
        409
    );
    archive["archive"] = json!("modified");
    assert_eq!(
        restored
            .request(Method::POST, "/backup/import", archive)
            .await
            .0,
        400
    );
    assert!(restored.home.path().is_dir());
}

#[tokio::test]
async fn outbox_and_webdav_only_send_after_opt_in() {
    let messages = Arc::new(AtomicUsize::new(0));
    let sent = messages.clone();
    let saved = Arc::new(Mutex::new(Value::Null));
    let upload = saved.clone();
    let download = saved.clone();
    let fake = Router::new()
        .route(
            "/receive",
            post(move |Json(v): Json<Value>| async move {
                assert!(!v.to_string().contains(PANEL));
                sent.fetch_add(1, Ordering::SeqCst);
                StatusCode::NO_CONTENT
            }),
        )
        .route(
            "/config",
            get(move || async move { Json(download.lock().unwrap().clone()) }).put(
                move |Json(v): Json<Value>| async move {
                    assert!(!v.to_string().contains("password"));
                    *upload.lock().unwrap() = v;
                    StatusCode::CREATED
                },
            ),
        );
    let (root, srv) = serve(fake).await;
    let app = TestApp::new(None).await;
    app.seed(&format!("{root}/v1")).await;
    app.post("/channels",json!({"kind":"webhook","label":"alerts","settings":{"url":format!("{root}/receive")},"confirm":true})).await;
    app.post("/channels",json!({"kind":"webdav","label":"archive","settings":{"url":format!("{root}/config"),"username":"test","password":PANEL},"confirm":true})).await;
    notify::scheduled(&app.state).await.unwrap();
    backup::scheduled(&app.state).await.unwrap();
    assert!(saved.lock().unwrap().is_null());
    assert_eq!(messages.load(Ordering::SeqCst), 0);
    for id in 1..=2 {
        assert_eq!(
            app.request(
                Method::PATCH,
                &format!("/channels/{id}"),
                json!({"enabled":true,"confirm":true})
            )
            .await
            .0,
            200
        );
    }
    sqlx::query("UPDATE upstreams SET quote='{\"balance\":0}'")
        .execute(&app.state.db)
        .await
        .unwrap();
    notify::scheduled(&app.state).await.unwrap();
    notify::scheduled(&app.state).await.unwrap();
    assert_eq!(messages.load(Ordering::SeqCst), 1);
    assert_eq!(app.get("/events").await["data"][0]["kind"], "low_balance");
    backup::scheduled(&app.state).await.unwrap();
    assert!(saved.lock().unwrap().is_null());
    assert_eq!(
        app.request(
            Method::PATCH,
            "/channels/2",
            json!({"enabled":true,"auto_upload":true,"confirm":true})
        )
        .await
        .0,
        200
    );
    backup::scheduled(&app.state).await.unwrap();
    let file = app.post("/channels/2/download", confirmed()).await;
    let one_time=app.post("/backup/download",json!({"confirm":true,"url":format!("{root}/config"),"username":"test","password":PANEL})).await;
    assert_eq!(file, one_time);
    assert_eq!(file["archive"], saved.lock().unwrap()["archive"]);
    srv.abort();
}

#[tokio::test]
async fn administrative_routes_reject_missing_auth_and_unsafe_destinations() {
    let app = TestApp::new(None).await;
    let res = app
        .state
        .http
        .get(format!("{}/admin/ops/accounts", app.url))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
    let res=app.request(Method::POST,"/channels",json!({"confirm":true,"kind":"webhook","label":"bad","settings":{"url":"http://example.invalid/"}})).await;
    assert_eq!(res.0, 400);
    assert_eq!(
        app.request(Method::POST, "/backup/export", json!({"confirm":false}))
            .await
            .0,
        400
    );
    assert_eq!(
        app.request(Method::POST, "/accounts", json!({"access_token":PANEL}))
            .await
            .0,
        400
    );
    assert!(https("https://user:pass@example.invalid/x").is_err());
}

#[tokio::test]
async fn sub2api_accounts_are_isolated_and_do_not_attempt_checkin() {
    let fake=Router::new()
        .route("/api/v1/auth/me",get(||async {Json(json!({"code":0,"data":{"id":17,"balance":"6.25"}}))}))
        .route("/api/v1/keys",get(||async {Json(json!({"code":0,"data":{"items":[
            {"id":18,"user_id":17,"key":"sub2api-managed-key","status":"active"},
            {"id":20,"user_id":17,"key":"sub2api-expired-key","status":"active","expires_at":"2021-03-04T14:17:11Z"}
        ]}}))}))
        .route("/api/v1/announcements",get(||async {Json(json!({"code":0,"data":[
            {"id":7,"title":"Maintenance","content":"Tomorrow"},
            {"id":8,"title":"Private","content":PANEL}
        ]}))}));
    let (root, srv) = serve(fake).await;
    let base = format!("{root}/v1");
    let app = TestApp::new(None).await;
    app.seed(&base).await;
    let mut body = account(&base);
    body["provider"] = json!("sub2api");
    body["user_id"] = json!(17);
    assert_eq!(
        app.request(Method::POST, "/accounts", body.clone()).await.0,
        400
    );
    body["auto_checkin"] = json!(false);
    app.post("/accounts", body.clone()).await;
    body["label"] = json!("second");
    body["user_id"] = json!(19);
    app.post("/accounts", body).await;
    let synced = app.post("/accounts/1/sync", action(&base)).await;
    assert_eq!(synced["added"], 1);
    assert_eq!(synced["currency"], "USD");
    assert_eq!(synced["balance"], 6.25);
    assert_eq!(
        app.request(Method::POST, "/accounts/2/sync", action(&base))
            .await
            .0,
        502
    );
    assert_eq!(app.get("/accounts/2/tokens").await["data"], json!([]));
    let tokens = app.get("/accounts/1/tokens").await;
    assert_eq!(tokens["data"][1]["status"], "inactive");
    assert_eq!(
        app.post("/accounts/1/notices", action(&base)).await["added"],
        1
    );
    assert_eq!(
        app.get("/notices").await["data"][0]["content"],
        "Maintenance\nTomorrow"
    );
    let data = app.get("/accounts").await;
    assert_eq!(data["data"][0]["verified_user_id"], 17);
    assert_eq!(data["data"][1]["last_error"], "sync_failed");
    assert_eq!(
        app.request(Method::DELETE, "/accounts/1", confirmed())
            .await
            .0,
        200
    );
    let keys: i64 = sqlx::query_scalar("SELECT count(*) FROM credentials")
        .fetch_one(&app.state.db)
        .await
        .unwrap();
    assert_eq!(keys, 1);
    srv.abort();
}

#[tokio::test]
async fn oauth_manual_exchange_rejects_expired_mismatched_and_replayed_states() {
    let hits = Arc::new(AtomicUsize::new(0));
    let seen = hits.clone();
    let fake = Router::new().route(
        "/token",
        post(move || async move {
            seen.fetch_add(1, Ordering::SeqCst);
            Json(json!({"access_token":"dummy-manual-oauth","expires_in":3600}))
        }),
    );
    let (root, srv) = serve(fake).await;
    let app = TestApp::new(None).await;
    let base = format!("{root}/v1");
    app.seed(&base).await;
    for provider in ["claude", "antigravity", "gemini_cli"] {
        let start=app.post("/oauth/start",json!({"confirm":true,"provider":provider,"upstream_id":1,"base_url":base,
            "label":provider,"client_id":"client","authorize_url":format!("{root}/auth"),"token_url":format!("{root}/token"),
            "redirect_uri":format!("{}/oauth/callback",app.url)})).await;
        let data = json!({"state":start["state"],"code":"test-only","confirm":true});
        if provider == "claude" {
            sqlx::query("UPDATE ops_sessions SET expires_at=0")
                .execute(&app.state.db)
                .await
                .unwrap();
            assert_eq!(
                app.request(Method::POST, "/oauth/complete", data).await.0,
                400
            );
        } else if provider == "antigravity" {
            sqlx::query("UPDATE upstreams SET base_url='https://changed.invalid/v1'")
                .execute(&app.state.db)
                .await
                .unwrap();
            assert_eq!(
                app.request(Method::POST, "/oauth/complete", data).await.0,
                409
            );
            sqlx::query("UPDATE upstreams SET base_url=?")
                .bind(&base)
                .execute(&app.state.db)
                .await
                .unwrap();
        } else {
            assert_eq!(app.post("/oauth/complete", data.clone()).await["id"], 1);
            assert_eq!(
                app.request(Method::POST, "/oauth/complete", data).await.0,
                400
            );
        }
    }
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert_eq!(
        app.request(Method::POST, "/accounts/1/refresh", action(&base))
            .await
            .0,
        400
    );
    let view = app.get("/oauth/status").await;
    assert!(!view.to_string().contains("dummy-manual-oauth"));
    assert_eq!(view["data"][0]["last_error"], "refresh_failed");
    srv.abort();
}

#[tokio::test]
async fn workflow_never_follows_redirects_or_delivers_to_disabled_channels() {
    let links = Arc::new(AtomicUsize::new(0));
    let seen = links.clone();
    let fake = Router::new()
        .route(
            "/redirect",
            post(|| async { axum::response::Redirect::temporary("/destination") }),
        )
        .route(
            "/destination",
            post(move || async move {
                seen.fetch_add(1, Ordering::SeqCst);
                StatusCode::OK
            }),
        );
    let (root, srv) = serve(fake).await;
    let app = TestApp::new(None).await;
    notify::scheduled(&app.state).await.unwrap();
    app.post("/channels",json!({"confirm":true,"enabled":true,"kind":"webhook","label":"alerts","settings":{"url":format!("{root}/redirect"),"bearer":PANEL}})).await;
    for _ in 0..2 {
        notify::event(&app.state, "test", None, None, "Test event", "test:once")
            .await
            .unwrap();
    }
    notify::scheduled(&app.state).await.unwrap();
    assert_eq!(app.get("/events").await["data"][0]["failed"], 1);
    for _ in 0..4 {
        sqlx::query("UPDATE ops_deliveries SET last_at=0")
            .execute(&app.state.db)
            .await
            .unwrap();
        notify::scheduled(&app.state).await.unwrap();
    }
    let tries: i64 = sqlx::query_scalar("SELECT attempts FROM ops_deliveries")
        .fetch_one(&app.state.db)
        .await
        .unwrap();
    assert_eq!(tries, 3);
    assert_eq!(links.load(Ordering::SeqCst), 0);
    assert_eq!(
        app.request(
            Method::PATCH,
            "/channels/1",
            json!({"enabled":false,"confirm":true})
        )
        .await
        .0,
        200
    );
    let status: String = sqlx::query_scalar("SELECT status FROM ops_deliveries")
        .fetch_one(&app.state.db)
        .await
        .unwrap();
    assert_eq!(status, "cancelled");
    for (kind, settings) in [
        (
            "email",
            json!({"host":"mail.example.invalid","port":465,"username":"test","password":PANEL,"from":"a@example.invalid","to":"b@example.invalid"}),
        ),
        (
            "telegram",
            json!({"bot_token":"12345:development_token_only","chat_id":"1234"}),
        ),
    ] {
        app.post(
            "/channels",
            json!({"kind":kind,"label":kind,"settings":settings,"confirm":true}),
        )
        .await;
    }
    let view = app.get("/channels").await;
    assert_eq!(view["data"].as_array().unwrap().len(), 3);
    assert!(!view.to_string().contains("development_token_only"));
    assert!(!view.to_string().contains("mail.example.invalid"));
    srv.abort();
}

#[tokio::test]
async fn restore_retains_workspaces_pool_and_usage_but_never_reactivates_clients() {
    let app = TestApp::new(None).await;
    let base = "https://example.invalid/v1";
    app.seed(base).await;
    let db = &app.state.db;
    sqlx::raw_sql("INSERT INTO workspaces(id,name) VALUES (1,'sample');
        INSERT INTO workspace_groups(workspace_id,group_id) VALUES (1,1);
        INSERT INTO operators(name,workspace_id,role,token_hash) VALUES('test-only',1,'viewer',randomblob(32));
        INSERT INTO downstream_keys(id,name,group_id,key_hint,token_hash) VALUES(1,'test-only',1,'****',randomblob(32));
        INSERT INTO meter_keys(key_id,used_nanos,held_nanos,active) VALUES(1,55,6,1);
        UPDATE groups SET policy='{\"probe_enabled\":true}';
        UPDATE upstreams SET options='{\"sync_minutes\":120}';").execute(db).await.unwrap();
    crate::pool::add_credential(&app.state, 1, "optional", "additional-only-test", base)
        .await
        .unwrap();
    let mut archive = app.post("/backup/export", confirmed()).await;
    archive["confirm"] = json!(true);
    let dest = TestApp::new(Some(&app.state)).await;
    dest.post("/backup/import", archive).await;
    let (used, held, active): (i64, i64, i64) =
        sqlx::query_as("SELECT used_nanos,held_nanos,active FROM meter_keys WHERE key_id=1")
            .fetch_one(&dest.state.db)
            .await
            .unwrap();
    assert_eq!((used, held, active), (55, 6, 0));
    for table in ["operators", "downstream_keys", "upstreams", "credentials"] {
        let enabled: bool = sqlx::query_scalar(&format!("SELECT enabled FROM {table}"))
            .fetch_one(&dest.state.db)
            .await
            .unwrap();
        assert!(!enabled);
    }
    let connected: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM workspace_groups WHERE workspace_id=1 AND group_id=1)",
    )
    .fetch_one(&dest.state.db)
    .await
    .unwrap();
    assert!(connected);
    let disabled:bool=sqlx::query_scalar("SELECT NOT json_extract(g.policy,'$.probe_enabled') AND json_extract(u.options,'$.sync_minutes')=0
        FROM groups g,upstreams u").fetch_one(&dest.state.db).await.unwrap();
    assert!(disabled);
}

#[tokio::test]
async fn balance_transitions_notify_admin_once_across_restarts_and_exclude_other_events() {
    let app = TestApp::new(None).await;
    app.seed("https://example.invalid/v1").await;
    let db = &app.state.db;
    for (kind, settings) in [
        (
            "telegram",
            json!({"bot_token":"123456:fake-telegram-bot-secret","chat_id":"12345"}),
        ),
        (
            "email",
            json!({"host":"smtp.example.invalid","port":587,"username":"user","password":PANEL,"from":"alerts@example.invalid","to":"admin@example.invalid"}),
        ),
    ] {
        app.post("/channels",json!({"confirm":true,"balance_only":true,"enabled":true,"kind":kind,"label":kind,"settings":settings})).await;
    }
    // Exercise the durable outbox without contacting the Internet.
    notify::event(&app.state, "daily", None, None, "no daily", "daily:test")
        .await
        .unwrap();
    let channels = app.get("/channels").await;
    assert_eq!(channels["data"][0]["balance_only"], true);
    assert!(!channels.to_string().contains("fake-telegram"));
    sqlx::query("UPDATE upstreams SET reserve=5")
        .execute(db)
        .await
        .unwrap();
    for (balance, expected) in [
        (Some(6.), 0),
        (Some(5.), 1),
        (Some(2.), 1),
        (Some(0.), 2),
        (None, 2),
        (Some(0.), 2),
        (Some(10.), 3),
        (Some(0.), 4),
    ] {
        sqlx::query("UPDATE upstreams SET quote=?")
            .bind(json!({"balance":balance}).to_string())
            .execute(db)
            .await
            .unwrap();
        balance::scan(&app.state).await.unwrap();
        balance::scan(&app.state).await.unwrap();
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM ops_deliveries")
            .fetch_one(db)
            .await
            .unwrap();
        assert_eq!(count, expected * 2);
    }
    let events = app.get("/events").await;
    assert_eq!(events["data"][1]["kind"], "balance_recovered");
    assert!(
        events["data"][0]["message"]
            .as_str()
            .unwrap()
            .contains("已耗尽")
    );
    assert!(
        events["data"][0]["message"]
            .as_str()
            .unwrap()
            .contains("QUOTA")
    );
    assert!(!events.to_string().contains("example.invalid"));
    let (reopened, writer) = crate::initialize(app.home.path()).await.unwrap();
    balance::scan(&reopened).await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM ops_deliveries")
        .fetch_one(db)
        .await
        .unwrap();
    assert_eq!(count, 8);
    writer.abort();
}

#[tokio::test]
async fn public_report_is_group_only_and_deduplicates_attempts() {
    let app = TestApp::new(None).await;
    app.seed("https://private.test/v1").await;
    let db = &app.state.db;
    let read = || async {
        app.state.status_page.clear_test().await;
        let res = app
            .state
            .http
            .get(format!("{}/health/groups", app.url))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        let raw = res.text().await.unwrap();
        for term in [
            "private.test",
            "****6789",
            "local",
            "balance",
            "secret",
            "credential",
            "upstream_id",
            "traced",
        ] {
            assert!(!raw.contains(term));
        }
        serde_json::from_str::<Value>(&raw).unwrap()["groups"][0].clone()
    };
    let first = read().await;
    assert_eq!(first["state"], "unknown");
    assert_eq!(first["name"], "group one");
    assert_eq!(first["ready"], 1);
    assert_eq!(first["history"].as_array().unwrap().len(), 24);
    assert!(first["history"][23].is_null());
    sqlx::query("INSERT INTO attempts(request_id,key_id,group_id,upstream_id,model,endpoint,status,reason,elapsed_ms,stream,created_at)
        VALUES ('traced',1,1,1,'test','chat',503,'upstream_error',10,0,unixepoch()),
        ('traced',1,1,1,'test','chat',200,'ok',20,0,unixepoch())").execute(db).await.unwrap();
    sqlx::query("UPDATE upstreams SET quote=json_object('balance',0,'currency','QUOTA','source','usage')")
        .execute(db)
        .await
        .unwrap();
    let low = read().await;
    assert_eq!(low["state"], "down");
    assert_eq!(low["latency_ms"], 30);
    assert_eq!(low["history"][23], 100);
    sqlx::query("UPDATE upstreams SET enabled=0")
        .execute(db)
        .await
        .unwrap();
    assert_eq!(read().await["state"], "empty");
}
