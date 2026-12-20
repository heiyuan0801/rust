//! Explicit opt-in PostgreSQL integration tests. The connection must point to a
//! disposable database whose role may create and drop its own temporary schemas.
#![cfg(feature = "postgres")]

use sqlx::Connection;
use std::process::Command;

#[tokio::test]
#[ignore = "requires a disposable WG_TEST_POSTGRES_URL"]
async fn postgres_database() {
    let url = std::env::var("WG_TEST_POSTGRES_URL")
        .expect("Set WG_TEST_POSTGRES_URL to an isolated database");
    let mut db = sqlx::PgConnection::connect(&url)
        .await
        .expect("connect to PostgreSQL test database");
    let engine = env!("CARGO_BIN_EXE_wangguan-rs");
    for script in [
        "smoke",
        "routing_smoke",
        "meter_smoke",
        "dispatch_v3",
        "insights",
        "postgres_smoke",
    ] {
        let name = format!(
            "wg_test_{}",
            wangguan_rs::random_id()
                .to_ascii_lowercase()
                .replace('-', "_")
        );
        let suffixes: &[&str] = if script == "postgres_smoke" {
            &["", "_restore", "_migrate", "_copy"]
        } else {
            &[""]
        };
        for suffix in suffixes {
            sqlx::query(&format!("CREATE SCHEMA {name}{suffix}"))
                .execute(&mut db)
                .await
                .unwrap();
        }
        let result = Command::new("python3")
            .arg("-B")
            .arg(format!("{}/tests/{script}.py", env!("CARGO_MANIFEST_DIR")))
            .arg(engine)
            .env("WG_TEST_PG_SCHEMA", &name)
            .env_remove("WG_DATABASE_URL")
            .status();
        for suffix in suffixes {
            sqlx::query(&format!("DROP SCHEMA {name}{suffix} CASCADE"))
                .execute(&mut db)
                .await
                .unwrap();
        }
        assert!(result.unwrap().success(), "{script} failed");
    }
}
