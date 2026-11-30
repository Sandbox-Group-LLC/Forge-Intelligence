// Reviewer write handlers extracted from server.js for issue #674. Both routes
// shipped with NO authentication while the GET beside them is requireAuth:
// POST inserted a reviewer for any body.brandProfileId (brand ids are public via
// share links and the context-hub brand endpoint), DELETE removed any reviewer
// by row id with no brand check.
//
// Gate: requireAuth on the registration (server.js) + verifyBrandAccess here.
// POST checks ownership of body.brandProfileId; DELETE resolves the row's brand
// first (404 if the row is missing) then checks ownership (403). Owners and
// super admins pass; everyone else is refused before any write. API-key callers
// (req.apiKeyAuth set, no userId) get 403 like every other brand-write route.
//
// Registration stays in server.js so the route-inventory snapshot is unchanged.
import { pool } from './db.js';
import { verifyBrandAccess } from './auth.js';

// POST /api/reviewers — add reviewer
export async function postReviewer(req, res) {
  const { brandProfileId, name, email, title } = req.body;
  if (!brandProfileId || !name || !email) return res.status(400).json({ error: 'brandProfileId, name, email required' });
  try {
    // Inside the try on purpose: the lookup is a database call, and an error
    // that escapes an Express 4 async handler ends the Node process.
    if (!(await verifyBrandAccess(brandProfileId, req.userId))) return res.status(403).json({ error: 'Access denied' });
    const result = await pool.query(
      'INSERT INTO reviewers (brand_profile_id, name, email, title) VALUES ($1,$2,$3,$4) RETURNING *',
      [brandProfileId, name, email, title || '']
    );
    res.json({ success: true, reviewer: result.rows[0] });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
}

// DELETE /api/reviewers/:id — remove reviewer (resolve the row's brand first)
export async function deleteReviewer(req, res) {
  try {
    const row = await pool.query('SELECT brand_profile_id FROM reviewers WHERE id = $1', [req.params.id]);
    if (!row.rows.length) return res.status(404).json({ error: 'Reviewer not found' });
    if (!(await verifyBrandAccess(row.rows[0].brand_profile_id, req.userId))) return res.status(403).json({ error: 'Access denied' });
    await pool.query('DELETE FROM reviewers WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
}
