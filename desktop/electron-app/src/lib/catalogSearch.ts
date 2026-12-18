// Only pass displayable fields to this filter. In particular, raw service
// URLs, auth data and CLI command lines do not belong in the search index.
export function catalogSearch(query: string) {
  const tokens = query.normalize("NFKC").toLowerCase().trim().split(/\s+/).filter(Boolean);
  return (...fields: Array<string | null | undefined>) => {
    if (!tokens.length) return true;
    const label = fields.filter(Boolean).join(" ").normalize("NFKC").toLowerCase();
    return tokens.every((token) => label.includes(token));
  };
}
