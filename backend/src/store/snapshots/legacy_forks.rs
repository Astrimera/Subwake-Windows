use super::fork_files::{artifact_ids, remap};
use crate::error::{Fault, Result};
use crate::files::File;
use crate::store::Store;
use crate::types::{Item, Message};
use std::collections::{BTreeSet, HashMap};
use std::io::Write;

/// v15 forks recorded new IDs without creating the corresponding blob directory.
/// Only repair rows demonstrably inherited from the source. Later uploads retain their IDs.
pub(in crate::store) async fn repair_legacy_forks(store: &Store) -> Result<()> {
    let events: Vec<(i64,String,String,i64)> = sqlx::query_as(
        "SELECT seq,chat_id,json_extract(data,'$.source_chat_id'),created_at FROM events
         WHERE kind='chat.forked' AND json_extract(data,'$.attachments_version') IS NULL ORDER BY seq"
    ).fetch_all(&store.pool).await?;
    for (seq, fork, source, timestamp) in events {
        let mut tx = store.write().await?;
        let mut messages: Vec<Message> =
            sqlx::query_as("SELECT * FROM messages WHERE chat_id=? ORDER BY seq")
                .bind(&fork)
                .fetch_all(&mut *tx)
                .await?;
        let mut refs = BTreeSet::new();
        for m in &messages {
            match &m.item {
                Item::User { files, .. } => refs.extend(files.iter().cloned()),
                Item::Tool { output, .. } => artifact_ids(output, &mut refs),
                _ => (),
            }
        }
        let candidates: Vec<File> = sqlx::query_as(
            "SELECT * FROM files WHERE chat_id=? AND run_id IS NULL AND created_at<=?",
        )
        .bind(&fork)
        .bind(timestamp)
        .fetch_all(&mut *tx)
        .await?;
        let mut remapped = HashMap::new();
        for mut dest in candidates {
            let origins: Vec<File> = sqlx::query_as("SELECT * FROM files WHERE chat_id=? AND name=? AND bytes=? AND sha256=? AND created_at=? ORDER BY id")
                .bind(&source).bind(&dest.name).bind(dest.bytes).bind(&dest.sha256).bind(dest.created_at).fetch_all(&mut *tx).await?;
            if origins.is_empty() {
                continue;
            }
            if !refs.contains(&dest.id) && !origins.iter().any(|f| refs.contains(&f.id)) {
                sqlx::query("DELETE FROM files WHERE id=?")
                    .bind(&dest.id)
                    .execute(&mut *tx)
                    .await?;
                continue;
            }
            sqlx::query("UPDATE files SET workspace_path=NULL WHERE id=?")
                .bind(&dest.id)
                .execute(&mut *tx)
                .await?;
            dest.workspace_path = None;
            if store.file_bytes(&dest).await.is_err() {
                let origin = &origins[0];
                // An original attachment may have been lost. Keep its references and immutable
                // metadata, but never substitute current workspace content for the missing bytes.
                if let Ok(bytes) = store.file_bytes(origin).await {
                    let dir = store.root.join("files").join(&dest.id);
                    if !dir.try_exists().map_err(Fault::internal)? {
                        std::fs::create_dir(&dir).map_err(Fault::internal)?;
                    }
                    let pinned = crate::files::Directory::pin(&store.root, &dir, false)?;
                    if crate::files::paths::relative(&dest.name)? != dest.name
                        || dest.name.contains('/')
                    {
                        return Err(Fault::invalid("invalid legacy attachment filename"));
                    }
                    let mut temp =
                        tempfile::NamedTempFile::new_in(pinned.path()).map_err(Fault::internal)?;
                    temp.write_all(&bytes).map_err(Fault::internal)?;
                    temp.as_file().sync_all().map_err(Fault::internal)?;
                    pinned.verify()?;
                    temp.persist(pinned.child(std::ffi::OsStr::new(&dest.name)))
                        .map_err(|e| Fault::internal(e.error))?;
                }
            }
            for origin in origins {
                if refs.contains(&origin.id) {
                    remapped.insert(origin.id, dest.clone());
                }
            }
        }
        if !remapped.is_empty() {
            for msg in &mut messages {
                if let Item::Tool { output, .. } = &mut msg.item {
                    remap(output, &remapped)?;
                    sqlx::query("UPDATE messages SET item=? WHERE seq=?")
                        .bind(serde_json::to_string(&msg.item)?)
                        .bind(msg.seq)
                        .execute(&mut *tx)
                        .await?;
                }
            }
        }
        sqlx::query("UPDATE events SET data=json_set(data,'$.attachments_version',2) WHERE seq=?")
            .bind(seq)
            .execute(&mut *tx)
            .await?;
        store.commit(tx).await?;
    }
    Ok(())
}
