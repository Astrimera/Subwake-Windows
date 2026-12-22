-- Long-running project goals are owned by the registered manager. Top's
-- commitments retain their original admission, dispatch and delivery rules.
CREATE TABLE project_goals (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
 manager TEXT NOT NULL REFERENCES chats(id), root TEXT NOT NULL,
 title TEXT NOT NULL, objective TEXT NOT NULL, scope TEXT NOT NULL,
 acceptance TEXT NOT NULL, checks TEXT NOT NULL, artifacts TEXT NOT NULL,
 source_chat TEXT, reference_after INTEGER NOT NULL DEFAULT 0, source_input INTEGER, source_part TEXT NOT NULL,
 state TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
 version INTEGER NOT NULL DEFAULT 1, epoch INTEGER NOT NULL DEFAULT 1,
 rev INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 0,
 token_budget INTEGER NOT NULL DEFAULT 1000000, tokens_used INTEGER NOT NULL DEFAULT 0,
 budget INTEGER NOT NULL, rounds INTEGER NOT NULL DEFAULT 0, depth INTEGER NOT NULL DEFAULT 0,
 stagnant INTEGER NOT NULL DEFAULT 0, evidence_hash TEXT NOT NULL DEFAULT '',
 due_at INTEGER, resume_state TEXT, last_turn INTEGER NOT NULL DEFAULT 0,
 cursor INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 UNIQUE(source_input,source_part)
);
CREATE INDEX project_goals_queue ON project_goals(state, due_at, last_turn);
CREATE INDEX project_goals_project ON project_goals(project_id,state);
CREATE TABLE project_goal_actions (
 request_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, goal_id TEXT NOT NULL, action TEXT NOT NULL,
 source_input INTEGER, source_part TEXT, created_at INTEGER NOT NULL,
 UNIQUE(source_input,source_part)
);
CREATE UNIQUE INDEX project_goal_origin ON project_goal_actions(goal_id) WHERE action='create';
-- One isolated decision and at most one formal task per turn. A turn is
-- reserved before dispatch. Worker and receipt become visible together.
CREATE TABLE project_goal_turns (
 run_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES project_goals(id),
 epoch INTEGER NOT NULL, turn INTEGER NOT NULL, project_id TEXT NOT NULL,
 task_id TEXT UNIQUE, worker_run TEXT UNIQUE, action TEXT, usage TEXT, reconciled_at INTEGER,
 created_at INTEGER NOT NULL, UNIQUE(goal_id,epoch,turn)
);
CREATE INDEX project_goal_turn_project ON project_goal_turns(project_id,epoch);
CREATE TABLE project_goal_events (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, goal_id TEXT NOT NULL REFERENCES project_goals(id),
 epoch INTEGER NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL,
 created_at INTEGER NOT NULL, UNIQUE(goal_id,epoch,source)
);
CREATE INDEX project_goal_inbox ON project_goal_events(goal_id,epoch,seq);
CREATE TABLE project_goal_activity (
 goal_id TEXT NOT NULL REFERENCES project_goals(id), epoch INTEGER NOT NULL,
 input_seq INTEGER NOT NULL, chat_id TEXT NOT NULL, PRIMARY KEY(goal_id,epoch,input_seq,chat_id)
);
CREATE TABLE project_goal_forwarded (
 project_id TEXT NOT NULL, input_seq INTEGER NOT NULL, PRIMARY KEY(project_id,input_seq)
);
CREATE TABLE project_goal_slots (
 project_id TEXT PRIMARY KEY REFERENCES projects(id), due_at INTEGER NOT NULL
);
