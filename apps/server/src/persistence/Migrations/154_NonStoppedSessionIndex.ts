import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Worktree checks and recovery need every status except stopped, across all instances.
  // Provider lookups use provider_instance_id, so retire the old provider-keyed index.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_sessions_non_stopped_idx
    ON orchestration_v2_projection_provider_sessions(status)
    WHERE status <> 'stopped'
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_provider_sessions_provider_status_idx`;
});
