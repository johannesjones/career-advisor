// What supabase/migrations/…_rate_limit.sql is meant to grant, in one place: checked in PGlite
// (lib/__tests__/sql-rate-limit.test.ts) and, after the migration is applied, against the project.
export const CHECK_RATE_LIMIT_FUNCTION = "app.check_rate_limit(text,integer,interval)";
export const PURGE_RATE_LIMIT_FUNCTION = "app.purge_old_rate_limit_hits()";
export const RATE_LIMIT_FUNCTIONS = [CHECK_RATE_LIMIT_FUNCTION, PURGE_RATE_LIMIT_FUNCTION] as const;

// career_app: execute on the check only; no privilege on app.rate_limit_hits, not even select.
export const CAREER_APP_RATE_LIMIT_FUNCTIONS = [CHECK_RATE_LIMIT_FUNCTION] as const;

export const RATE_LIMIT_PURGE_JOB = {
  name: "app-purge-old-rate-limit-hits",
  schedule: "*/15 * * * *",
  command: "select app.purge_old_rate_limit_hits()",
};
