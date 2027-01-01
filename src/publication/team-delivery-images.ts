import type { Database } from 'bun:sqlite';

export const deliveryPaths = 'workspace_team_delivery_paths';

/** An accepted tombstone still proves the exact path was known to this team. */
export function acceptedDeliveryPaths(db: Database, teamId: string): string[] {
  if (!db.query('SELECT 1 FROM sqlite_schema WHERE name=?').get(deliveryPaths)) return [];
  return db.query<{ path: string }, [string]>(`SELECT json_extract(payload,'$.path') AS path FROM ${deliveryPaths} WHERE goal_id=?`)
    .all(teamId).map(row => row.path);
}
