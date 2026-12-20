use super::{Reply, price::Price};
use crate::{ApiError, AppState, fleet::Options, now, pricing::Billing};
use axum::{
    Json,
    extract::{Query, State},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::{BTreeMap, BTreeSet};

async fn prices(s: &AppState) -> Result<Vec<Price>, ApiError> {
    let raw: Vec<String> = sqlx::query_scalar("SELECT price FROM meter_prices ORDER BY model")
        .fetch_all(&s.db)
        .await?;
    raw.into_iter()
        .map(|p| serde_json::from_str(&p).map_err(|_| ApiError::internal()))
        .collect()
}
pub(super) async fn list(State(s): State<AppState>) -> Reply {
    Ok(Json(json!({"data":prices(&s).await?})))
}
pub(super) async fn upsert(State(s): State<AppState>, Json(p): Json<Price>) -> Reply {
    p.validate()?;
    let raw = serde_json::to_string(&p).map_err(|_| ApiError::internal())?;
    sqlx::query(
        "INSERT INTO meter_prices(model,price,updated_at) VALUES($1,$2,$3)
        ON CONFLICT(model) DO UPDATE SET price=excluded.price,updated_at=excluded.updated_at",
    )
    .bind(&p.model)
    .bind(raw)
    .bind(now())
    .execute(&s.db)
    .await?;
    Ok(Json(json!(p)))
}
#[derive(Deserialize)]
pub(super) struct Model {
    model: String,
}
pub(super) async fn remove(State(s): State<AppState>, Query(q): Query<Model>) -> Reply {
    let removed = sqlx::query("DELETE FROM meter_prices WHERE model=$1")
        .bind(q.model)
        .execute(&s.db)
        .await?;
    if removed.rows_affected() == 0 {
        return Err(ApiError::not_found("Unknown model price"));
    }
    Ok(Json(json!({"ok":true})))
}

#[derive(Default)]
struct Item {
    price: Option<Price>,
    upstreams: Vec<Value>,
}
pub(super) async fn marketplace(State(s): State<AppState>) -> Reply {
    let mut items = BTreeMap::<String, Item>::new();
    for p in prices(&s).await? {
        let name = p.model.clone();
        items.entry(name).or_default().price = Some(p);
    }
    let rows = sqlx::query(
        "SELECT id,name,models,enabled,options,primary_enabled,quote,checked_at,attempted_at,
        billing_error,reserve,manual_multiplier,billing_provider FROM upstreams ORDER BY id",
    )
    .fetch_all(&s.db)
    .await?;
    let at = now();
    for row in rows {
        let options = Options::parse(row.try_get("options")?)?;
        let models: Vec<String> =
            serde_json::from_str(row.try_get("models")?).map_err(|_| ApiError::internal())?;
        let billing = Billing::read(&row, at)?;
        let mut exposed: BTreeSet<&String> = options.aliases.keys().collect();
        if !options.aliases_only {
            exposed.extend(models.iter());
        }
        let disabled: BTreeSet<_> = options.disabled_models.iter().collect();
        let id: i64 = row.try_get("id")?;
        let name: &str = row.try_get("name")?;
        let enabled: bool = row.try_get("enabled")?;
        let primary: bool = row.try_get("primary_enabled")?;
        for model in exposed {
            let actual = if options.aliases.contains_key(model) {
                let Some(target) = options.resolve(model, &models) else {
                    continue;
                };
                target
            } else if disabled.contains(model) {
                continue;
            } else {
                model.as_str()
            };
            items.entry(model.clone()).or_default().upstreams.push(json!({
                "id":id,"name":name,"enabled":enabled,"protocol":options.protocol,"actual_model":actual,
                "primary_enabled":primary,
                "multiplier":if primary {billing.multiplier}else{None},
                "price_source":if primary {billing.price_source}else{"unknown"},
            }));
        }
    }
    let data: Vec<_> = items
        .into_iter()
        .map(|(model, item)| {
            json!({
                "model":model,"price":item.price,"upstreams":item.upstreams
            })
        })
        .collect();
    Ok(Json(json!({"data":data})))
}
