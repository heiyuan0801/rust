//! A single interpretation of cached account data for routing and administration.
use crate::{
    ApiError, AppState,
    billing::{self, Quote},
    now,
};
use serde::Serialize;
use sqlx::Row;

pub(crate) const SYNC_SECONDS: i64 = 300;
#[derive(Serialize, Default)]
pub(crate) struct Billing {
    #[serde(flatten)]
    quote: Quote,
    checked_at: Option<i64>,
    attempted_at: Option<i64>,
    pub(crate) error: Option<String>,
    pub stale: bool,
    pub status: &'static str,
    pub blocked_reason: Option<&'static str>,
    pub price_source: &'static str,
    pub multiplier: Option<f64>,
}

impl Billing {
    pub(crate) fn price_expiry(&self) -> Option<i64> {
        self.checked_at
            .filter(|_| self.price_source == "effective")
            .map(|time| time.saturating_add(2 * SYNC_SECONDS))
    }

    pub fn read(row: &crate::db::DbRow, at: i64) -> Result<Self, ApiError> {
        let quote: Quote = row
            .try_get::<Option<&str>, _>("quote")?
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| ApiError::internal())?
            .unwrap_or_default();
        let checked_at: Option<i64> = row.try_get("checked_at")?;
        let attempted_at = row.try_get("attempted_at")?;
        let error: Option<String> = row.try_get("billing_error")?;
        let reserve: f64 = row.try_get("reserve")?;
        let manual: f64 = row.try_get("manual_multiplier")?;
        let provider: &str = row.try_get("billing_provider")?;
        let stale = checked_at.is_some_and(|t| at.saturating_sub(t) >= 2 * SYNC_SECONDS);
        // A transient sync error may expire a price, never turn known debt into usable credit.
        let blocked_reason = if error.as_deref() == Some("invalid_credentials") {
            Some("invalid_credentials")
        } else if quote.balance.is_some_and(|b| b <= reserve) {
            Some("low_balance")
        } else {
            None
        };
        let status = if provider == "none" {
            "disabled"
        } else if let Some(reason) = blocked_reason {
            reason
        } else if error.is_some() {
            "error"
        } else if stale {
            "stale"
        } else if checked_at.is_none() {
            "pending"
        } else {
            "ok"
        };
        let (multiplier, price_source) = if manual > 0.0 {
            (Some(manual), "manual")
        } else if checked_at.is_some()
            && !stale
            && error.is_none()
            && matches!(quote.source.as_str(), "usage" | "billing")
            && let Some(n) = quote.effective_ratio.filter(|n| n.is_finite() && *n >= 0.0)
        {
            (Some(n), "effective")
        } else {
            (None, "unknown")
        };
        Ok(Self {
            quote,
            checked_at,
            attempted_at,
            error,
            stale,
            status,
            blocked_reason,
            price_source,
            multiplier,
        })
    }
}
impl AppState {
    pub(crate) async fn refresh_billing(
        &self,
        id: i64,
        automatic: bool,
    ) -> Result<Billing, ApiError> {
        let _guard = self.runtime.work.claim(crate::monitor::Job::Billing(id))?;
        let (base,secret,provider,revision,version,last):(String,Vec<u8>,String,i64,i64,Option<i64>)=sqlx::query_as(
            "SELECT base_url,secret,billing_provider,revision,quote_version,attempted_at FROM upstreams WHERE id=$1 AND enabled=TRUE AND primary_enabled=TRUE")
            .bind(id).fetch_one(&self.db).await?;
        if provider == "none" {
            return Err(ApiError::bad("Choose a billing provider first"));
        }
        if automatic && last.is_some_and(|t| t > now() - SYNC_SECONDS) {
            return Err(ApiError::conflict("Already refreshed"));
        }
        let key = self.vault.open(&secret, &base)?;
        let result = billing::fetch(
            &crate::fleet::client_for(self, id, &base).await?,
            &base,
            &key,
            &provider,
        )
        .await;
        let at = now();
        let (quote, error) = match result {
            Ok(q) => (
                Some(serde_json::to_string(&q).map_err(|_| ApiError::internal())?),
                None,
            ),
            Err(code) => (None, Some(code)),
        };
        // Prevent late responses after a credential change. Do not bump the editor's revision.
        let row=sqlx::query("UPDATE upstreams SET quote=coalesce($1,quote),
            checked_at=coalesce($2,checked_at),attempted_at=$3,
            billing_error=CASE WHEN billing_error='invalid_credentials' AND $4 IS NOT NULL
                THEN billing_error ELSE $5 END, quote_version=quote_version+1
            WHERE id=$6 AND enabled=TRUE AND revision=$7 AND quote_version=$8
            RETURNING quote,billing_provider,checked_at,attempted_at,billing_error,reserve,manual_multiplier")
            .bind(&quote).bind(quote.is_some().then_some(at)).bind(at).bind(error).bind(error)
            .bind(id).bind(revision).bind(version).fetch_optional(&self.db).await?
            .ok_or_else(||ApiError::conflict("Upstream changed during sync"))?;
        Billing::read(&row, at)
    }
}

#[cfg(all(test, not(feature = "postgres")))]
mod tests {
    use super::*;
    #[tokio::test]
    async fn stale_or_failed_quotes_never_price_traffic_or_clear_a_reserve() {
        let home = tempfile::tempdir().unwrap();
        let (s, writer) = crate::initialize(home.path()).await.unwrap();
        let quote = serde_json::to_string(&Quote {
            balance: Some(10.0),
            currency: "USD".into(),
            effective_ratio: Some(0.0),
            source: "billing".into(),
            ..Quote::default()
        })
        .unwrap();
        let make = |manual: f64, error: Option<&'static str>| {
            sqlx::query("SELECT ? AS quote,1000 AS checked_at,1000 AS attempted_at,
                ? AS billing_error,10.0 AS reserve,? AS manual_multiplier,'sub2api' AS billing_provider")
                .bind(&quote).bind(error).bind(manual).fetch_one(&s.db)
        };
        let valid = make(0.0, None).await.unwrap();
        assert_eq!(Billing::read(&valid, 1599).unwrap().multiplier, Some(0.0));
        let expired = Billing::read(&valid, 1600).unwrap();
        assert!(expired.stale && expired.multiplier.is_none());
        assert_eq!(expired.blocked_reason, Some("low_balance"));
        let failed = Billing::read(&make(0.0, Some("timeout")).await.unwrap(), 1001).unwrap();
        assert!(failed.multiplier.is_none());
        assert_eq!(failed.blocked_reason, Some("low_balance"));
        let invalid =
            Billing::read(&make(0.8, Some("invalid_credentials")).await.unwrap(), 1001).unwrap();
        assert_eq!(invalid.multiplier, Some(0.8));
        assert_eq!(invalid.blocked_reason, Some("invalid_credentials"));
        writer.abort();
    }
}
