/** PRs the user chose to ignore in the PRs tab, as "owner/repo#number"; kept for every session, like the row buttons. */
export const IGNORED_KEY = "pr-watch/ignored";

export function readIgnored(text: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(text ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export const toggleIgnored = (ignored: readonly string[], id: string, ignore: boolean): string[] =>
  ignore ? [...new Set([...ignored, id])] : ignored.filter((i) => i !== id);
