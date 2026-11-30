// PATCH /api/content/:brandSafeId/:contentId — handler extracted from
// src/server/routes/content.js for issue #674. The route shipped with NO
// authentication and interpolated the brandSafeId path segment straight into a
// table name (`generated_content_${brandSafeId}`), so anyone could overwrite any
// article's title/article_json — and the raw interpolation was an injection
// surface even behind auth.
//
// Gate: requireAuth on the registration (content.js) + here:
//   1. brandSafeId must match a strict UUID-with-underscores allowlist pattern.
//   2. It is resolved to a real brand_profiles row (404 if missing) BEFORE any
//      table name is built. The table name is derived from the RESOLVED row id,
//      never the raw path segment — no path input ever reaches SQL.
//   3. verifyBrandAccess on the resolved brand (403 for non-owners).
// Owners and super admins pass; the update logic below is verbatim from the
// original handler. Registration stays in content.js so the route-inventory
// snapshot is unchanged.
import { pool } from './db.js';
import { verifyBrandAccess } from './auth.js';

// brandSafeId is the public brand UUID with dashes turned to underscores.
const BRAND_SAFE_ID = /^[0-9a-f]{8}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{12}$/i;

export async function patchContent(req, res) {
  const { brandSafeId, contentId } = req.params;
  if (!BRAND_SAFE_ID.test(brandSafeId)) return res.status(400).json({ error: 'Invalid brand id' });
  const brandProfileId = brandSafeId.replace(/_/g, '-');
  try {
    const brandRes = await pool.query('SELECT id FROM brand_profiles WHERE id = $1', [brandProfileId]);
    if (!brandRes.rows.length) return res.status(404).json({ error: 'Brand not found' });
    if (!(await verifyBrandAccess(brandProfileId, req.userId))) return res.status(403).json({ error: 'Access denied' });
    // Table name comes from the resolved DB row, not the path segment.
    const tableName = `generated_content_${brandRes.rows[0].id.replace(/-/g, '_')}`;
    const { article_json, title } = req.body;
    const updates = [];
    const params = [];
    let pi = 1;
    if (title !== undefined) { updates.push(`title = $${pi++}`); params.push(title); }
    if (article_json !== undefined) { updates.push(`article_json = $${pi++}`); params.push(JSON.stringify(article_json)); }
    if (!updates.length) return res.json({ success: true });
    updates.push(`updated_at = NOW()`);
    params.push(contentId);
    await pool.query(
      `UPDATE ${tableName} SET ${updates.join(', ')} WHERE id = $${pi}`,
      params
    );
    res.json({ success: true });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
}
