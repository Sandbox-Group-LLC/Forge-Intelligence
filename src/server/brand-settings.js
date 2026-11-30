// PATCH /api/brand-settings/:brandProfileId — handler extracted from server.js
// for issue #671. The route shipped with NO authentication: anyone holding a
// brand id (public via share links and GET /api/context-hub/brand/:brandId)
// could overwrite brand_name, article_base_url, article_url_suffix, logo_url
// and merge arbitrary keys into settings — including factualGround, which
// every generator treats as truth.
//
// Gate: requireAuth on the registration (server.js) + verifyBrandAccess here —
// the same idiom as the other brand-scoped writes (e.g.
// /api/integrations/website/:brandProfileId/config). Owners and super admins
// pass; everyone else gets 403 before any write. Deliberately NO anonymous
// path: the only caller is the signed-in Brand Settings page (the global fetch
// interceptor in src/main.tsx injects the Clerk Bearer token), and the GET
// beside this route already 401s anonymous requests. Anonymous onboarding
// writes go through /api/context-hub/analyze's session contract, not here.
//
// Registration stays in server.js so the route-inventory snapshot is unchanged.
import { pool } from './db.js';
import { verifyBrandAccess } from './auth.js';

// GET /api/brand-settings/:brandProfileId — handler extracted from server.js for
// issue #675. The route was requireAuth but carried NO ownership check, so any
// signed-in user could read any brand's settings by id (brand ids are public via
// share links). Its PATCH twin below got verifyBrandAccess in #672; the GET now
// carries the same guard. Owners and super admins pass; everyone else gets 403
// before any read. The ownership lookup is INSIDE the try: on Express 4 + Node 22
// an awaited call escaping an async handler ends the process — a failure must
// answer 500. Registration stays in server.js (route-inventory snapshot unchanged).
export async function getBrandSettings(req, res) {
  const { brandProfileId } = req.params;
  try {
    if (!(await verifyBrandAccess(brandProfileId, req.userId))) return res.status(403).json({ error: 'Access denied' });
    const r = await pool.query(
      'SELECT id, brand_name, brand_url, article_base_url, article_url_suffix, logo_url, settings, created_at, updated_at FROM brand_profiles WHERE id = $1',
      [brandProfileId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Brand not found' });
    res.json({ success: true, settings: r.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

export async function patchBrandSettings(req, res) {
  const { brandProfileId } = req.params;
  if (!(await verifyBrandAccess(brandProfileId, req.userId))) return res.status(403).json({ error: 'Access denied' });
  const { brandName, articleBaseUrl, articleUrlSuffix, logoUrl, settings } = req.body;
  try {
    const fields = [];
    const vals = [];
    let i = 1;
    if (brandName      !== undefined) { fields.push(`brand_name = $${i++}`);        vals.push(brandName); }
    if (articleBaseUrl    !== undefined) { fields.push(`article_base_url = $${i++}`);    vals.push(articleBaseUrl); }
    if (articleUrlSuffix !== undefined) { fields.push(`article_url_suffix = $${i++}`); vals.push(articleUrlSuffix); }
    if (logoUrl        !== undefined) { fields.push(`logo_url = $${i++}`);           vals.push(logoUrl); }
    if (settings       !== undefined) {
      // If factualGround is being saved, stamp it with a timestamp so UI can show "user enrichment applied"
      const settingsWithTimestamp = { ...settings };
      if (settings.factualGround) {
        settingsWithTimestamp.factualGround = {
          ...settings.factualGround,
          _updatedAt: new Date().toISOString(),
        };
      }
      fields.push(`settings = COALESCE(settings, '{}'::jsonb) || $${i++}::jsonb`);
      vals.push(JSON.stringify(settingsWithTimestamp));
    }
    // Bump version when factualGround is saved — it is a meaningful brain update
    if (settings?.factualGround !== undefined) { fields.push(`version = COALESCE(version, 1) + 1`); }
    if (!fields.length) return res.status(400).json({ error: 'Nothing to update' });
    fields.push(`updated_at = NOW()`);
    vals.push(brandProfileId);
    await pool.query(
      `UPDATE brand_profiles SET ${fields.join(', ')} WHERE id = $${i}`,
      vals
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}
