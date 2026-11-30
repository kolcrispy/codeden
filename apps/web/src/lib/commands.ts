/**
 * Query keys for the composer's `/` commands: a session's own list, or a project draft's for
 * the provider it would start with. Shared so the realtime invalidation cannot drift from the
 * key `useSuggestions` reads.
 */
export const commandsKey = {
  session: (sessionId: string) => ["commands", sessionId] as const,
  project: (projectId: string, provider: string | null) =>
    ["commands", "project", projectId, provider] as const,
};
