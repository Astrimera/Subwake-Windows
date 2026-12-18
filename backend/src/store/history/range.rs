use super::stale;
use crate::error::{Fault, Result};
use crate::types::{Call, Item, digest};
use serde::Deserialize;
use sqlx::SqliteConnection;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

#[derive(Debug, Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Point {
    Message(i64),
    Input { seq: i64, after: i64 },
}

impl Point {
    // Primary order is the persisted message sequence. Unapplied receipts
    // sit immediately after the high-water mark at the time of acceptance.
    fn position(self) -> (i64, i64) {
        match self {
            Point::Message(seq) => (seq, 0),
            Point::Input { seq, after } => (after, seq),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Range {
    All,
    Between { start: Point, end: Point },
}

#[derive(Default)]
pub(super) struct Edit {
    pub remove: BTreeSet<i64>,
    pub replace: BTreeMap<i64, Item>,
    pub closed: BTreeSet<i64>,
    pub calls: BTreeSet<i64>,
    pub messages: usize,
    pub tools: usize,
    pub paired: usize,
    pub plan_runs: BTreeSet<String>,
}

impl Edit {
    pub fn confirmation(&self, chat: &str, revision: i64) -> Result<String> {
        Ok(digest(&serde_json::to_vec(&(
            chat,
            revision,
            &self.remove,
            &self.replace,
            &self.closed,
            &self.calls,
        ))?))
    }
}

pub(super) async fn resolve(db: &mut SqliteConnection, chat: &str, range: Range) -> Result<Edit> {
    use Point::*;
    let (a, b, whole) = match range {
        Range::All => (
            Message(0),
            Input {
                seq: i64::MAX,
                after: i64::MAX,
            },
            true,
        ),
        Range::Between { start, end } => (start, end, false),
    };
    let low = a.position().min(b.position());
    let high = a.position().max(b.position());
    let first = low.0.saturating_add(i64::from(low.1 > 0));
    let last = high.0;
    let mut edit = Edit::default();
    let mut runs = BTreeSet::new();
    if first <= last {
        // Resolve on the server. Paging, collapsed activity groups and hidden
        // notices in the renderer cannot leave holes in the requested interval.
        let rows: Vec<(i64, Option<String>, String, bool, bool)> = sqlx::query_as(
            "SELECT seq,run_id,CASE WHEN json_extract(item,'$.type')='notice' AND (
                ltrim(json_extract(item,'$.text')) GLOB '<reference_context_update*'
                OR ltrim(json_extract(item,'$.text')) GLOB '<system_context_update>*'
                OR ltrim(json_extract(item,'$.text')) GLOB '<codex_compaction_summary>*'
                OR ltrim(json_extract(item,'$.text')) GLOB '<turn_aborted>*')
               THEN 'internal' ELSE json_extract(item,'$.type') END,
                    COALESCE(json_array_length(item,'$.calls'),0)>0,
                    COALESCE(trim(json_extract(item,'$.text')),'')!=''
             FROM messages WHERE chat_id=? AND seq BETWEEN ? AND ? ORDER BY seq",
        )
        .bind(chat)
        .bind(first)
        .bind(last)
        .fetch_all(&mut *db)
        .await?;
        for (seq, run, kind, has_calls, text) in rows {
            edit.remove.insert(seq);
            if kind == "tool" || has_calls {
                runs.insert(run);
            }
            if kind != "tool" && kind != "internal" && (!has_calls || text) {
                edit.messages += 1;
            }
        }
    }
    let closed: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT i.accepted_after,i.seq FROM inputs i JOIN runs r ON r.id=i.run_id
         WHERE r.chat_id=? AND i.message_seq IS NULL AND i.rewound=0
           AND (i.accepted_after,i.seq) BETWEEN (?,?) AND (?,?)
           AND json_extract(i.item,'$.type')='user'
           AND r.state IN ('succeeded','failed','cancelled')",
    )
    .bind(chat)
    .bind(low.0)
    .bind(low.1)
    .bind(high.0)
    .bind(high.1)
    .fetch_all(&mut *db)
    .await?;
    if !whole
        && [a, b].iter().any(|pt| match pt {
            Message(seq) => !edit.remove.contains(seq),
            Input { .. } => !closed.contains(&pt.position()),
        })
    {
        return Err(stale());
    }
    edit.messages += closed.len();
    edit.closed.extend(closed.into_iter().map(|(_, seq)| seq));
    if edit.remove.is_empty() && edit.closed.is_empty() {
        return Err(Fault::invalid("no messages in this range"));
    }
    if !runs.is_empty() {
        pair_calls(db, chat, runs, &mut edit).await?;
    }
    // A compacted prefix can cover the removed range. Journal the internal
    // cache with its source so it cannot reintroduce deleted conversation.
    if !whole
        && let Some(first) = edit
            .remove
            .first()
            .into_iter()
            .chain(edit.replace.keys().next())
            .min()
    {
        let derived: Vec<i64> = sqlx::query_scalar(
            "SELECT seq FROM messages WHERE chat_id=? AND seq>?
               AND json_extract(item,'$.type')='notice'
               AND ltrim(json_extract(item,'$.text')) GLOB '<codex_compaction_summary>*'",
        )
        .bind(chat)
        .bind(first)
        .fetch_all(&mut *db)
        .await?;
        edit.remove.extend(derived);
    }
    Ok(edit)
}

// Provider IDs can repeat, including in an imported conversation without run
// IDs. Match the ordered invocations in each run, never an ID across chats.
async fn pair_calls(
    db: &mut SqliteConnection,
    chat: &str,
    mut runs: BTreeSet<Option<String>>,
    edit: &mut Edit,
) -> Result<()> {
    let fork = runs.remove(&None);
    let runs = serde_json::to_string(&runs)?;
    let records: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT c.seq,c.run_id,json_extract(c.call,'$.id') FROM calls c
         JOIN runs r ON c.run_id=r.id WHERE r.chat_id=? AND c.run_id IN (SELECT value FROM json_each(?))
         ORDER BY c.seq",
    )
    .bind(chat)
    .bind(&runs)
    .fetch_all(&mut *db)
    .await?;
    let mut stored: HashMap<_, VecDeque<i64>> = HashMap::new();
    for (row, run, provider) in records {
        stored
            .entry((Some(run), provider))
            .or_default()
            .push_back(row);
    }
    // Avoid loading the potentially large tool outputs or raw provider data.
    type ToolRow = (i64, Option<String>, Option<String>, Option<String>);
    let rows: Vec<ToolRow> = sqlx::query_as(
        "SELECT seq,run_id,json_extract(item,'$.calls'),json_extract(item,'$.call_id')
         FROM messages WHERE chat_id=? AND (run_id IN (SELECT value FROM json_each(?)) OR (? AND run_id IS NULL))
           AND (json_extract(item,'$.type')='tool' OR json_array_length(item,'$.calls')>0
                OR (json_extract(item,'$.type')='notice'
                 AND ltrim(json_extract(item,'$.text')) GLOB '<reference_context_update*'
                 AND instr(json_extract(item,'$.text'),'[active_plan]')>0))
         ORDER BY seq",
    )
    .bind(chat)
    .bind(runs)
    .bind(fork)
    .fetch_all(&mut *db)
    .await?;
    let mut pending: HashMap<_, VecDeque<_>> = HashMap::new();
    let mut links = BTreeMap::new();
    let mut selected_plan = HashMap::new();
    for (seq, run, calls, output) in rows {
        if let Some(raw) = calls {
            for (ix, call) in serde_json::from_str::<Vec<Call>>(&raw)?
                .into_iter()
                .enumerate()
            {
                let key = (run.clone(), call.id.clone());
                let db_seq = stored.get_mut(&key).and_then(|queue| queue.pop_front());
                pending.entry(key).or_default().push_back((seq, ix));
                links.insert((seq, ix), (run.clone(), call, db_seq, None));
            }
        } else if let Some(cid) = output {
            if let Some(key) = pending.get_mut(&(run, cid)).and_then(VecDeque::pop_front)
                && let Some(link) = links.get_mut(&key)
            {
                link.3 = Some(seq);
                if link.1.name == "update_plan" {
                    selected_plan.insert(
                        link.0.clone(),
                        edit.remove.contains(&key.0) || edit.remove.contains(&seq),
                    );
                }
            } else if edit.remove.contains(&seq) {
                edit.tools += 1;
            }
        } else if selected_plan.get(&run) == Some(&true) {
            // Generated plan deltas are copies of the latest update, including
            // on a fork where the copied transcript has no live run IDs.
            edit.remove.insert(seq);
        }
    }
    let mut trim: BTreeMap<i64, BTreeSet<usize>> = BTreeMap::new();
    for ((seq, ix), (run, call, db_seq, output)) in links {
        let selected = edit.remove.contains(&seq);
        let selected_output = output.is_some_and(|s| edit.remove.contains(&s));
        if !selected && !selected_output {
            continue;
        }
        edit.tools += 1;
        if let Some(row) = db_seq {
            edit.calls.insert(row);
        }
        if call.name == "update_plan"
            && let Some(run) = run
        {
            edit.plan_runs.insert(run);
        }
        if let Some(result) = output
            && edit.remove.insert(result)
        {
            edit.paired += 1;
        }
        if !selected {
            trim.entry(seq).or_default().insert(ix);
            edit.paired += 1;
        }
    }
    // A range can start on an output when its assistant invocation also has
    // unselected text or sibling calls. Preserve those parts; journal the
    // original so undo can restore it exactly.
    for (seq, indices) in trim {
        let raw: String = sqlx::query_scalar("SELECT item FROM messages WHERE chat_id=? AND seq=?")
            .bind(chat)
            .bind(seq)
            .fetch_one(&mut *db)
            .await?;
        let Item::Assistant { text, calls, .. } = serde_json::from_str::<Item>(&raw)? else {
            return Err(stale());
        };
        let calls: Vec<_> = calls
            .into_iter()
            .enumerate()
            .filter(|(ix, _)| !indices.contains(ix))
            .map(|(_, c)| c)
            .collect();
        if text.trim().is_empty() && calls.is_empty() {
            edit.remove.insert(seq);
        } else {
            edit.replace.insert(
                seq,
                Item::Assistant {
                    text,
                    calls,
                    provider_items: Vec::new(),
                },
            );
        }
    }
    Ok(())
}
