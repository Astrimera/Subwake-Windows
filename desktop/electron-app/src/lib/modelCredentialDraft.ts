export interface ModelCredentialDraft {
  api_key: string;
  api_key_env: string;
  clear_secret: boolean;
}

export function editModelCredential(
  current: ModelCredentialDraft,
  field: "api_key" | "api_key_env",
  value: string,
): ModelCredentialDraft {
  const selected = Boolean(value.trim());
  if (field === "api_key") {
    return {
      api_key: value,
      api_key_env: selected ? "" : current.api_key_env,
      clear_secret: selected ? false : current.clear_secret,
    };
  }
  return {
    api_key: selected ? "" : current.api_key,
    api_key_env: value,
    clear_secret: current.clear_secret,
  };
}
