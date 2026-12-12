// Publishing-queue write handlers extracted from
// src/server/routes/publishing-queue.js for issue #674. All three shipped with
// NO authentication: PATCH /queue/:id/title and PATCH /queue/:itemId let anyone
// edit any queue item (title, channels, schedule, status, publishResults), and
// POST /backfill-queue let anyone run the platform-wide staging sweep.
//
// Gate: requireAuth on the registration (publishing-queue.js) + here:
//   - The two PATCHes carry only a row id: resolve the row's brand_profile_id
//     first (404 if missing), then verifyBrandAccess (403 for non-owners).
//   - backfill-queue iterates EVERY active brand (it is account/platform-wide,
//     not brand-scoped, and has no client caller): gate it to super admins via
//     SUPER_ADMIN_IDS, the same idiom as the /api/admin/* routes. API-key
//     callers (no userId) are refused.
// Update logic is verbatim from the original handlers. Registration stays in
// publishing-queue.js so the route-inventory snapshot is unchanged.
import { pool } from './db.js';
import { verifyBrandAccess, SUPER_ADMIN_IDS } from './auth.js';
import { noteScheduledAt, wakeScheduledPublisher } from './routes/publishing-publish.js';

// PATCH /api/publishing/queue/:id/title — inline title edit
export async function patchQueueTitle(req, res) {
  try {
    const row = await pool.query('SELECT brand_profile_id FROM publishing_queue WHERE id = $1', [req.params.id]);
    if (!row.rows.length) return res.status(404).json({ error: 'Queue item not found' });
    if (!(await verifyBrandAccess(row.rows[0].brand_profile_id, req.userId))) return res.status(403).json({ error: 'Access denied' });
    const { title } = req.body;
    if (!title?.trim()) return res.status(400).json({ error: 'title required' });
    await pool.query(
      `UPDATE publishing_queue SET title = $1, updated_at = NOW() WHERE id = $2`,
      [title.trim(), req.params.id]
    );
    res.json({ success: true });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
}

// PATCH /api/publishing/queue/:itemId — channels / schedule / status / results
export async function patchQueueItem(req, res) {
  const { itemId } = req.params;
  try {
    const row = await pool.query('SELECT brand_profile_id FROM publishing_queue WHERE id = $1', [itemId]);
    if (!row.rows.length) return res.status(404).json({ error: 'Queue item not found' });
    if (!(await verifyBrandAccess(row.rows[0].brand_profile_id, req.userId))) return res.status(403).json({ error: 'Access denied' });
    const { channels, scheduledAt, status, publishResults } = req.body;
    const fields = [];
    const vals = [];
    let i = 1;
    if (channels !== undefined) { fields.push(`channels = $${i++}`); vals.push(JSON.stringify(channels)); }
    if (scheduledAt !== undefined) { fields.push(`scheduled_at = $${i++}`); vals.push(scheduledAt || null); }
    if (status !== undefined) { fields.push(`status = $${i++}`); vals.push(status); }
    if (publishResults !== undefined) {
      // Merge into existing publish_results, not overwrite
      fields.push(`publish_results = COALESCE(publish_results, '{}'::jsonb) || $${i++}::jsonb`);
      vals.push(JSON.stringify(publishResults));
    }
    fields.push(`updated_at = NOW()`);
    vals.push(itemId);
    await pool.query(`UPDATE publishing_queue SET ${fields.join(', ')} WHERE id = $${i}`, vals);
    // Tell the scheduled-publish tick when this row becomes due (Neon idle gate).
    if (scheduledAt) noteScheduledAt(scheduledAt);
    if (status === 'scheduled') wakeScheduledPublisher();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

// POST /api/publishing/backfill-queue — platform-wide staging sweep (super admin)
export async function backfillQueue(req, res) {
  if (!SUPER_ADMIN_IDS.includes(req.userId)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const bpRows = await pool.query(`SELECT id FROM brand_profiles WHERE is_active = true`);
    let totalStaged = 0;
    for (const bp of bpRows.rows) {
      const safeId = bp.id.replace(/-/g, '_');
      const tableName = `generated_content_${safeId}`;
      const tableExists = await pool.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1`,
        [tableName]
      );
      if (!tableExists.rows.length) continue;
      const approved = await pool.query(
        `SELECT id, title FROM ${tableName} WHERE compliance_status = 'approved'`
      ).catch(() => ({ rows: [] }));
      for (const art of approved.rows) {
        const r = await pool.query(
          `INSERT INTO publishing_queue (brand_profile_id, content_id, title, status, created_at, updated_at)
           VALUES ($1, $2, $3, 'staged', NOW(), NOW())
           ON CONFLICT (content_id) DO NOTHING`,
          [bp.id, art.id, art.title || 'Untitled']
        ).catch(() => ({ rowCount: 0 }));
        if (r.rowCount > 0) totalStaged++;
      }
    }
    res.json({ success: true, staged: totalStaged });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
}
