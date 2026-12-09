import type { AgentCredential, WorkPlan } from "./responsibilities";

export function eligibleCredentials(credentials: AgentCredential[], projectId: string | null) {
  return credentials.filter((entry) => !entry.scope_chat_id &&
    (!entry.project_id || entry.project_id === projectId));
}

export function unresolvedKeys(plan: WorkPlan, credentials: AgentCredential[]) {
  const ids = new Set(plan.credential_ids);
  const resolved = new Set(credentials.filter((entry) => ids.has(entry.id)).map((entry) => entry.cred_key));
  return (plan.credential_keys ?? []).filter((key) => !resolved.has(key));
}

export function toggleCredential(plan: WorkPlan, credential: AgentCredential, checked: boolean): WorkPlan {
  const ids = new Set(plan.credential_ids);
  if (checked) ids.add(credential.id);
  else ids.delete(credential.id);
  return {
    ...plan,
    credential_ids: [...ids],
    credential_keys: (plan.credential_keys ?? []).filter((key) => key !== credential.cred_key),
  };
}

export function resolveTypedCredentials(keys: string[], eligible: AgentCredential[]):
  { ids: string[] } | { invalidKey: string } {
  const ids = new Set<string>();
  for (const key of keys) {
    const matches = eligible.filter((entry) => entry.cred_key === key);
    if (matches.length !== 1) return { invalidKey: key };
    ids.add(matches[0].id);
  }
  return { ids: [...ids] };
}
