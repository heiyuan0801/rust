// Only temporary databases and loopback HTTP. No running gateway, user keys or providers.
use super::*;
use axum::http::StatusCode;
use reqwest::Method;
use tempfile::TempDir;

async fn fixture() -> (TempDir, AppState) {
    let dir = tempfile::tempdir().unwrap();
    let (s, writer) = crate::initialize(dir.path()).await.unwrap();
    writer.abort();
    sqlx::raw_sql(
        "INSERT INTO groups(name) VALUES('archive group');
        INSERT INTO downstream_keys(name,group_id,token_hash,key_hint)
            VALUES('test-client',1,X'00','sensitive-key-hint');",
    )
    .execute(&s.db)
    .await
    .unwrap();
    (dir, s)
}
async fn seed(s: &AppState) {
    sqlx::raw_sql(
        r#"
        INSERT INTO meter_requests(id,request_id,key_id,group_id,model,created_at,finished_at,state,
           token_reserve,sale_multiplier,cost_nanos,revenue_nanos,total_tokens,held_nanos) VALUES
           (1,'image',1,1,'picture',10,12,'completed',0,1,100000000,250000000,5,0),
           (2,'missing',1,1,'=1+1'||char(10)||'@value',10,12,'completed',0,1,NULL,50000000,NULL,0),
           (3,'failed',1,1,'m',10,12,'failed',0,1,NULL,NULL,NULL,0),
           (4,'boundary',1,1,'m',10,20,'completed',0,1,NULL,NULL,NULL,0),
           (5,'pending',1,1,'m',10,11,'interrupted',0,1,NULL,NULL,NULL,5),
           (6,'active',1,1,'m',10,NULL,'active',0,1,NULL,NULL,NULL,1);
        UPDATE meter_requests SET purchase_price='{"model":"native","per_request":0.05,"secret":"do-not-export"}',
            price='{"per_request":0.125}',workload='image',units=2,
            estimated_cost_nanos=100000000,cost_source='supplier' WHERE id=1;"#,
    )
    .execute(&s.db)
    .await
    .unwrap();
}
async fn http(s: &AppState) -> (String, tokio::task::JoinHandle<()>) {
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/admin/archives", socket.local_addr().unwrap());
    let app = crate::router(s.clone());
    let task = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    (url, task)
}
#[tokio::test]
async fn archive_routes_enforce_auth_confirmation_and_exact_preview() {
    let (dir, s) = fixture().await;
    seed(&s).await;
    let (url, task) = http(&s).await;
    let admin = std::fs::read_to_string(dir.path().join("admin.token")).unwrap();
    let call = |method: Method, suffix: &str| {
        s.http
            .request(method, format!("{url}{suffix}"))
            .bearer_auth(admin.trim())
    };
    assert_eq!(s.http.get(&url).send().await.unwrap().status(), 401);
    assert_eq!(
        call(Method::GET, "?limit=101")
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        call(Method::POST, "/preview")
            .json(&json!({"before":now()+60}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    let req = || call(Method::POST, "/preview").json(&json!({"before":20}));
    let preview: Value = req().send().await.unwrap().json().await.unwrap();
    assert_eq!(preview["rows"], 3);
    assert_eq!(preview["priced_rows"], 1);
    assert_eq!(preview["profit"], 0.15);
    assert_eq!(preview["revenue"], 0.3);
    assert_eq!(preview["first_at"], 12);
    assert_eq!(preview["last_at"], 12);
    assert_eq!(preview["total_tokens"], 5);
    let create_req = |p: &Value, confirm| {
        call(Method::POST, "").json(&json!({"before":20,"sha256":p["sha256"],"confirm":confirm}))
    };
    assert_eq!(
        create_req(&preview, false).send().await.unwrap().status(),
        400
    );
    sqlx::query(
        "UPDATE meter_requests SET resolution='released',resolved_at=14,held_nanos=0 WHERE id=5",
    )
    .execute(&s.db)
    .await
    .unwrap();
    assert_eq!(
        create_req(&preview, true).send().await.unwrap().status(),
        409
    );
    let preview: Value = req().send().await.unwrap().json().await.unwrap();
    let created: Value = create_req(&preview, true)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created["rows"], 4);
    assert_eq!(created["source"], "manual");
    assert_eq!(created["id"], 1);
    assert_eq!(created["sha256"], preview["sha256"]);
    let listed: Value = call(Method::GET, "")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed["data"], json!([created]));
    assert_eq!(
        create_req(&preview, true).send().await.unwrap().status(),
        409
    );
    assert!(collect(&s, 20).await.unwrap().ids.is_empty());
    let download = call(Method::GET, "/1/download").send().await.unwrap();
    assert_eq!(download.status(), 200);
    assert!(
        download.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .contains(".ndjson")
    );
    assert!(
        download.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/x-ndjson")
    );
    let data = download.text().await.unwrap();
    assert_eq!(created["sha256"], digest(&data));
    assert_eq!(created["bytes"], data.len());
    assert!(data.ends_with('\n'));
    assert!(
        !data.contains("sensitive-key-hint")
            && !data.contains("do-not-export")
            && !data.contains(admin.trim())
    );
    let entries: Vec<Value> = data
        .lines()
        .map(|line| {
            assert!(line.starts_with('{'));
            serde_json::from_str(line).unwrap()
        })
        .collect();
    assert_eq!(entries.len(), 4);
    assert_eq!(entries[0]["request_id"], "pending");
    assert_eq!(entries[1]["units"], 2);
    assert_eq!(entries[1]["estimated_cost_nanos"], 100000000);
    assert_eq!(entries[1]["purchase_price"]["per_request"], 0.05);
    assert_eq!(entries[1]["purchase_price"]["model"], "native");
    assert!(entries[2]["cost_nanos"].is_null());
    assert_eq!(entries[2]["model"], "=1+1\n@value");
    assert_eq!(
        s.http
            .get(format!("{url}/1/download"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        call(Method::GET, "/99/download")
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    task.abort();
}

#[tokio::test]
async fn archive_is_immutable_authenticated_and_survives_restart() {
    let (dir, s) = fixture().await;
    seed(&s).await;
    let batch = collect(&s, 20).await.unwrap();
    let expected = batch.content.clone();
    persist(&s, batch, None).await.unwrap();
    for sql in [
        "UPDATE billing_archives SET summary='{}'",
        "DELETE FROM billing_archives",
        "UPDATE billing_archive_entries SET archive_id=NULL WHERE archive_id=1",
        "DELETE FROM billing_archive_entries WHERE archive_id=1",
    ] {
        assert!(sqlx::query(sql).execute(&s.db).await.is_err());
    }
    let data: Vec<u8> = sqlx::query_scalar("SELECT payload FROM billing_archives")
        .fetch_one(&s.db)
        .await
        .unwrap();
    assert!(!String::from_utf8_lossy(&data).contains("picture"));
    let (count, revenue, holds): (i64, i64, i64) =
        sqlx::query_as("SELECT count(*),sum(revenue_nanos),sum(held_nanos) FROM meter_requests")
            .fetch_one(&s.db)
            .await
            .unwrap();
    assert_eq!((count, revenue, holds), (6, 300000000, 6));
    sqlx::query("UPDATE meter_requests SET model='changed' WHERE id=1")
        .execute(&s.db)
        .await
        .unwrap();
    s.db.close().await;
    let (s, writer) = crate::initialize(dir.path()).await.unwrap();
    writer.abort();
    let response = download(State(s.clone()), Path(1)).await.unwrap();
    assert_eq!(
        axum::body::to_bytes(response.into_body(), MAX_BYTES)
            .await
            .unwrap(),
        expected.as_bytes()
    );
    assert!(collect(&s, 20).await.unwrap().ids.is_empty());
    // Simulate a corrupt disk image in the disposable store.
    sqlx::raw_sql("DROP TRIGGER billing_archive_no_change; UPDATE billing_archives SET payload=zeroblob(length(payload));")
        .execute(&s.db).await.unwrap();
    let err = download(State(s), Path(1)).await.unwrap_err();
    assert_eq!(err.into_response().status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn archive_scheduler_is_opt_in_paged_and_race_safe() {
    let (_dir, s) = fixture().await;
    sqlx::raw_sql("WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1003)
        INSERT INTO meter_requests(request_id,key_id,group_id,model,created_at,finished_at,state,
            token_reserve,sale_multiplier) SELECT 'request-'||i,1,1,'a',10,12,'completed',0,1 FROM seq;")
        .execute(&s.db).await.unwrap();
    let empty = policy(State(s.clone())).await.unwrap().0;
    assert_eq!(empty, json!({"enabled":false,"retention_days":30}));
    tick(&s).await;
    let a = collect(&s, 20).await.unwrap();
    let b = collect(&s, 20).await.unwrap();
    assert_eq!(a.summary.rows, MAX_ROWS);
    assert!(a.summary.has_more);
    assert!(a.summary.cost.is_none() && a.summary.profit.is_none() && a.summary.revenue.is_none());
    let (first, second) = tokio::join!(persist(&s, a, None), persist(&s, b, None));
    assert_ne!(first.is_ok(), second.is_ok());
    let settings = |confirm, days| {
        Ok(Json(Settings {
            confirm,
            enabled: true,
            retention_days: days,
        }))
    };
    assert!(
        set_policy(State(s.clone()), settings(false, 1))
            .await
            .is_err()
    );
    assert!(
        set_policy(State(s.clone()), settings(true, 0))
            .await
            .is_err()
    );
    assert!(
        set_policy(State(s.clone()), settings(true, 3651))
            .await
            .is_err()
    );
    let _ = set_policy(State(s.clone()), settings(true, 1))
        .await
        .unwrap();
    tick(&s).await;
    tick(&s).await;
    let page = |before_id| {
        Query(Pagination {
            limit: Some(1),
            before_id,
        })
    };
    let v = list(State(s.clone()), page(None)).await.unwrap().0;
    assert_eq!(v["data"][0]["source"], "scheduled");
    assert_eq!(v["data"][0]["rows"], 3);
    assert_eq!(v["has_more"], true);
    let v = list(State(s.clone()), page(Some(2))).await.unwrap().0;
    assert_eq!(v["data"][0]["source"], "manual");
    assert_eq!(v["data"][0]["rows"], 1000);
    assert_eq!(v["has_more"], false);
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM billing_archive_entries WHERE archive_id IS NOT NULL",
    )
    .fetch_one(&s.db)
    .await
    .unwrap();
    assert_eq!(count, 1003);
}

#[tokio::test]
async fn archive_migration_indexes_only_old_finished_obligations_and_handles_late_settlement() {
    use sqlx::{Connection, SqliteConnection};
    let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
    sqlx::raw_sql("CREATE TABLE meter_requests(
        id INTEGER PRIMARY KEY, state TEXT NOT NULL, finished_at INTEGER, held_nanos INTEGER NOT NULL);
        INSERT INTO meter_requests VALUES(1,'completed',5,0),(2,'interrupted',6,100),(3,'active',NULL,0);")
        .execute(&mut db).await.unwrap();
    sqlx::raw_sql(include_str!("../../migrations/005_archive.sql"))
        .execute(&mut db)
        .await
        .unwrap();
    let ready = "SELECT meter_id FROM billing_archive_entries WHERE archive_id IS NULL ORDER BY finished_at,meter_id";
    assert_eq!(
        sqlx::query_scalar::<_, i64>(ready)
            .fetch_all(&mut db)
            .await
            .unwrap(),
        vec![1]
    );
    sqlx::raw_sql(
        "UPDATE meter_requests SET state='failed',finished_at=8 WHERE id=3;
        UPDATE meter_requests SET held_nanos=0 WHERE id=2;",
    )
    .execute(&mut db)
    .await
    .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(ready)
            .fetch_all(&mut db)
            .await
            .unwrap(),
        vec![1, 2, 3]
    );
}

#[tokio::test]
async fn archive_rejects_an_old_policy_claim_after_disabling_and_respects_size_limit() {
    let (_dir, s) = fixture().await;
    let enabled = |active| {
        Ok(Json(Settings {
            enabled: active,
            retention_days: 1,
            confirm: true,
        }))
    };
    let _ = set_policy(State(s.clone()), enabled(true)).await.unwrap();
    sqlx::query("INSERT INTO meter_requests (request_id,key_id,group_id,model,created_at,finished_at,state,token_reserve,sale_multiplier)
        VALUES('A',1,1,?,1,2,'completed',0,1), ('B',1,1,?,1,2,'completed',0,1)")
        .bind("abc".repeat(710_000)).bind("xyz".repeat(710_000)).execute(&s.db).await.unwrap();
    let batch = collect(&s, now() - DAY).await.unwrap();
    assert!(batch.summary.has_more && batch.summary.bytes <= MAX_BYTES);
    assert_eq!(batch.ids, vec![1]);
    let _ = set_policy(State(s.clone()), enabled(false)).await.unwrap();
    assert!(persist(&s, batch, Some(1)).await.is_err());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM billing_archives")
            .fetch_one(&s.db)
            .await
            .unwrap(),
        0
    );
}
