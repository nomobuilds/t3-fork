import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Clients now draw t3_widget_set calls as a card, so their output ships with thread history.
  // The tool first shipped on 2026-12-15 (UTC) and updated_at is an ISO UTC string. Skip older
  // rows and results already marked inline before LIKE reads their payloads. Keep the tool
  // name match in step with ProjectionStore.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 1
    WHERE updated_at >= '2026-12-15'
      AND type = 'dynamic_tool'
      AND inline_work_output <> 1
      AND payload_json LIKE '%"toolName":"%t3_widget_set"%'
  `;
});
