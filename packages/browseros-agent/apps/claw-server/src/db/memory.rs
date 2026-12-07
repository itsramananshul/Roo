//! Local-first personal memory.
//!
//! Stored in the same SQLite database as the rest of neo's durable state, with
//! a plain `LIKE` search over content and tags. Deliberately small: V1 needs
//! reliable structured memory and full-text retrieval without mandatory
//! embeddings or cloud calls.

use crate::{
    db::Database,
    error::{AppError, AppResult},
};
use sea_orm::{
    ConnectionTrait, DatabaseBackend, QueryResult, Statement, Value,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryItem {
    pub id: String,
    /// preference | fact | workflow | project | source | instruction | outcome
    pub kind: String,
    pub content: String,
    pub source: String,
    pub source_url: Option<String>,
    /// True only when the user explicitly asked to remember this.
    pub user_confirmed: bool,
    pub pinned: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewMemory {
    pub kind: Option<String>,
    pub content: String,
    pub source: Option<String>,
    pub source_url: Option<String>,
    #[serde(default)]
    pub user_confirmed: bool,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Clone)]
pub struct MemoryStore {
    db: Database,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

impl MemoryStore {
    pub async fn new(db: Database) -> AppResult<Self> {
        let store = Self { db };
        store.ensure_schema().await?;
        Ok(store)
    }

    async fn ensure_schema(&self) -> AppResult<()> {
        let connection = self.db.connection();
        connection
            .execute(Statement::from_string(
                DatabaseBackend::Sqlite,
                r#"
                CREATE TABLE IF NOT EXISTS assistant_memory (
                    id TEXT PRIMARY KEY NOT NULL,
                    kind TEXT NOT NULL,
                    content TEXT NOT NULL,
                    source TEXT NOT NULL,
                    source_url TEXT,
                    user_confirmed INTEGER NOT NULL DEFAULT 0,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    deleted_at INTEGER
                )
                "#,
            ))
            .await?;
        connection
            .execute(Statement::from_string(
                DatabaseBackend::Sqlite,
                "CREATE INDEX IF NOT EXISTS assistant_memory_kind ON assistant_memory(kind, deleted_at)",
            ))
            .await?;
        Ok(())
    }

    pub async fn add(&self, item: NewMemory) -> AppResult<MemoryItem> {
        let content = item.content.trim();
        if content.is_empty() {
            return Err(AppError::Internal("memory content must not be empty".to_string()));
        }
        if content.len() > 8000 {
            return Err(AppError::Internal(
                "memory content is too long (max 8000 characters)".to_string(),
            ));
        }
        let id = format!("mem_{}", ulid::Ulid::new());
        let at = now_ms();
        let kind = item
            .kind
            .unwrap_or_else(|| "fact".to_string())
            .trim()
            .to_lowercase();
        let source = item.source.unwrap_or_else(|| "user".to_string());
        let connection = self.db.connection();
        connection
            .execute(Statement::from_sql_and_values(
                DatabaseBackend::Sqlite,
                "INSERT INTO assistant_memory (id, kind, content, source, source_url, user_confirmed, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                vec![
                    Value::from(id.clone()),
                    Value::from(kind.clone()),
                    Value::from(content.to_string()),
                    Value::from(source.clone()),
                    item.source_url.clone().map(Value::from).unwrap_or(Value::from(None::<String>)),
                    Value::from(i64::from(item.user_confirmed)),
                    Value::from(i64::from(item.pinned)),
                    Value::from(at),
                    Value::from(at),
                ],
            ))
            .await?;
        Ok(MemoryItem {
            id,
            kind,
            content: content.to_string(),
            source,
            source_url: item.source_url,
            user_confirmed: item.user_confirmed,
            pinned: item.pinned,
            created_at: at,
            updated_at: at,
        })
    }

    pub async fn list(&self, query: Option<&str>, limit: u32) -> AppResult<Vec<MemoryItem>> {
        let limit = limit.clamp(1, 200);
        let connection = self.db.connection();
        let sql = if query.map(str::trim).filter(|q| !q.is_empty()).is_some() {
            "SELECT id, kind, content, source, source_url, user_confirmed, pinned, created_at, updated_at FROM assistant_memory WHERE deleted_at IS NULL AND (content LIKE ? OR kind LIKE ?) ORDER BY pinned DESC, updated_at DESC LIMIT ?"
        } else {
            "SELECT id, kind, content, source, source_url, user_confirmed, pinned, created_at, updated_at FROM assistant_memory WHERE deleted_at IS NULL ORDER BY pinned DESC, updated_at DESC LIMIT ?"
        };
        let rows = if query.map(str::trim).filter(|q| !q.is_empty()).is_some() {
            let pattern = format!("%{}%", query.unwrap().trim());
            connection
                .query_all(Statement::from_sql_and_values(
                    DatabaseBackend::Sqlite,
                    sql,
                    vec![
                        Value::from(pattern.clone()),
                        Value::from(pattern),
                        Value::from(i64::from(limit)),
                    ],
                ))
                .await?
        } else {
            connection
                .query_all(Statement::from_sql_and_values(
                    DatabaseBackend::Sqlite,
                    sql,
                    vec![Value::from(i64::from(limit))],
                ))
                .await?
        };
        rows.into_iter().map(row_to_item).collect()
    }

    /// Memories worth putting in front of the model for this prompt. Pinned
    /// items always win; otherwise the newest items matching a word from the
    /// prompt are used. The caller decides how many tokens to spend.
    pub async fn relevant(&self, prompt: &str, limit: u32) -> AppResult<Vec<MemoryItem>> {
        let words: Vec<String> = prompt
            .split(|c: char| !c.is_alphanumeric())
            .filter(|word| word.len() >= 4)
            .take(8)
            .map(|word| word.to_lowercase())
            .collect();
        let all = self.list(None, 100).await?;
        let mut scored: Vec<(i32, &MemoryItem)> = all
            .iter()
            .filter(|item| item.pinned || words.iter().any(|w| item.content.to_lowercase().contains(w)))
            .map(|item| {
                let matches = words
                    .iter()
                    .filter(|w| item.content.to_lowercase().contains(*w))
                    .count() as i32;
                let score = matches + i32::from(item.pinned) * 5;
                (score, item)
            })
            .filter(|(score, _)| *score > 0)
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(scored
            .into_iter()
            .take(limit.clamp(1, 10) as usize)
            .map(|(_, item)| item.clone())
            .collect())
    }

    pub async fn update(&self, id: &str, content: &str, kind: Option<&str>) -> AppResult<()> {
        let content = content.trim();
        if content.is_empty() {
            return Err(AppError::Internal("memory content must not be empty".to_string()));
        }
        let connection = self.db.connection();
        let result = if let Some(kind) = kind {
            connection
                .execute(Statement::from_sql_and_values(
                    DatabaseBackend::Sqlite,
                    "UPDATE assistant_memory SET content = ?, kind = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
                    vec![
                        Value::from(content.to_string()),
                        Value::from(kind.to_string()),
                        Value::from(now_ms()),
                        Value::from(id.to_string()),
                    ],
                ))
                .await?
        } else {
            connection
                .execute(Statement::from_sql_and_values(
                    DatabaseBackend::Sqlite,
                    "UPDATE assistant_memory SET content = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
                    vec![
                        Value::from(content.to_string()),
                        Value::from(now_ms()),
                        Value::from(id.to_string()),
                    ],
                ))
                .await?
        };
        if result.rows_affected() == 0 {
            return Err(AppError::Http {
                status: axum::http::StatusCode::NOT_FOUND,
                message: "memory not found".to_string(),
            });
        }
        Ok(())
    }

    pub async fn delete(&self, id: &str) -> AppResult<()> {
        let connection = self.db.connection();
        connection
            .execute(Statement::from_sql_and_values(
                DatabaseBackend::Sqlite,
                "UPDATE assistant_memory SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL",
                vec![Value::from(now_ms()), Value::from(id.to_string())],
            ))
            .await?;
        Ok(())
    }
}

fn row_to_item(row: QueryResult) -> AppResult<MemoryItem> {
    Ok(MemoryItem {
        id: row.try_get_by("id")?,
        kind: row.try_get_by("kind")?,
        content: row.try_get_by("content")?,
        source: row.try_get_by("source")?,
        source_url: row.try_get_by("source_url")?,
        user_confirmed: row.try_get_by::<i64, _>("user_confirmed")? != 0,
        pinned: row.try_get_by::<i64, _>("pinned")? != 0,
        created_at: row.try_get_by("created_at")?,
        updated_at: row.try_get_by("updated_at")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn store() -> MemoryStore {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(dir.path().join("test.sqlite")).await.unwrap();
        // Keep the temp dir alive for the process lifetime of the test.
        Box::leak(Box::new(dir));
        MemoryStore::new(db).await.unwrap()
    }

    #[tokio::test]
    async fn adds_searches_and_soft_deletes() {
        let store = store().await;
        let item = store
            .add(NewMemory {
                kind: Some("preference".to_string()),
                content: "Prefers laptops under 1500 dollars".to_string(),
                source: None,
                source_url: None,
                user_confirmed: true,
                pinned: false,
            })
            .await
            .unwrap();
        let found = store.list(Some("laptops"), 10).await.unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, item.id);
        store.delete(&item.id).await.unwrap();
        assert!(store.list(Some("laptops"), 10).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn relevant_prefers_matching_and_pinned_items() {
        let store = store().await;
        store
            .add(NewMemory {
                kind: None,
                content: "Uses Firefox as a secondary browser".to_string(),
                source: None,
                source_url: None,
                user_confirmed: false,
                pinned: false,
            })
            .await
            .unwrap();
        store
            .add(NewMemory {
                kind: None,
                content: "Prefers concise answers".to_string(),
                source: None,
                source_url: None,
                user_confirmed: true,
                pinned: true,
            })
            .await
            .unwrap();
        let relevant = store.relevant("compare laptop prices", 5).await.unwrap();
        assert_eq!(relevant.len(), 1);
        assert!(relevant[0].pinned);
    }

    #[tokio::test]
    async fn rejects_empty_content() {
        let store = store().await;
        assert!(store
            .add(NewMemory {
                kind: None,
                content: "   ".to_string(),
                source: None,
                source_url: None,
                user_confirmed: false,
                pinned: false,
            })
            .await
            .is_err());
    }
}
