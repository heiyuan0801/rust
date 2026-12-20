//! Prices are converted to fixed-point integers before multiplication.
//! Each request rounds exactly once per amount, to a billionth of a dollar.
use super::usage::Usage;
use crate::ApiError;
use serde::{Deserialize, Serialize};

pub(super) fn one() -> f64 {
    1.0
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub(crate) struct Price {
    pub model: String,
    pub input: Option<f64>,
    pub output: Option<f64>,
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
    pub per_request: Option<f64>,
    #[serde(default = "one")]
    pub sale_multiplier: f64,
}

pub(super) fn valid_sale(n: f64) -> bool {
    (0.0..=1000.0).contains(&n) && (n == 0.0 || n >= 0.000001)
}

fn micros(x: f64) -> i128 {
    (x * 1_000_000.0).round() as i128
}

pub(super) fn nanos(x: f64) -> i64 {
    (x * 1_000_000_000.0).round() as i64
}
pub(super) fn dollars(n: i64) -> f64 {
    n as f64 / 1_000_000_000.0
}

impl Price {
    pub(crate) fn validate(&self) -> Result<(), ApiError> {
        if self.model.trim().is_empty()
            || self.model.trim() != self.model
            || self.model.len() > 512
            || self.model.chars().any(char::is_control)
        {
            return Err(ApiError::bad("Invalid model name"));
        }
        if self.input.is_some() != self.output.is_some()
            || (self.input.is_none()
                && (self.per_request.is_none()
                    || self.cache_read.is_some()
                    || self.cache_write.is_some()))
        {
            return Err(ApiError::bad(
                "Specify input and output or a fixed per_request price",
            ));
        }
        if !valid_sale(self.sale_multiplier)
            || [
                self.input,
                self.output,
                self.cache_read,
                self.cache_write,
                self.per_request,
            ]
            .into_iter()
            .flatten()
            .any(|n| !(0.0..=1_000_000.0).contains(&n) || (n > 0.0 && n < 0.000001))
        {
            return Err(ApiError::bad("Invalid price or sale multiplier"));
        }
        Ok(())
    }
    fn rates(&self) -> [i128; 4] {
        let input = self.input.unwrap_or_default();
        [
            input,
            self.output.unwrap_or_default(),
            self.cache_read.unwrap_or(input),
            self.cache_write.unwrap_or(input),
        ]
        .map(micros)
    }
    pub(crate) fn metered(&self) -> bool {
        self.rates().iter().any(|r| *r > 0)
    }
    fn amount(&self, portions: [i64; 4], multiplier: f64) -> Option<i64> {
        if !(0.0..=1_000_000_000.0).contains(&multiplier) {
            return None;
        }
        let variable: i128 = self
            .rates()
            .into_iter()
            .zip(portions)
            .map(|(rate, tokens)| rate * i128::from(tokens))
            .sum();
        let fixed = micros(self.per_request.unwrap_or(0.0)) * 1_000_000;
        // Each of the key and model factors can use six decimal places.
        let factor = (multiplier * 1e12).round() as i128;
        let scaled = (variable + fixed).checked_mul(factor)?;
        i64::try_from(scaled.checked_add(500_000_000_000_000)? / 1_000_000_000_000_000).ok()
    }
    pub(super) fn charge(&self, u: &Usage, multiplier: f64) -> Option<i64> {
        if self.metered() {
            let parts = [
                u.input?,
                u.output?,
                u.read.unwrap_or(0),
                u.write.unwrap_or(0),
            ];
            if parts.iter().sum::<i64>() != u.total()? {
                return None;
            }
            self.amount(parts, multiplier)
        } else {
            self.amount([0; 4], multiplier)
        }
    }
    pub(crate) fn predicted(&self, input: i64, output: i64, multiplier: f64) -> Option<i64> {
        self.amount([input, output, 0, 0], multiplier)
    }
    pub(super) fn reserve(&self, input: i64, output: i64, sale: f64) -> Result<i64, ApiError> {
        let mut parts = [0, output, 0, 0];
        let rates = self.rates();
        let priciest = [0, 2, 3].into_iter().max_by_key(|&i| rates[i]).unwrap();
        parts[priciest] = input;
        self.amount(parts, sale)
            .ok_or_else(|| ApiError::bad("Estimated charge exceeds supported range"))
    }
}
