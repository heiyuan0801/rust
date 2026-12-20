//! Resolve an unconfirmed budget hold once. Original status, request identity
//! and historical rates are preserved even after the tariff changes.
use super::{Price, Reply, Usage, price::dollars};
use crate::{ApiError, AppState, now};
use axum::{
    Json,
    extract::{Path, State},
};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Resolution {
    Release,
    RecordUsage {
        input_tokens: i64,
        output_tokens: i64,
        #[serde(default)]
        cache_read_tokens: i64,
        #[serde(default)]
        cache_write_tokens: i64,
    },
}
#[derive(sqlx::FromRow)]
struct Hold {
    key_id: i64,
    held_nanos: i64,
    price: String,
    sale_multiplier: f64,
    purchase_multiplier: Option<f64>,
    purchase_price: Option<String>,
    cost_source: Option<String>,
}
pub(super) async fn resolve(
    State(s): State<AppState>,
    Path(id): Path<i64>,
    Json(action): Json<Resolution>,
) -> Reply {
    let mut tx = crate::db::write(&s.db).await?;
    let hold = sqlx::query_as::<_, Hold>(
        "SELECT key_id,held_nanos,price,sale_multiplier,purchase_multiplier,purchase_price,cost_source FROM meter_requests
         WHERE id=$1 AND state!='active' AND held_nanos>0 AND price IS NOT NULL
         AND revenue_nanos IS NULL AND resolved_at IS NULL",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::conflict("No unresolved hold for this request"))?;
    let at = now();
    let (result, revenue) = match action {
        Resolution::Release => {
            sqlx::query("UPDATE meter_requests SET held_nanos=0,resolved_at=$1,resolution='released' WHERE id=$2")
                .bind(at).bind(id).execute(&mut *tx).await?;
            ("released", None)
        }
        Resolution::RecordUsage {
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
        } => {
            let u = Usage::verified(
                input_tokens,
                output_tokens,
                cache_read_tokens,
                cache_write_tokens,
            )
            .ok_or_else(|| ApiError::bad("Invalid verified usage"))?;
            let price: Price =
                serde_json::from_str(&hold.price).map_err(|_| ApiError::internal())?;
            let revenue = price
                .charge(&u, hold.sale_multiplier)
                .ok_or_else(|| ApiError::bad("Verified charge exceeds the supported range"))?;
            let buy: Option<Price> = hold
                .purchase_price
                .as_deref()
                .map(serde_json::from_str)
                .transpose()
                .map_err(|_| ApiError::internal())?;
            let factor = if hold.cost_source.as_deref() == Some("site_final") {
                Some(1.)
            } else {
                hold.purchase_multiplier
            };
            let cost = factor.and_then(|m| buy.as_ref().unwrap_or(&price).charge(&u, m));
            sqlx::query("UPDATE meter_requests SET held_nanos=0,resolved_at=$1,resolution='recorded',
                input_tokens=$2,output_tokens=$3,cache_read_tokens=$4,cache_write_tokens=$5,total_tokens=$6,
                cost_nanos=$7,revenue_nanos=$8 WHERE id=$9")
                .bind(at).bind(input_tokens).bind(output_tokens).bind(cache_read_tokens).bind(cache_write_tokens)
                .bind(u.total()).bind(cost).bind(revenue).bind(id).execute(&mut *tx).await?;
            ("recorded", Some(revenue))
        }
    };
    let updated = sqlx::query(
        "UPDATE meter_keys SET held_nanos=held_nanos-$1,used_nanos=used_nanos+$2
            WHERE key_id=$3 AND held_nanos>=$4",
    )
    .bind(hold.held_nanos)
    .bind(revenue.unwrap_or(0))
    .bind(hold.key_id)
    .bind(hold.held_nanos)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(ApiError::conflict(
            "Original key or hold no longer available",
        ));
    }
    tx.commit().await?;
    Ok(Json(
        json!({"ok":true,"resolution":result,"revenue":revenue.map(dollars),"resolved_at":at}),
    ))
}
