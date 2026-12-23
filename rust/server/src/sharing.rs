//! Share-link capabilities for private-space and temporary-room items.

use axum::{
    Extension, Json,
    extract::{Path, Query, Request, State, rejection::PathRejection},
    http::{HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::Engine as _;
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::{
    ApiError, ApiResult, App, RequestContext, account_session, db, downloads, now, origin_for,
    password, read_json, rooms,
};

struct Shared {
    item: db::Item,
    file: db::StoredFile,
    expires_at: Option<i64>,
    max_views: Option<i64>,
    views: i64,
}

struct SharedBundle {
    title: Option<String>,
    entries: Vec<(String, db::Item)>,
    total_count: i64,
    expires_at: Option<i64>,
    max_views: Option<i64>,
    views: i64,
}

enum OpenedPublic {
    Single(Box<Shared>),
    Bundle(SharedBundle),
}

struct ActiveShareRow {
    id: String,
    kind: String,
    title: Option<String>,
    item_id: String,
    space_id: String,
    created_by: Option<String>,
    expires_at: Option<i64>,
    max_views: Option<i64>,
    views: i64,
    revoked: i64,
    ticket_hash: Option<String>,
    ticket_expires: Option<i64>,
}

const SINGLE_TICKET_TTL_MS: i64 = 600_000;
const BUNDLE_TICKET_TTL_MS: i64 = 1_800_000;

fn short_token() -> ApiResult<String> {
    rooms::random_chars(b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")
}

fn random_entry_id() -> ApiResult<String> {
    let mut bytes = [0u8; 6];
    getrandom::fill(&mut bytes).map_err(ApiError::internal)?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

fn valid_entry_id(raw: &str) -> bool {
    (1..=32).contains(&raw.len())
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn public_limit(app: &App, context: &RequestContext, raw: &str) -> ApiResult<()> {
    app.limit("share:ip", &context.ip, app.config().rate_auth)?;
    app.limit(
        "share:link",
        &format!("{}:{}", password::hash(raw), context.ip),
        app.config().rate_upload,
    )
}

fn asset_limit(app: &App, context: &RequestContext, raw: &str) -> ApiResult<()> {
    app.limit(
        "share-asset:link",
        &format!("{}:{}", password::hash(raw), context.ip),
        app.config().rate_general,
    )
}

fn write_limit(app: &App, context: &RequestContext, room: bool) -> ApiResult<()> {
    let (ip, user, count) = if room {
        ("room-write:ip", "room-write:user", app.config().rate_room)
    } else {
        ("write:ip", "write:user", app.config().rate_upload)
    };
    app.limit(ip, &context.ip, count)?;
    if let Some(auth) = &context.auth {
        app.limit(user, &auth.account.user.id, count)?;
    }
    Ok(())
}

fn share_hash(raw: &str) -> String {
    password::hash(raw)
}

fn valid_token(raw: &str) -> bool {
    (raw.len() == 6 && raw.bytes().all(|byte| byte.is_ascii_alphanumeric()))
        || (raw.len() == 43
            && raw
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')))
}

fn public_share_item_value(item: &db::Item) -> ApiResult<crate::js::Value> {
    let mut value = crate::js::to_value(item)?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| ApiError::internal("item"))?;
    for key in [
        "id",
        "spaceId",
        "userId",
        "updatedAt",
        "group",
        "device",
        "storedBytes",
        "fileKey",
        "thumbnailKey",
    ] {
        object.remove(key);
    }
    Ok(value)
}

fn public_share_item(shared: &Shared) -> ApiResult<crate::js::Value> {
    public_share_item_value(&shared.item)
}

fn clean_share_title(value: Option<&crate::js::Value>) -> ApiResult<Option<String>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if matches!(value, crate::js::Value::Null) {
        return Ok(None);
    }
    let Some(raw) = value.as_js_str() else {
        return Err(ApiError::INVALID_INPUT);
    };
    let decoded = raw.decoded();
    let normalized: String = decoded.nfc().collect();
    let collapsed = normalized
        .split(crate::js_space)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() {
        return Ok(None);
    }
    if collapsed.chars().count() > 80
        || collapsed
            .chars()
            .any(|ch| ch as u32 <= 0x1f || (0x7f..=0x9f).contains(&(ch as u32)))
    {
        return Err(ApiError::INVALID_INPUT);
    }
    Ok(Some(collapsed))
}

fn expires_at(raw: &str, time: i64) -> ApiResult<Option<i64>> {
    if raw == "never" {
        return Ok(None);
    }
    let (number, unit) = if let Some(number) = raw.strip_suffix("mo") {
        (number, "mo")
    } else if let Some(number) = raw.strip_suffix('h') {
        (number, "h")
    } else if let Some(number) = raw.strip_suffix('d') {
        (number, "d")
    } else {
        return Err(ApiError::INVALID_INPUT);
    };
    if number.is_empty() || number.len() > 5 || !number.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(ApiError::INVALID_INPUT);
    }
    let number: i64 = number.parse().map_err(|_| ApiError::INVALID_INPUT)?;
    if number < 1 {
        return Err(ApiError::INVALID_INPUT);
    }
    let hours = match unit {
        "h" => number,
        "d" => number * 24,
        "mo" => number * 720,
        _ => return Err(ApiError::INVALID_INPUT),
    };
    if hours > 3650 * 24 {
        return Err(ApiError::INVALID_INPUT);
    }
    Ok(Some(time + hours * 3_600_000))
}

async fn load_private(
    app: &App,
    context: &RequestContext,
    space_id: &str,
    item_id: &str,
    write: bool,
) -> ApiResult<(db::Space, db::Item)> {
    let user_id = context.require_auth()?.account.user.id.clone();
    let scope = space_id.to_owned();
    let item = item_id.to_owned();
    app.db
        .run(move |db| {
            let space = db::space(db, &scope, &user_id, write)?;
            let item = db::item_by_id(db, &item, now())?
                .filter(|item| item.space_id == scope)
                .ok_or(ApiError::NOT_FOUND)?;
            Ok((space, item))
        })
        .await
}

async fn load_room_item(app: &App, token: &str, item_id: &str) -> ApiResult<(db::Space, db::Item)> {
    let space = rooms::load_room(app, token).await?;
    let id = item_id.to_owned();
    let space_id = space.id.clone();
    let item = app.db.run(move |db| db::item_by_id(db, &id, now())).await?;
    let item = item
        .filter(|item| item.space_id == space_id)
        .ok_or(ApiError::NOT_FOUND)?;
    Ok((space, item))
}

async fn can_manage_private(
    _app: &App,
    context: &RequestContext,
    space: &db::Space,
    item: &db::Item,
) -> ApiResult<()> {
    let user_id = context.require_auth()?.account.user.id.clone();
    if item.user_id.as_deref() != Some(user_id.as_str())
        && space.owner_id.as_deref() != Some(user_id.as_str())
    {
        return Err(ApiError::new(403, "FORBIDDEN"));
    }
    Ok(())
}

async fn create_inner(
    app: App,
    context: RequestContext,
    space: db::Space,
    item: db::Item,
    request: Request,
) -> ApiResult<(StatusCode, Json<Value>)> {
    if space.room_key.is_none() {
        can_manage_private(&app, &context, &space, &item).await?;
    }
    let body = read_json(request, 2048).await?;
    let expires = body
        .get("expiresIn")
        .and_then(crate::js::Value::as_str)
        .ok_or(ApiError::INVALID_INPUT)?;
    let max_views = match body.get("maxViews") {
        None | Some(crate::js::Value::Null) => None,
        Some(value) => Some(
            value
                .as_i64()
                .filter(|value| (1..=1_000_000).contains(value))
                .ok_or(ApiError::INVALID_INPUT)?,
        ),
    };
    let time = now();
    let expires_at = expires_at(expires, time)?;
    let creator = context
        .auth
        .as_ref()
        .map(|auth| auth.account.user.id.clone());
    let item_id = item.id.clone();
    let space_id = space.id.clone();
    let origin = origin_for(&app, &context);
    for _ in 0..12 {
        let raw = short_token()?;
        let share_id = Uuid::new_v4().to_string();
        let inserted = app.db.run({
            let hash = share_hash(&raw); let db_raw = raw.clone(); let share_id = share_id.clone(); let item_id = item_id.clone(); let space_id = space_id.clone(); let creator = creator.clone();
            move |db| Ok(db.execute(
                "INSERT INTO shares (id,tokenHash,itemId,spaceId,createdBy,expiresAt,maxViews,views,revoked,createdAt,downloadTicketHash,downloadTicketExpiresAt,copyToken)
                 VALUES (?,?,?,?,?,?,?,0,0,?,NULL,NULL,?)",
                rusqlite::params![share_id, hash, item_id, space_id, creator, expires_at, max_views, time, db_raw],
            )?)
        }).await;
        match inserted {
            Ok(_) => {
                let mut output = json!({ "id": share_id, "itemId": item.id, "expiresAt": expires_at, "maxViews": max_views,
                    "views": 0, "revoked": 0, "createdAt": time, "token": raw,
                    "url": format!("{origin}/s/{raw}") });
                if item.kind == "file" || item.kind == "text" {
                    output["directUrl"] = format!("{origin}/d/{raw}").into();
                }
                return Ok((StatusCode::CREATED, Json(output)));
            }
            Err(error) if error.code == "INTERNAL_ERROR" => continue,
            Err(error) => return Err(error),
        }
    }
    Err(ApiError::new(503, "UNAVAILABLE"))
}

pub async fn create_private(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
    request: Request,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Path((space_id, item_id)) = path.map_err(|_| ApiError::NOT_FOUND)?;
    let (space, item) = load_private(&app, &context, &space_id, &item_id, true).await?;
    write_limit(&app, &context, false)?;
    create_inner(app, context, space, item, request).await
}

pub async fn create_room(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
    request: Request,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Path((token, item_id)) = path.map_err(|_| ApiError::NOT_FOUND)?;
    let (space, item) = load_room_item(&app, &token, &item_id).await?;
    write_limit(&app, &context, true)?;
    create_inner(app, context, space, item, request).await
}

async fn create_bundle_inner(
    app: App,
    context: RequestContext,
    space: db::Space,
    request: Request,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let body = read_json(request, 65_536).await?;
    let raw_ids = body
        .get("itemIds")
        .and_then(crate::js::Value::as_array)
        .filter(|items| !items.is_empty())
        .ok_or(ApiError::INVALID_INPUT)?;
    let mut seen = HashSet::with_capacity(raw_ids.len());
    let mut item_ids = Vec::with_capacity(raw_ids.len());
    for entry in raw_ids {
        let Some(id) = entry.as_str().filter(|value| !value.is_empty()) else {
            return Err(ApiError::INVALID_INPUT);
        };
        if seen.insert(id.to_owned()) {
            item_ids.push(id.to_owned());
        }
    }
    let max_share_items = app.config().max_share_items;
    if item_ids.len() as i64 > max_share_items {
        return Err(ApiError::new(400, "SHARE_ITEM_LIMIT")
            .with_detail("limit", max_share_items.to_string()));
    }
    let expires = body
        .get("expiresIn")
        .and_then(crate::js::Value::as_str)
        .ok_or(ApiError::INVALID_INPUT)?;
    let max_views = match body.get("maxViews") {
        None | Some(crate::js::Value::Null) => None,
        Some(value) => Some(
            value
                .as_i64()
                .filter(|value| (1..=1_000_000).contains(value))
                .ok_or(ApiError::INVALID_INPUT)?,
        ),
    };
    let title = clean_share_title(body.get("title"))?;
    let time = now();
    let expires_at = expires_at(expires, time)?;
    let scope = space.id.clone();
    let ids_for_load = item_ids.clone();
    let items = app
        .db
        .run(move |db| {
            let mut loaded = Vec::with_capacity(ids_for_load.len());
            for id in ids_for_load {
                let item = db::item_by_id(db, &id, time)?
                    .filter(|item| item.space_id == scope)
                    .ok_or(ApiError::NOT_FOUND)?;
                loaded.push(item);
            }
            Ok(loaded)
        })
        .await?;
    if space.room_key.is_none() {
        for item in &items {
            can_manage_private(&app, &context, &space, item).await?;
        }
    }
    let creator = context
        .auth
        .as_ref()
        .map(|auth| auth.account.user.id.clone());
    let space_id = space.id.clone();
    let origin = origin_for(&app, &context);
    if items.len() == 1 {
        let item = &items[0];
        let item_id = item.id.clone();
        for _ in 0..12 {
            let raw = short_token()?;
            let share_id = Uuid::new_v4().to_string();
            let inserted = app.db.run({
                let hash = share_hash(&raw);
                let db_raw = raw.clone();
                let share_id = share_id.clone();
                let item_id = item_id.clone();
                let space_id = space_id.clone();
                let creator = creator.clone();
                move |db| {
                    Ok(db.execute(
                        "INSERT INTO shares (id,tokenHash,itemId,spaceId,createdBy,expiresAt,maxViews,views,revoked,createdAt,downloadTicketHash,downloadTicketExpiresAt,copyToken,kind,title)
                         VALUES (?,?,?,?,?,?,?,0,0,?,NULL,NULL,?,'single',NULL)",
                        rusqlite::params![share_id, hash, item_id, space_id, creator, expires_at, max_views, time, db_raw],
                    )?)
                }
            }).await;
            match inserted {
                Ok(_) => {
                    let mut output = json!({
                        "id": share_id, "kind": "single", "itemId": item.id, "itemCount": 1,
                        "expiresAt": expires_at, "maxViews": max_views,
                        "views": 0, "revoked": 0, "createdAt": time, "token": raw,
                        "url": format!("{origin}/s/{raw}")
                    });
                    if item.kind == "file" || item.kind == "text" {
                        output["directUrl"] = format!("{origin}/d/{raw}").into();
                    }
                    return Ok((StatusCode::CREATED, Json(output)));
                }
                Err(error) if error.code == "INTERNAL_ERROR" => continue,
                Err(error) => return Err(error),
            }
        }
        return Err(ApiError::new(503, "UNAVAILABLE"));
    }
    let mut used_entries = HashSet::with_capacity(items.len());
    let mut bundle_items = Vec::with_capacity(items.len());
    for (position, item) in items.iter().enumerate() {
        let mut entry_id = random_entry_id()?;
        while !used_entries.insert(entry_id.clone()) {
            entry_id = random_entry_id()?;
        }
        bundle_items.push((entry_id, item.id.clone(), position as i64));
    }
    let item_count = bundle_items.len();
    for _ in 0..12 {
        let raw = short_token()?;
        let share_id = Uuid::new_v4().to_string();
        let inserted = app
            .db
            .run({
                let hash = share_hash(&raw);
                let db_raw = raw.clone();
                let share_id = share_id.clone();
                let space_id = space_id.clone();
                let creator = creator.clone();
                let title = title.clone();
                let entries = bundle_items.clone();
                move |db| {
                    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                    tx.execute(
                        "INSERT INTO shares (id,tokenHash,itemId,spaceId,createdBy,expiresAt,maxViews,views,revoked,createdAt,downloadTicketHash,downloadTicketExpiresAt,copyToken,kind,title)
                         VALUES (?,?,'',?,?,?,?,0,0,?,NULL,NULL,?,'bundle',?)",
                        rusqlite::params![share_id, hash, space_id, creator, expires_at, max_views, time, db_raw, title],
                    )?;
                    {
                        let mut stmt = tx.prepare(
                            "INSERT INTO share_items (shareId,entryId,itemId,position) VALUES (?,?,?,?)",
                        )?;
                        for (entry_id, item_id, position) in entries {
                            stmt.execute(rusqlite::params![share_id, entry_id, item_id, position])?;
                        }
                    }
                    tx.commit()?;
                    Ok(())
                }
            })
            .await;
        match inserted {
            Ok(()) => {
                return Ok((
                    StatusCode::CREATED,
                    Json(json!({
                        "id": share_id, "kind": "bundle", "itemId": "", "itemCount": item_count, "title": title,
                        "expiresAt": expires_at, "maxViews": max_views,
                        "views": 0, "revoked": 0, "createdAt": time, "token": raw,
                        "url": format!("{origin}/s/{raw}")
                    })),
                ));
            }
            Err(error) if error.code == "INTERNAL_ERROR" => continue,
            Err(error) => return Err(error),
        }
    }
    Err(ApiError::new(503, "UNAVAILABLE"))
}

pub async fn create_bundle_private(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
    request: Request,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Path(space_id) = path.map_err(|_| ApiError::NOT_FOUND)?;
    let user_id = context.require_auth()?.account.user.id.clone();
    let scope = space_id.clone();
    let space = app
        .db
        .run(move |db| db::space(db, &scope, &user_id, true))
        .await?;
    write_limit(&app, &context, false)?;
    create_bundle_inner(app, context, space, request).await
}

pub async fn create_bundle_room(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
    request: Request,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Path(token) = path.map_err(|_| ApiError::NOT_FOUND)?;
    let space = rooms::load_room(&app, &token).await?;
    write_limit(&app, &context, true)?;
    create_bundle_inner(app, context, space, request).await
}

pub async fn list_private(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
) -> ApiResult<Json<Value>> {
    let Path((space_id, item_id)) = path.map_err(|_| ApiError::NOT_FOUND)?;
    let (space, item) = load_private(&app, &context, &space_id, &item_id, false).await?;
    can_manage_private(&app, &context, &space, &item).await?;
    list_for_item(&app, &item.id).await
}

pub async fn list_room(
    State(app): State<App>,
    Extension(_context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
) -> ApiResult<Json<Value>> {
    let Path((token, item_id)) = path.map_err(|_| ApiError::NOT_FOUND)?;
    let (_, item) = load_room_item(&app, &token, &item_id).await?;
    list_for_item(&app, &item.id).await
}

async fn list_for_item(app: &App, item_id: &str) -> ApiResult<Json<Value>> {
    let id = item_id.to_owned();
    let shares = app.db.run(move |db| {
        let mut statement = db.prepare("SELECT id,itemId,expiresAt,maxViews,views,revoked,createdAt FROM shares WHERE itemId=? AND kind='single' ORDER BY createdAt DESC,id DESC")?;
        Ok(statement.query_map([id], |row| Ok(json!({
            "id": row.get::<_, String>(0)?, "itemId": row.get::<_, String>(1)?, "expiresAt": row.get::<_, Option<i64>>(2)?,
            "maxViews": row.get::<_, Option<i64>>(3)?, "views": row.get::<_, i64>(4)?, "revoked": row.get::<_, i64>(5)?, "createdAt": row.get::<_, i64>(6)?,
        })))?.collect::<rusqlite::Result<Vec<_>>>()?)
    }).await?;
    Ok(Json(json!({ "shares": shares })))
}

pub async fn revoke_private(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
) -> ApiResult<StatusCode> {
    revoke_resource(app, context, path, false).await
}

pub async fn revoke_room(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
) -> ApiResult<StatusCode> {
    revoke_resource(app, context, path, true).await
}

async fn revoke_resource(
    app: App,
    context: RequestContext,
    path: Result<Path<(String, String)>, PathRejection>,
    room: bool,
) -> ApiResult<StatusCode> {
    let Path((resource, share_id)) = path.map_err(|_| ApiError::NOT_FOUND)?;
    let space = if room {
        rooms::load_room(&app, &resource).await?
    } else {
        let user_id = context.require_auth()?.account.user.id.clone();
        let id = resource.clone();
        app.db
            .run(move |db| db::space(db, &id, &user_id, true))
            .await?
    };
    let space_id = space.id.clone();
    if !room {
        let id = share_id.clone();
        let scope = space_id.clone();
        let (kind, created_by, item_exists, item_author): (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = app
            .db
            .run(move |db| {
                Ok(db
                    .query_row(
                        "SELECT s.kind,s.createdBy,i.id,i.userId FROM shares s LEFT JOIN items i ON i.id=s.itemId WHERE s.id=? AND s.spaceId=?",
                        rusqlite::params![id, scope],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                    .optional()?)
            })
            .await?
            .ok_or(ApiError::NOT_FOUND)?;
        if kind == "single" && item_exists.is_none() {
            return Err(ApiError::NOT_FOUND);
        }
        let author = if kind == "bundle" {
            created_by
        } else {
            item_author
        };
        let caller = &context.require_auth()?.account.user.id;
        if author.as_deref() != Some(caller.as_str())
            && space.owner_id.as_deref() != Some(caller.as_str())
        {
            return Err(ApiError::new(403, "FORBIDDEN"));
        }
    }
    write_limit(&app, &context, room)?;
    let id = share_id.clone();
    let changed = app
        .db
        .run(move |db| {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let changed = tx.execute(
                "UPDATE shares SET revoked=1,downloadTicketHash=NULL,downloadTicketExpiresAt=NULL WHERE id=? AND spaceId=?",
                rusqlite::params![id, space_id],
            )?;
            if changed > 0 {
                tx.execute("DELETE FROM share_tickets WHERE shareId=?", [&id])?;
            }
            tx.commit()?;
            Ok(changed)
        })
        .await?;
    if changed == 0 {
        return Err(ApiError::NOT_FOUND);
    }
    Ok(StatusCode::NO_CONTENT)
}

// Managed views reveal source content only while the creator can still read it.
const MANAGED_SELECT: &str = "SELECT s.id,s.itemId,s.expiresAt,s.maxViews,s.views,s.revoked,s.createdAt,s.copyToken,
    s.kind,s.title,
    CASE WHEN s.kind='bundle' THEN (SELECT COUNT(*) FROM share_items si WHERE si.shareId=s.id) ELSE 1 END,
    CASE WHEN s.kind='bundle' THEN (SELECT COUNT(*) FROM share_items si JOIN items bi ON bi.id=si.itemId WHERE si.shareId=s.id AND bi.spaceId=s.spaceId AND (bi.expiresAt IS NULL OR bi.expiresAt>?4)) ELSE CASE WHEN i.id IS NOT NULL AND (i.expiresAt IS NULL OR i.expiresAt>?4) THEN 1 ELSE 0 END END,
    i.id,i.kind,i.filename,i.text,i.expiresAt,sp.id,sp.name,sp.expiresAt,sp.closedAt,
    (sp.roomKey IS NOT NULL OR sp.ownerId=?1 OR EXISTS(SELECT 1 FROM members m WHERE m.spaceId=sp.id AND m.userId=?1))
    FROM shares s
    LEFT JOIN items i ON i.id = CASE
      WHEN s.kind='bundle' THEN (
        SELECT si.itemId FROM share_items si JOIN items bi ON bi.id=si.itemId
        WHERE si.shareId=s.id AND bi.spaceId=s.spaceId AND (bi.expiresAt IS NULL OR bi.expiresAt>?4)
        ORDER BY si.position ASC LIMIT 1
      )
      ELSE s.itemId
    END
    LEFT JOIN spaces sp ON sp.id=s.spaceId";

fn managed_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<(Value, Option<String>)> {
    let expires: Option<i64> = row.get(2)?;
    let max_views: Option<i64> = row.get(3)?;
    let views: i64 = row.get(4)?;
    let revoked: i64 = row.get(5)?;
    let created: i64 = row.get(6)?;
    let copy: Option<String> = row.get(7)?;
    let share_kind: String = row.get(8)?;
    let title: Option<String> = db::optional_text(row, 9)?;
    let item_count: i64 = row.get(10)?;
    let available_count: i64 = row.get(11)?;
    let item_id: Option<String> = row.get(12)?;
    let kind: Option<String> = row.get(13)?;
    let filename: Option<String> = db::optional_text(row, 14)?;
    let text: Option<String> = db::optional_text(row, 15)?;
    let item_expires: Option<i64> = row.get(16)?;
    let space_id: Option<String> = row.get(17)?;
    let space_name: Option<String> = db::optional_text(row, 18)?;
    let space_expires: Option<i64> = row.get(19)?;
    let closed: Option<i64> = row.get(20)?;
    let visible: Option<bool> = row.get(21)?;
    let is_bundle = share_kind == "bundle";
    let space_unavailable = space_id.is_none()
        || visible != Some(true)
        || space_expires.is_some_and(|t| t <= now())
        || closed.is_some();
    let unavailable = space_unavailable
        || if is_bundle {
            available_count <= 0
        } else {
            item_id.is_none() || item_expires.is_some_and(|t| t <= now())
        };
    let state = if revoked != 0 {
        "revoked"
    } else if unavailable {
        "source_unavailable"
    } else if expires.is_some_and(|t| t <= now()) {
        "expired"
    } else if max_views.is_some_and(|n| views >= n) {
        "exhausted"
    } else {
        "active"
    };
    let first_item_name = if kind.as_deref() == Some("file") {
        filename
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "未命名文件".into())
    } else {
        let name = text
            .unwrap_or_default()
            .split(crate::js_space)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let name = String::from_utf16_lossy(&name.encode_utf16().take(80).collect::<Vec<_>>());
        if name.is_empty() {
            "文本条目".into()
        } else {
            name
        }
    };
    let source_name = if unavailable {
        None
    } else if is_bundle {
        Some(match &title {
            Some(value) if !value.is_empty() => value.clone(),
            _ if available_count > 1 => format!("{first_item_name} 等 {available_count} 项"),
            _ => first_item_name,
        })
    } else {
        Some(first_item_name)
    };
    let mut output = json!({
        "id": row.get::<_, String>(0)?, "itemId": row.get::<_, String>(1)?, "expiresAt": expires, "maxViews": max_views,
        "views": views, "revoked": revoked, "createdAt": created,
        "state": state, "copyStatus": if state != "active" { "unavailable" } else if copy.is_some() { "available" } else { "legacy" },
        "sourceName": source_name, "sourceKind": if unavailable { None } else if is_bundle { Some("bundle".to_owned()) } else { kind },
        "spaceName": if visible == Some(true) { space_name } else { None }
    });
    if is_bundle {
        output["kind"] = json!("bundle");
        output["title"] = json!(title);
        output["itemCount"] = json!(item_count);
        output["availableCount"] = json!(available_count);
    }
    Ok((output, copy))
}
fn purge_invalid_shares(db: &rusqlite::Connection, user: &str) -> ApiResult<()> {
    db.execute(
        "DELETE FROM shares WHERE createdBy=?1 AND (expiresAt<=?2 OR NOT EXISTS (
            SELECT 1 FROM spaces sp WHERE sp.id=shares.spaceId
              AND (sp.expiresAt IS NULL OR sp.expiresAt>?2) AND sp.closedAt IS NULL
              AND (shares.createdBy IS NULL OR sp.roomKey IS NOT NULL OR (
                EXISTS (SELECT 1 FROM users u WHERE u.id=shares.createdBy AND u.disabled=0)
                AND (sp.ownerId=shares.createdBy OR EXISTS(SELECT 1 FROM members m WHERE m.spaceId=sp.id AND m.userId=shares.createdBy))
              ))
        ) OR (
            shares.kind='single' AND NOT EXISTS (
                SELECT 1 FROM items i WHERE i.id=shares.itemId AND i.spaceId=shares.spaceId AND (i.expiresAt IS NULL OR i.expiresAt>?2)
            )
        ) OR (
            shares.kind='bundle' AND NOT EXISTS (
                SELECT 1 FROM share_items si JOIN items i ON i.id=si.itemId
                WHERE si.shareId=shares.id AND i.spaceId=shares.spaceId AND (i.expiresAt IS NULL OR i.expiresAt>?2)
            )
        ))",
        rusqlite::params![user, now()],
    )?;
    Ok(())
}
pub async fn managed_shares(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let user = account_session(&context)?.account.user.id.clone();
    let cursor = match query.get("cursor").filter(|value| !value.is_empty()) {
        None => None,
        Some(value) => {
            let (time, id) = value.split_once(':').ok_or(ApiError::INVALID_INPUT)?;
            if time.is_empty()
                || time.len() > 16
                || !time.bytes().all(|b| b.is_ascii_digit())
                || id.is_empty()
                || id.len() > 64
                || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err(ApiError::INVALID_INPUT);
            }
            let time: i64 = time.parse().map_err(|_| ApiError::INVALID_INPUT)?;
            if time >= 1_i64 << 53 {
                return Err(ApiError::INVALID_INPUT);
            }
            Some((time, id.to_owned()))
        }
    };
    let rows = app.db.run(move |db| {
        purge_invalid_shares(db, &user)?;
        let time = now();
        let (created, id) = cursor.unwrap_or((i64::MAX, "~".into()));
        let query = format!("{MANAGED_SELECT} WHERE s.createdBy=?1 AND (s.createdAt<?2 OR (s.createdAt=?2 AND s.id<?3)) ORDER BY s.createdAt DESC,s.id DESC LIMIT 51");
        let mut statement = db.prepare(&query)?;
        Ok(statement.query_map(rusqlite::params![user,created,id,time], managed_row)?.map(|row| row.map(|(value,_)| value)).collect::<rusqlite::Result<Vec<_>>>()?)
    }).await?;
    let next = if rows.len() > 50 {
        Some(format!(
            "{}:{}",
            rows[49]["createdAt"].as_i64().unwrap(),
            rows[49]["id"].as_str().unwrap()
        ))
    } else {
        None
    };
    let rows: Vec<_> = rows.into_iter().take(50).collect();
    Ok(Json(json!({ "shares": rows, "nextCursor": next })))
}
pub async fn managed_link(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
) -> ApiResult<Json<Value>> {
    let user = account_session(&context)?.account.user.id.clone();
    let Path(id) = path.map_err(|_| ApiError::NOT_FOUND)?;
    manage_limit(&app, &context)?;
    let (view, token) = app
        .db
        .run(move |db| {
            let time = now();
            Ok(db
                .query_row(
                    &format!("{MANAGED_SELECT} WHERE s.id=?2 AND s.createdBy=?1"),
                    rusqlite::params![user, id, "", time],
                    managed_row,
                )
                .optional()?)
        })
        .await?
        .ok_or(ApiError::NOT_FOUND)?;
    if view["state"] != "active" {
        return Err(ApiError::NOT_FOUND);
    }
    let token = token.ok_or(ApiError::NOT_FOUND)?;
    let origin = origin_for(&app, &context);
    let mut result = json!({ "url": format!("{origin}/s/{token}") });
    if matches!(view["sourceKind"].as_str(), Some("file" | "text")) {
        result["directUrl"] = format!("{origin}/d/{token}").into();
    }
    Ok(Json(result))
}
fn manage_limit(app: &App, context: &RequestContext) -> ApiResult<()> {
    app.limit("share-manage:ip", &context.ip, app.config().rate_upload)?;
    if let Some(auth) = &context.auth {
        app.limit(
            "share-manage:user",
            &auth.account.user.id,
            app.config().rate_upload,
        )?;
    }
    Ok(())
}
pub async fn managed_revoke(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
) -> ApiResult<StatusCode> {
    manage_limit(&app, &context)?;
    let user = account_session(&context)?.account.user.id.clone();
    let Path(id) = path.map_err(|_| ApiError::NOT_FOUND)?;
    let changed = app
        .db
        .run(move |db| {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let changed = tx.execute(
                "UPDATE shares SET revoked=1,downloadTicketHash=NULL,downloadTicketExpiresAt=NULL WHERE id=? AND createdBy=?",
                rusqlite::params![id, user],
            )?;
            if changed > 0 {
                tx.execute("DELETE FROM share_tickets WHERE shareId=?", [&id])?;
            }
            tx.commit()?;
            Ok(changed)
        })
        .await?;
    if changed == 0 {
        return Err(ApiError::NOT_FOUND);
    }
    Ok(StatusCode::NO_CONTENT)
}
pub async fn managed_delete(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
) -> ApiResult<StatusCode> {
    manage_limit(&app, &context)?;
    let user = account_session(&context)?.account.user.id.clone();
    let Path(id) = path.map_err(|_| ApiError::NOT_FOUND)?;
    app.db
        .run(move |db| {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let revoked = tx
                .query_row(
                    "SELECT revoked FROM shares WHERE id=? AND createdBy=?",
                    rusqlite::params![id, user],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .ok_or(ApiError::NOT_FOUND)?;
            if revoked == 0 {
                return Err(ApiError::new(409, "SHARE_NOT_REVOKED"));
            }
            tx.execute(
                "DELETE FROM shares WHERE id=? AND createdBy=?",
                rusqlite::params![id, user],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

fn load_active_share(
    tx: &rusqlite::Connection,
    token_hash: &str,
    time: i64,
) -> ApiResult<ActiveShareRow> {
    let row: Option<ActiveShareRow> = tx
        .query_row(
            "SELECT id,kind,title,itemId,spaceId,createdBy,expiresAt,maxViews,views,revoked,downloadTicketHash,downloadTicketExpiresAt
             FROM shares WHERE tokenHash=?",
            [token_hash],
            |row| {
                Ok(ActiveShareRow {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    title: db::optional_text(row, 2)?,
                    item_id: row.get(3)?,
                    space_id: row.get(4)?,
                    created_by: row.get(5)?,
                    expires_at: row.get(6)?,
                    max_views: row.get(7)?,
                    views: row.get(8)?,
                    revoked: row.get(9)?,
                    ticket_hash: row.get(10)?,
                    ticket_expires: row.get(11)?,
                })
            },
        )
        .optional()?;
    let Some(share) = row else {
        return Err(ApiError::NOT_FOUND);
    };
    if share.revoked != 0 || share.expires_at.is_some_and(|expires| expires <= time) {
        return Err(ApiError::NOT_FOUND);
    }
    let space_row: Option<(Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT ownerId,roomKey FROM spaces WHERE id=? AND (expiresAt IS NULL OR expiresAt>?) AND (roomKey IS NULL OR closedAt IS NULL)",
            rusqlite::params![share.space_id, time],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((owner_id, room_key)) = space_row else {
        return Err(ApiError::NOT_FOUND);
    };
    if room_key.is_none()
        && let Some(creator) = &share.created_by
    {
        let live: bool = tx.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM users u WHERE u.id=?1 AND u.disabled=0
                  AND (?2 = u.id OR EXISTS(SELECT 1 FROM members m WHERE m.spaceId=?3 AND m.userId=u.id))
            )",
            rusqlite::params![creator, owner_id, share.space_id],
            |row| row.get(0),
        )?;
        if !live {
            return Err(ApiError::NOT_FOUND);
        }
    }
    Ok(share)
}

fn valid_ticket(
    tx: &rusqlite::Connection,
    share: &ActiveShareRow,
    access_hash: Option<&str>,
    time: i64,
) -> ApiResult<bool> {
    let Some(provided) = access_hash else {
        return Ok(false);
    };
    if share.kind == "single" {
        return Ok(share.ticket_hash.as_deref() == Some(provided)
            && share.ticket_expires.is_some_and(|until| until > time));
    }
    let ok: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM share_tickets WHERE ticketHash=? AND shareId=? AND expiresAt>?)",
        rusqlite::params![provided, share.id, time],
        |row| row.get(0),
    )?;
    Ok(ok)
}

async fn read_shared(
    app: &App,
    raw: &str,
    access: Option<&str>,
    spend: bool,
    file_only: bool,
) -> ApiResult<Shared> {
    if !valid_token(raw) {
        return Err(ApiError::NOT_FOUND);
    }
    let token_hash = share_hash(raw);
    let access_hash = access.filter(|value| value.len() <= 128).map(share_hash);
    app.db
        .run(move |db| {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let time = now();
            let share = load_active_share(&tx, &token_hash, time)?;
            if share.kind != "single" {
                return Err(ApiError::NOT_FOUND);
            }
            let item = db::item_by_id(&tx, &share.item_id, time)?
                .filter(|item| item.space_id == share.space_id)
                .ok_or(ApiError::NOT_FOUND)?;
            let file: db::StoredFile = tx.query_row(
                "SELECT filename,size,fileKey,thumbnailKey FROM items WHERE id=?",
                [&share.item_id],
                |row| {
                    Ok(db::StoredFile {
                        filename: db::optional_text(row, 0)?,
                        size: row.get(1)?,
                        file_key: row.get(2)?,
                        thumbnail_key: row.get(3)?,
                    })
                },
            )?;
            if file_only
                && (item.kind != "file"
                    || file.file_key.as_deref().is_none_or(str::is_empty)
                    || file.filename.as_deref().is_none_or(str::is_empty))
            {
                return Err(ApiError::NOT_FOUND);
            }
            let ticket_ok = valid_ticket(&tx, &share, access_hash.as_deref(), time)?;
            let _ = spend;
            let next_views = if !ticket_ok {
                let changed = tx.execute(
                    "UPDATE shares SET views=views+1 WHERE id=? AND revoked=0 AND (maxViews IS NULL OR views<maxViews)",
                    [&share.id],
                )?;
                if changed != 1 {
                    return Err(ApiError::NOT_FOUND);
                }
                share.views + 1
            } else {
                share.views
            };
            tx.commit()?;
            Ok(Shared {
                item,
                file,
                expires_at: share.expires_at,
                max_views: share.max_views,
                views: next_views,
            })
        })
        .await
}

async fn read_bundle_entry(
    app: &App,
    raw: &str,
    entry_id: &str,
    access: Option<&str>,
) -> ApiResult<Shared> {
    if !valid_token(raw) || !valid_entry_id(entry_id) {
        return Err(ApiError::NOT_FOUND);
    }
    let Some(access) = access.filter(|value| !value.is_empty() && value.len() <= 128) else {
        return Err(ApiError::NOT_FOUND);
    };
    let token_hash = share_hash(raw);
    let access_hash = share_hash(access);
    let entry_id = entry_id.to_owned();
    app.db
        .run(move |db| {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let time = now();
            let share = load_active_share(&tx, &token_hash, time)?;
            if share.kind != "bundle" {
                return Err(ApiError::NOT_FOUND);
            }
            if !valid_ticket(&tx, &share, Some(&access_hash), time)? {
                return Err(ApiError::NOT_FOUND);
            }
            let item: db::Item = tx
                .query_row(
                    "SELECT i.* FROM share_items si JOIN items i ON i.id=si.itemId
                     WHERE si.shareId=? AND si.entryId=? AND i.spaceId=? AND i.expiresAt>?",
                    rusqlite::params![share.id, entry_id, share.space_id, time],
                    db::item,
                )
                .optional()?
                .ok_or(ApiError::NOT_FOUND)?;
            let file: db::StoredFile = tx.query_row(
                "SELECT filename,size,fileKey,thumbnailKey FROM items WHERE id=?",
                [&item.id],
                |row| {
                    Ok(db::StoredFile {
                        filename: db::optional_text(row, 0)?,
                        size: row.get(1)?,
                        file_key: row.get(2)?,
                        thumbnail_key: row.get(3)?,
                    })
                },
            )?;
            tx.commit()?;
            Ok(Shared {
                item,
                file,
                expires_at: share.expires_at,
                max_views: share.max_views,
                views: share.views,
            })
        })
        .await
}

// The public open response needs a ticket that is also stored on the link.
pub async fn open_public(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
) -> ApiResult<Json<crate::js::Value>> {
    let Path(raw) = path.map_err(|_| ApiError::NOT_FOUND)?;
    public_limit(&app, &context, &raw)?;
    let (opened, access) = open_shared_any(&app, &raw, false, false).await?;
    match opened {
        OpenedPublic::Single(shared) => {
            let mut response = crate::js::to_value(
                &json!({ "linkExpiresAt": shared.expires_at, "views": shared.views, "maxViews": shared.max_views, "access": access }),
            )?;
            response
                .as_object_mut()
                .unwrap()
                .insert("item", public_share_item(&shared)?);
            Ok(Json(response))
        }
        OpenedPublic::Bundle(bundle) => {
            let total_size: i64 = bundle.entries.iter().map(|(_, item)| item.size).sum();
            let available_count = bundle.entries.len();
            let mut items = Vec::with_capacity(available_count);
            for (entry_id, item) in &bundle.entries {
                let mut value = public_share_item_value(item)?;
                value
                    .as_object_mut()
                    .unwrap()
                    .insert("entryId", crate::js::Value::String(entry_id.clone().into()));
                items.push(value);
            }
            let mut response = crate::js::to_value(&json!({
                "kind": "bundle",
                "title": bundle.title,
                "totalCount": bundle.total_count,
                "availableCount": available_count,
                "totalSize": total_size,
                "linkExpiresAt": bundle.expires_at,
                "views": bundle.views,
                "maxViews": bundle.max_views,
                "access": access,
            }))?;
            response
                .as_object_mut()
                .unwrap()
                .insert("items", crate::js::Value::Array(items));
            Ok(Json(response))
        }
    }
}

async fn public_direct_response(
    app: App,
    context: RequestContext,
    raw: String,
    query: HashMap<String, String>,
    request: Request,
    allow_text: bool,
) -> Response {
    if let Err(error) = public_limit(&app, &context, &raw) {
        return error.into_response();
    }
    let file_only = !allow_text;
    let access = query
        .get("access")
        .filter(|s| !s.is_empty())
        .map(String::as_str);
    let (shared, fresh_access) = if access.is_none() {
        match open_shared_any(&app, &raw, true, file_only).await {
            Ok((OpenedPublic::Single(value), access)) => (*value, Some(access)),
            Ok((OpenedPublic::Bundle(_), _)) => return ApiError::NOT_FOUND.into_response(),
            Err(error) => return error.into_response(),
        }
    } else {
        match read_shared(&app, &raw, access, false, file_only).await {
            Ok(value) => (value, None),
            Err(error) => return error.into_response(),
        }
    };
    let head = request.method() == Method::HEAD;
    if shared.item.kind == "text" {
        if !allow_text {
            return ApiError::NOT_FOUND.into_response();
        }
        let bytes = shared
            .item
            .text
            .as_ref()
            .map(|text| text.decoded().into_bytes())
            .unwrap_or_default();
        let len = bytes.len();
        let body = if head {
            axum::body::Body::empty()
        } else {
            axum::body::Body::from(bytes)
        };
        let mut response = body.into_response();
        let headers = response.headers_mut();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; charset=utf-8"),
        );
        headers.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_static("inline"),
        );
        headers.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; sandbox"),
        );
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Ok(value) = HeaderValue::from_str(&len.to_string()) {
            headers.insert(header::CONTENT_LENGTH, value);
        }
        if let Some(access) = fresh_access {
            if let Ok(value) = HeaderValue::from_str(&access) {
                headers.insert("x-share-access", value);
            }
            if let Ok(value) = HeaderValue::from_str(&format!("/d/{raw}?access={access}")) {
                headers.insert(header::CONTENT_LOCATION, value);
            }
        }
        let _ = context;
        return response;
    }
    let (Some(key), Some(filename)) = (
        shared.file.file_key.filter(|key| !key.is_empty()),
        shared.file.filename.filter(|name| !name.is_empty()),
    ) else {
        return ApiError::NOT_FOUND.into_response();
    };
    let range = downloads::range_header(request.headers());
    let directory = downloads::files_dir(&app.config().data);
    let prepared = downloads::prepare_download(
        &directory,
        &key,
        &filename,
        shared.file.size.max(0) as u64,
        range,
        head,
    );
    let mut response = match prepared {
        Ok(value) => downloads::into_response(value, head),
        Err(error) => error.into_response(),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(access) = fresh_access {
        if let Ok(value) = HeaderValue::from_str(&access) {
            response.headers_mut().insert("x-share-access", value);
        }
        if let Ok(value) = HeaderValue::from_str(&format!("/api/s/{raw}/file?access={access}")) {
            response
                .headers_mut()
                .insert(header::CONTENT_LOCATION, value);
        }
    }
    let _ = context;
    response
}

async fn open_shared_any(
    app: &App,
    raw: &str,
    single_only: bool,
    file_only: bool,
) -> ApiResult<(OpenedPublic, String)> {
    if !valid_token(raw) {
        return Err(ApiError::NOT_FOUND);
    }
    let access = password::session_token()?;
    let hash = share_hash(raw);
    let ticket = share_hash(&access);
    let returned_access = access.clone();
    app.db
        .run(move |db| {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let time = now();
            let share = load_active_share(&tx, &hash, time)?;
            if share.kind == "bundle" {
                if single_only {
                    return Err(ApiError::NOT_FOUND);
                }
                let total_count: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM share_items WHERE shareId=?",
                    [&share.id],
                    |row| row.get(0),
                )?;
                let entries = {
                    let mut stmt = tx.prepare(
                        "SELECT si.entryId, i.* FROM share_items si JOIN items i ON i.id=si.itemId
                         WHERE si.shareId=? AND i.spaceId=? AND i.expiresAt>?
                         ORDER BY si.position ASC",
                    )?;
                    stmt.query_map(rusqlite::params![share.id, share.space_id, time], |row| {
                        Ok((row.get::<_, String>(0)?, db::item(row)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?
                };
                if entries.is_empty() {
                    return Err(ApiError::NOT_FOUND);
                }
                let changed = tx.execute(
                    "UPDATE shares SET views=views+1 WHERE id=? AND revoked=0 AND (maxViews IS NULL OR views<maxViews)",
                    [&share.id],
                )?;
                if changed != 1 {
                    return Err(ApiError::NOT_FOUND);
                }
                tx.execute(
                    "INSERT INTO share_tickets (ticketHash,shareId,expiresAt) VALUES (?,?,?)",
                    rusqlite::params![ticket, share.id, time + BUNDLE_TICKET_TTL_MS],
                )?;
                tx.commit()?;
                return Ok((
                    OpenedPublic::Bundle(SharedBundle {
                        title: share.title,
                        entries,
                        total_count,
                        expires_at: share.expires_at,
                        max_views: share.max_views,
                        views: share.views + 1,
                    }),
                    returned_access,
                ));
            }
            let item = db::item_by_id(&tx, &share.item_id, time)?
                .filter(|item| item.space_id == share.space_id)
                .ok_or(ApiError::NOT_FOUND)?;
            let file = tx.query_row(
                "SELECT filename,size,fileKey,thumbnailKey FROM items WHERE id=?",
                [&share.item_id],
                |row| {
                    Ok(db::StoredFile {
                        filename: db::optional_text(row, 0)?,
                        size: row.get(1)?,
                        file_key: row.get(2)?,
                        thumbnail_key: row.get(3)?,
                    })
                },
            )?;
            let has_file = file.file_key.as_deref().is_some_and(|key| !key.is_empty())
                && file.filename.as_deref().is_some_and(|name| !name.is_empty());
            if file_only && (item.kind != "file" || !has_file) {
                return Err(ApiError::NOT_FOUND);
            }
            if single_only && !file_only {
                if item.kind == "file" && !has_file {
                    return Err(ApiError::NOT_FOUND);
                }
                if item.kind != "file" && item.kind != "text" {
                    return Err(ApiError::NOT_FOUND);
                }
            }
            let changed = tx.execute(
                "UPDATE shares SET views=views+1,downloadTicketHash=?,downloadTicketExpiresAt=? WHERE id=? AND revoked=0 AND (maxViews IS NULL OR views<maxViews)",
                rusqlite::params![ticket, time + SINGLE_TICKET_TTL_MS, share.id],
            )?;
            if changed != 1 {
                return Err(ApiError::NOT_FOUND);
            }
            tx.commit()?;
            Ok((
                OpenedPublic::Single(Box::new(Shared {
                    item,
                    file,
                    expires_at: share.expires_at,
                    max_views: share.max_views,
                    views: share.views + 1,
                })),
                returned_access,
            ))
        })
        .await
}

async fn load_bundle_entry_limited(
    app: &App,
    context: &RequestContext,
    raw: &str,
    entry_id: &str,
    access: Option<&str>,
) -> ApiResult<Shared> {
    asset_limit(app, context, raw)?;
    match read_bundle_entry(app, raw, entry_id, access).await {
        Ok(shared) => Ok(shared),
        Err(error) if error.status == 404 => {
            public_limit(app, context, raw)?;
            Err(error)
        }
        Err(error) => Err(error),
    }
}

pub async fn entry_file(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Response {
    let Ok(Path((raw, entry_id))) = path else {
        return ApiError::NOT_FOUND.into_response();
    };
    let shared = match load_bundle_entry_limited(
        &app,
        &context,
        &raw,
        &entry_id,
        query.get("access").map(String::as_str),
    )
    .await
    {
        Ok(shared) => shared,
        Err(error) => return error.into_response(),
    };
    let (Some(key), Some(filename)) = (
        shared.file.file_key.filter(|key| !key.is_empty()),
        shared.file.filename.filter(|name| !name.is_empty()),
    ) else {
        return ApiError::NOT_FOUND.into_response();
    };
    let range = downloads::range_header(request.headers());
    let head = request.method() == Method::HEAD;
    let directory = downloads::files_dir(&app.config().data);
    let mut response = match downloads::prepare_download(
        &directory,
        &key,
        &filename,
        shared.file.size.max(0) as u64,
        range,
        head,
    ) {
        Ok(value) => downloads::into_response(value, head),
        Err(error) => error.into_response(),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub async fn entry_thumbnail(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Ok(Path((raw, entry_id))) = path else {
        return ApiError::NOT_FOUND.into_response();
    };
    let shared = match load_bundle_entry_limited(
        &app,
        &context,
        &raw,
        &entry_id,
        query.get("access").map(String::as_str),
    )
    .await
    {
        Ok(shared) => shared,
        Err(error) => return error.into_response(),
    };
    let Some(key) = shared.file.thumbnail_key.filter(|key| !key.is_empty()) else {
        return ApiError::NOT_FOUND.into_response();
    };
    let mut response = match downloads::prepare_thumbnail(
        &downloads::files_dir(&app.config().data),
        &key,
        false,
    ) {
        Ok(value) => downloads::into_response(value, false),
        Err(error) => error.into_response(),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub async fn entry_preview(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Ok(Path((raw, entry_id))) = path else {
        return ApiError::NOT_FOUND.into_response();
    };
    let shared = match load_bundle_entry_limited(
        &app,
        &context,
        &raw,
        &entry_id,
        query.get("access").map(String::as_str),
    )
    .await
    {
        Ok(shared) => shared,
        Err(error) => return error.into_response(),
    };
    let Some(key) = shared.file.file_key.filter(|key| !key.is_empty()) else {
        return ApiError::NOT_FOUND.into_response();
    };
    if shared
        .file
        .thumbnail_key
        .as_deref()
        .is_none_or(str::is_empty)
    {
        return ApiError::NOT_FOUND.into_response();
    }
    crate::uploads::preview_item(
        app,
        db::PreviewSource {
            item_id: shared.item.id,
            file_key: key,
            expires_at: shared.item.expires_at,
        },
        true,
    )
    .await
}

pub async fn entry_media(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<(String, String)>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Response {
    let Ok(Path((raw, entry_id))) = path else {
        return ApiError::NOT_FOUND.into_response();
    };
    let shared = match load_bundle_entry_limited(
        &app,
        &context,
        &raw,
        &entry_id,
        query.get("access").map(String::as_str),
    )
    .await
    {
        Ok(shared) => shared,
        Err(error) => return error.into_response(),
    };
    let Some(key) = shared.file.file_key.filter(|key| !key.is_empty()) else {
        return ApiError::NOT_FOUND.into_response();
    };
    let range = downloads::range_header(request.headers());
    let head = request.method() == Method::HEAD;
    let mut response = match downloads::prepare_media(
        &downloads::files_dir(&app.config().data),
        &key,
        shared.file.filename.as_deref().unwrap_or("media"),
        shared.file.size.max(0) as u64,
        range,
        head,
    ) {
        Ok(value) => downloads::into_response(value, head),
        Err(error) => error.into_response(),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub async fn file(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Response {
    let Ok(Path(raw)) = path else {
        return ApiError::NOT_FOUND.into_response();
    };
    public_direct_response(app, context, raw, query, request, false).await
}

pub async fn direct(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Response {
    let Ok(Path(raw)) = path else {
        return ApiError::NOT_FOUND.into_response();
    };
    public_direct_response(app, context, raw, query, request, true).await
}

pub async fn thumbnail(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Ok(Path(raw)) = path else {
        return ApiError::NOT_FOUND.into_response();
    };
    if let Err(error) = public_limit(&app, &context, &raw) {
        return error.into_response();
    }
    let shared = match read_shared(
        &app,
        &raw,
        query.get("access").map(String::as_str),
        true,
        false,
    )
    .await
    {
        Ok(shared) => shared,
        Err(error) => return error.into_response(),
    };
    let Some(key) = shared.file.thumbnail_key.filter(|key| !key.is_empty()) else {
        return ApiError::NOT_FOUND.into_response();
    };
    let prepared =
        downloads::prepare_thumbnail(&downloads::files_dir(&app.config().data), &key, false);
    match prepared {
        Ok(value) => downloads::into_response(value, false),
        Err(error) => error.into_response(),
    }
}

pub async fn preview(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Ok(Path(raw)) = path else {
        return ApiError::NOT_FOUND.into_response();
    };
    if let Err(error) = public_limit(&app, &context, &raw) {
        return error.into_response();
    }
    let Ok(shared) = read_shared(
        &app,
        &raw,
        query.get("access").map(String::as_str),
        true,
        false,
    )
    .await
    else {
        return ApiError::NOT_FOUND.into_response();
    };
    let Some(key) = shared.file.file_key.filter(|key| !key.is_empty()) else {
        return ApiError::NOT_FOUND.into_response();
    };
    if shared
        .file
        .thumbnail_key
        .as_deref()
        .is_none_or(str::is_empty)
    {
        return ApiError::NOT_FOUND.into_response();
    }
    crate::uploads::preview_item(
        app,
        db::PreviewSource {
            item_id: shared.item.id,
            file_key: key,
            expires_at: shared.item.expires_at,
        },
        true,
    )
    .await
}

pub async fn media(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    path: Result<Path<String>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Response {
    let Ok(Path(raw)) = path else {
        return ApiError::NOT_FOUND.into_response();
    };
    if let Err(error) = public_limit(&app, &context, &raw) {
        return error.into_response();
    }
    let Ok(shared) = read_shared(
        &app,
        &raw,
        query.get("access").map(String::as_str),
        true,
        false,
    )
    .await
    else {
        return ApiError::NOT_FOUND.into_response();
    };
    let Some(key) = shared.file.file_key.filter(|key| !key.is_empty()) else {
        return ApiError::NOT_FOUND.into_response();
    };
    let range = downloads::range_header(request.headers());
    let head = request.method() == Method::HEAD;
    match downloads::prepare_media(
        &downloads::files_dir(&app.config().data),
        &key,
        shared.file.filename.as_deref().unwrap_or("media"),
        shared.file.size.max(0) as u64,
        range,
        head,
    ) {
        Ok(value) => downloads::into_response(value, head),
        Err(error) => error.into_response(),
    }
}

const EMPTY_PRESETS: &str = r#"{"hours":[],"days":[],"months":[],"views":[]}"#;

/// Older preferences stored only days and views. Missing keys become empty arrays.
fn preset_response(saved: Option<&str>) -> ApiResult<Value> {
    let mut body: Value = serde_json::from_str(EMPTY_PRESETS).map_err(ApiError::internal)?;
    if let Some(saved) = saved {
        let saved: Value =
            serde_json::from_str(saved).map_err(|_| ApiError::internal("share presets"))?;
        if let (Some(body), Some(saved)) = (body.as_object_mut(), saved.as_object()) {
            for (key, value) in saved {
                body.insert(key.clone(), value.clone());
            }
        }
    }
    Ok(body)
}

/// `Number.isSafeInteger`: finite, no fractional part after IEEE rounding, and
/// strictly inside `-(2^53) < n < 2^53`. `2.0` and `2e1` are integers.
fn js_safe_integer(value: &crate::js::Value) -> Option<i64> {
    let number = value.as_f64()?;
    if !number.is_finite() || number.fract() != 0.0 || number.abs() >= (1_u64 << 53) as f64 {
        return None;
    }
    Some(number as i64)
}

fn preset_values(raw: Option<&crate::js::Value>, max: i64) -> ApiResult<Vec<i64>> {
    let Some(raw) = raw else {
        return Err(ApiError::INVALID_INPUT);
    };
    let Some(values) = raw.as_array() else {
        return Err(ApiError::INVALID_INPUT);
    };
    if values.len() > 20 {
        return Err(ApiError::INVALID_INPUT);
    }
    let mut numbers = Vec::with_capacity(values.len());
    for value in values {
        let Some(number) = js_safe_integer(value) else {
            return Err(ApiError::INVALID_INPUT);
        };
        if !(1..=max).contains(&number) {
            return Err(ApiError::INVALID_INPUT);
        }
        if !numbers.contains(&number) {
            numbers.push(number);
        }
    }
    numbers.sort_unstable();
    Ok(numbers)
}

fn normalized_presets(input: &crate::js::Object) -> ApiResult<Value> {
    let empty = crate::js::Value::Array(Vec::new());
    let hours = preset_values(input.get("hours").or(Some(&empty)), 87_600)?;
    let days = preset_values(input.get("days"), 3_650)?;
    let months = preset_values(input.get("months").or(Some(&empty)), 121)?;
    let views = preset_values(input.get("views"), 1_000_000)?;
    if hours.len() + days.len() + months.len() > 20 {
        return Err(ApiError::INVALID_INPUT);
    }
    Ok(json!({ "hours": hours, "days": days, "months": months, "views": views }))
}

pub async fn share_presets(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
) -> ApiResult<Json<Value>> {
    let user_id = context.require_auth()?.account.user.id.clone();
    let saved = app
        .db
        .run(move |db| Ok(db::setting(db, &format!("sharePresets:{user_id}"))?))
        .await?;
    Ok(Json(preset_response(saved.as_deref())?))
}

pub async fn save_share_presets(
    State(app): State<App>,
    Extension(context): Extension<RequestContext>,
    request: Request,
) -> ApiResult<Json<Value>> {
    let auth = account_session(&context)?;
    let user_id = auth.account.user.id.clone();
    manage_limit(&app, &context)?;
    let presets = normalized_presets(&read_json(request, 2048).await?)?;
    let stored = presets.to_string();
    app.db
        .run(move |db| {
            db.execute(
                "INSERT INTO app_settings (key,value,updatedAt,updatedBy) VALUES (?,?,?,?)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt, updatedBy=excluded.updatedBy",
                rusqlite::params![format!("sharePresets:{user_id}"), stored, now(), user_id],
            )?;
            Ok(())
        })
        .await?;
    Ok(Json(presets))
}

#[cfg(test)]
mod preset_tests {
    use super::preset_response;

    fn normalized_presets(input: &serde_json::Map<String, Value>) -> crate::ApiResult<Value> {
        let input = crate::js::parse(&Value::Object(input.clone()).to_string()).unwrap();
        super::normalized_presets(&input)
    }
    use serde_json::{Value, json};

    fn numbers(value: &Value, key: &str) -> Vec<i64> {
        value[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item.as_i64().unwrap())
            .collect()
    }

    #[test]
    fn legacy_presets_fill_missing_units() {
        let body = preset_response(Some(r#"{"days":[14],"views":[50]}"#)).unwrap();
        assert_eq!(numbers(&body, "hours"), Vec::<i64>::new());
        assert_eq!(numbers(&body, "days"), vec![14]);
        assert_eq!(numbers(&body, "months"), Vec::<i64>::new());
        assert_eq!(numbers(&body, "views"), vec![50]);
        assert!(
            preset_response(None).unwrap()["hours"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn presets_dedupe_sort_and_reject_bounds() {
        let saved = normalized_presets(
            json!({"hours":[6,2,6],"days":[30,3,30],"months":[2,1,2],"views":[200,20,200]})
                .as_object()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(numbers(&saved, "hours"), vec![2, 6]);
        assert_eq!(numbers(&saved, "days"), vec![3, 30]);
        assert_eq!(numbers(&saved, "months"), vec![1, 2]);
        assert_eq!(numbers(&saved, "views"), vec![20, 200]);
        let omitted =
            normalized_presets(json!({"days":[],"views":[]}).as_object().unwrap()).unwrap();
        assert!(omitted["hours"].as_array().unwrap().is_empty());
        // serde_json keeps the IEEE value, matching Number.isSafeInteger.
        let rounded = normalized_presets(
            serde_json::from_str::<Value>(
                r#"{"hours":[2.0],"days":[1e0],"months":[1.0000000000000001],"views":[2e1]}"#,
            )
            .unwrap()
            .as_object()
            .unwrap(),
        )
        .unwrap();
        assert_eq!(numbers(&rounded, "hours"), vec![2]);
        assert_eq!(numbers(&rounded, "days"), vec![1]);
        assert_eq!(numbers(&rounded, "months"), vec![1]);
        assert_eq!(numbers(&rounded, "views"), vec![20]);
        for invalid in [
            json!({}),
            json!({"days":"3","views":[]}),
            json!({"days":[0],"views":[]}),
            json!({"days":[3651],"views":[]}),
            json!({"days":[1.5],"views":[]}),
            json!({"days":[],"views":[1000001]}),
            json!({"hours":[87601],"days":[],"months":[],"views":[]}),
            json!({"hours":null,"days":[],"months":[],"views":[]}),
            json!({"hours":[2,3,4,5,6,7,8,9,10,11],"days":[2,3,4,5,6,7,8,9,10,11],"months":[2],"views":[]}),
        ] {
            assert!(
                normalized_presets(invalid.as_object().unwrap()).is_err(),
                "{invalid}"
            );
        }
    }
}
