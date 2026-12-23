use super::{
    AcpSessionRecord, AcpTurnOutcome, AcpWorker, Duration, Fault, Result, Run, Store,
    emit_cli_status_event,
};
use crate::acp::desktop;

impl Store {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn desktop_turn(
        &self,
        run: Option<&Run>,
        worker: &AcpWorker,
        existing: Option<&AcpSessionRecord>,
        project_id: &str,
        root: &std::path::Path,
        task_id: &str,
        prompt: &str,
        prompt_hash: &str,
        options: &super::CliTurnOptions,
        idle: Duration,
    ) -> Result<AcpTurnOutcome> {
        let app = desktop::native::is_app(&worker.kind, &worker.command);
        let (sid, fresh) = if app {
            if let Some(session) = existing {
                (session.external_session_id.clone(), None)
            } else {
                let mut cwd = root.to_path_buf();
                if project_id == "__global__" || root.as_os_str().is_empty() {
                    cwd = self.root.join("desktop-workspaces").join(&worker.kind);
                    tokio::fs::create_dir_all(&cwd)
                        .await
                        .map_err(Fault::internal)?;
                }
                let (sid, ready) =
                    desktop::native::Ready::start(&worker.kind, &cwd, options).await?;
                (sid, Some(ready))
            }
        } else {
            (worker.command.clone(), None)
        };
        if (app && !desktop::native::is_target(&sid))
            || existing.is_some_and(|s| s.external_session_id != sid)
        {
            return Err(Fault::conflict("桌面会话已变更，请重新绑定。"));
        }
        let _lease = self.desktop_channel_lease(&sid).await?;
        let status = |activity: &str, reply: &str| {
            if let Some(snap) =
                self.cli_runtime
                    .update_turn(task_id, Some(activity), Some(&sid), reply)
            {
                emit_cli_status_event(self, run, &snap, "running", None);
            }
        };
        let direct = if let Some(ready) = fresh {
            Some(ready)
        } else if desktop::native::is_target(&sid) {
            status("正在连接桌面后端并核对会话…", "");
            Some(desktop::native::Ready::open(&worker.kind, &sid, options).await?)
        } else {
            desktop::validate(&worker.kind, &sid).await?;
            None
        };
        // Record uncertainty before exposing any text to either transport.
        self.mark_acp_pending(task_id, worker, project_id, &sid, prompt_hash)
            .await?;
        let outcome = tokio::time::timeout(idle, async {
            if let Some(target) = direct {
                status("已连接桌面后端，等待原会话回复…", "");
                target.send(prompt, options, self, run).await
            } else {
                let delivery = desktop::enqueue(worker, prompt).map_err(|error| {
                    Fault::new(
                        axum::http::StatusCode::CONFLICT,
                        "desktop_not_delivered",
                        error.message,
                    )
                })?;
                status("已提交会话通道，等待宿主确认与助手回传…", "");
                delivery.wait().await
            }
        })
        .await
        .map_err(|_| Fault::conflict("未收到目标助手的回传。请核对会话，消息不会自动重发。"))?;
        if outcome
            .as_ref()
            .is_err_and(|e| e.code == "desktop_not_delivered")
        {
            let sql = if existing.is_some() {
                "UPDATE acp_sessions SET pending_prompt_hash=NULL WHERE task_id=?"
            } else {
                "DELETE FROM acp_sessions WHERE task_id=?"
            };
            sqlx::query(sql).bind(task_id).execute(&self.pool).await?;
        }
        let output_text = outcome?;
        self.finish_acp_session(task_id, &sid, &output_text).await?;
        status("已收到桌面助手回传", &output_text);
        Ok(AcpTurnOutcome {
            external_session_id: sid,
            resumed_existing_session: existing.is_some(),
            output_text,
            protocol_used: "desktop".into(),
        })
    }
}
