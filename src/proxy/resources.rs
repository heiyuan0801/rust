//! Only handles issued to the authenticated downstream key are routable.
//! A handle pins the upstream and credential even if route priorities change.
use super::*;

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

#[derive(sqlx::FromRow, PartialEq)]
pub(super) struct Owner {
    upstream_id: i64,
    credential_id: i64,
    credential_hash: Vec<u8>,
    base_url: String,
    pub model: String,
    upstream_model: String,
}
impl Owner {
    pub fn matches(&self, c: &Candidate) -> bool {
        self.upstream_id == c.id
            && self.credential_id == c.credential_id
            && self.credential_hash == crate::secrets::hash(&c.api_key)
            && self.base_url == c.base_url
            && self.upstream_model == c.model
    }
}

fn unavailable() -> ApiError {
    ApiError::not_found("Resource unavailable to this key")
}

fn collect<'a>(v: &'a Value, refs: &mut Vec<(&'static str, &'a str)>) -> Result<(), ApiError> {
    if refs.len() > 64 {
        return Err(ApiError::bad("Too many resource references"));
    }
    match v {
        Value::Array(a) => {
            for x in a {
                collect(x, refs)?;
            }
        }
        Value::Object(o) => {
            if matches!(
                v["type"].as_str(),
                Some("item_reference" | "file_search" | "computer_use_preview")
            ) || !v["vector_store_ids"].is_null()
                || !v["container_id"].is_null()
            {
                return Err(ApiError::bad("Unsupported remote resource reference"));
            }
            for (k, x) in o {
                if x.is_null() {
                    continue;
                }
                match k.as_str() {
                    "file_id" | "fileId" => {
                        refs.push(("files", x.as_str().ok_or_else(unavailable)?))
                    }
                    "file_ids" | "fileIds" => {
                        for id in x.as_array().ok_or_else(unavailable)? {
                            refs.push(("files", id.as_str().ok_or_else(unavailable)?));
                            if refs.len() > 64 {
                                return Err(ApiError::bad("Too many resource references"));
                            }
                        }
                    }
                    "video_id" | "videoId" => {
                        refs.push(("videos", x.as_str().ok_or_else(unavailable)?))
                    }
                    "previous_response_id" => {
                        refs.push(("responses", x.as_str().ok_or_else(unavailable)?))
                    }
                    "previous_interaction_id" => {
                        refs.push(("interactions", x.as_str().ok_or_else(unavailable)?))
                    }
                    "fileUri" | "file_uri" | "cachedContent" | "cached_content"
                    | "conversation" | "vector_store_id" | "prompt_id" | "container" => {
                        return Err(ApiError::bad("Unsupported remote resource reference"));
                    }
                    // These are user-defined schemas/data, not executable provider fields.
                    "parameters" | "input_schema" | "metadata" | "response_format"
                    | "properties" => (),
                    "prompt" if x.is_object() && x["id"].is_string() => {
                        return Err(ApiError::bad("Stored prompts are not available"));
                    }
                    _ => collect(x, refs)?,
                }
            }
        }
        _ => (),
    }
    Ok(())
}

pub(super) async fn owner(
    state: &AppState,
    p: Principal,
    resource: Option<(&'static str, &str)>,
    body: &Value,
) -> Result<Option<Owner>, ApiError> {
    let mut refs = Vec::new();
    if let Some(r) = resource {
        refs.push(r);
    }
    collect(body, &mut refs)?;
    let mut first: Option<Owner> = None;
    for (kind, id) in refs {
        if !valid_id(id) {
            return Err(unavailable());
        }
        let item=sqlx::query_as::<_,Owner>(
            "SELECT upstream_id,credential_id,credential_hash,base_url,model,upstream_model FROM protocol_resources
             WHERE key_id=$1 AND group_id=$2 AND kind=$3 AND remote_id=$4")
            .bind(p.id).bind(p.group_id).bind(kind).bind(id)
            .fetch_optional(&state.db).await?.ok_or_else(unavailable)?;
        if first.as_ref().is_some_and(|x| *x != item) {
            return Err(unavailable());
        }
        first = Some(item);
    }
    Ok(first)
}

pub(super) struct Binding {
    db: crate::db::Pool,
    p: Principal,
    kind: &'static str,
    delete_id: Option<String>,
    owner: Owner,
}
impl Binding {
    pub fn for_request(r: &Relay, c: &Candidate, i: &Input, wire: Wire) -> Option<Self> {
        let kind = match i.endpoint {
            "/files" => "files",
            "/videos" | "/videos/{id}/remix" => "videos",
            "/interactions" => "interactions",
            RESPONSES if wire == Wire::Responses => "responses",
            _ if i.method == Method::DELETE => i.endpoint.split('/').nth(1)?,
            _ => return None,
        };
        Some(Self {
            db: r.state.db.clone(),
            p: r.principal,
            kind,
            delete_id: if i.method == Method::DELETE {
                Some(i.path.split('/').next_back()?.to_owned())
            } else {
                None
            },
            owner: Owner {
                upstream_id: c.id,
                credential_id: c.credential_id,
                credential_hash: crate::secrets::hash(&c.api_key).to_vec(),
                base_url: c.base_url.clone(),
                model: i.request.model.clone(),
                upstream_model: c.model.clone(),
            },
        })
    }
    pub async fn save(&self, v: &Value) -> Result<(), Outcome> {
        if self.delete_id.is_some() {
            return self.remove().await;
        }
        let id = v["response"]["id"]
            .as_str()
            .or_else(|| v["interaction"]["id"].as_str())
            .or_else(|| v["id"].as_str());
        let Some(id) = id.filter(|id| valid_id(id)) else {
            // Some compatible providers don't support stored Responses.
            return if self.kind == "responses" {
                Ok(())
            } else {
                Err(INVALID)
            };
        };
        let o = &self.owner;
        let result=sqlx::query(
            dialect!("INSERT INTO protocol_resources(kind,remote_id,key_id,group_id,upstream_id,credential_id,credential_hash,base_url,model,upstream_model)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(key_id,group_id,kind,remote_id) DO UPDATE SET created_at=unixepoch()
             WHERE protocol_resources.upstream_id=excluded.upstream_id AND protocol_resources.credential_id=excluded.credential_id AND
                   protocol_resources.credential_hash=excluded.credential_hash AND protocol_resources.base_url=excluded.base_url AND protocol_resources.model=excluded.model AND protocol_resources.upstream_model=excluded.upstream_model","INSERT INTO protocol_resources(kind,remote_id,key_id,group_id,upstream_id,credential_id,credential_hash,base_url,model,upstream_model)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(key_id,group_id,kind,remote_id) DO UPDATE SET created_at=floor(extract(epoch FROM clock_timestamp()))::bigint
             WHERE protocol_resources.upstream_id=excluded.upstream_id AND protocol_resources.credential_id=excluded.credential_id AND
                   protocol_resources.credential_hash=excluded.credential_hash AND protocol_resources.base_url=excluded.base_url AND protocol_resources.model=excluded.model AND protocol_resources.upstream_model=excluded.upstream_model"))
            .bind(self.kind).bind(id).bind(self.p.id).bind(self.p.group_id).bind(o.upstream_id)
            .bind(o.credential_id).bind(&o.credential_hash).bind(&o.base_url).bind(&o.model).bind(&o.upstream_model)
            .execute(&self.db).await.map_err(|_|INVALID)?;
        if result.rows_affected() != 1 {
            return Err(INVALID);
        }
        Ok(())
    }
    pub async fn remove(&self) -> Result<(), Outcome> {
        sqlx::query("DELETE FROM protocol_resources WHERE key_id=$1 AND group_id=$2 AND kind=$3 AND remote_id=$4 AND upstream_id=$5 AND credential_id=$6")
            .bind(self.p.id).bind(self.p.group_id).bind(self.kind).bind(&self.delete_id)
            .bind(self.owner.upstream_id).bind(self.owner.credential_id)
            .execute(&self.db).await.map_err(|_|INVALID)?;
        Ok(())
    }
}
#[derive(Deserialize)]
pub(super) struct ListOptions {
    model: String,
    limit: Option<usize>,
    after: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Handle {
    remote_id: String,
    created_at: i64,
    #[sqlx(flatten)]
    owner: Owner,
}

// A provider's own list can include files owned by other customers. Return
// only local handle metadata, filtered against the *current* routing plan.
pub(super) async fn list(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    uri: axum::http::Uri,
    axum::extract::Query(opts): axum::extract::Query<ListOptions>,
) -> Result<axum::Json<Value>, ApiError> {
    let kind = match uri.path() {
        "/files" => "files",
        "/videos" => "videos",
        _ => return Err(unavailable()),
    };
    let limit = opts.limit.unwrap_or(20);
    if limit == 0 || limit > 100 || opts.after.as_deref().is_some_and(|id| !valid_id(id)) {
        return Err(ApiError::bad("Invalid resource cursor or limit"));
    }
    let id = random_id();
    let plan = state.plan(p, &opts.model, "", &id).await?;
    let ticket = meter::authorize_resource(&state, p, &id, &opts.model).await?;
    let mut cursor = opts.after.unwrap_or_default();
    let mut data = Vec::new();
    while data.len() <= limit {
        let rows=sqlx::query_as::<_,Handle>("SELECT remote_id,created_at,upstream_id,credential_id,credential_hash,
            base_url,model,upstream_model FROM protocol_resources WHERE key_id=$1 AND group_id=$2 AND kind=$3 AND model=$4
            AND remote_id>$5 ORDER BY remote_id LIMIT 128").bind(p.id).bind(p.group_id).bind(kind).bind(&opts.model)
            .bind(&cursor).fetch_all(&state.db).await?;
        let last = rows.len() < 128;
        for row in rows {
            cursor = row.remote_id;
            if plan.iter().any(|c| row.owner.matches(c)) {
                data.push(json!({"id":cursor,"created_at":row.created_at,"object":if kind=="files"{"file"}else{"video"},"model":opts.model}));
                if data.len() > limit {
                    break;
                }
            }
        }
        if last {
            break;
        }
    }
    let more = data.len() > limit;
    data.truncate(limit);
    ticket.finish(0, None, 200).await?;
    Ok(axum::Json(
        json!({"object":"list","data":data,"has_more":more,
        "first_id":data.first().map(|v|&v["id"]),"last_id":data.last().map(|v|&v["id"])}),
    ))
}
