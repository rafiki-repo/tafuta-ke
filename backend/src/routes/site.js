import express from 'express';
import { success, error } from '../utils/response.js';
import pool from '../config/database.js';
import { readAppConfig, getBusinessFolder, listImagesForType } from '../services/media.js';
import { redactHiddenCoordinates } from '../utils/location.js';
import { optionalAuth } from '../middleware/auth.js';
import { checkBusinessPermission } from '../utils/permissions.js';

const router = express.Router();

// May the signed-in requester see this business's site before it is live?
// Tafuta admins and anyone with a role on the business (owner/admin/employee).
async function canPreview(user, businessId) {
  if (!user) return false;
  if (user.isAdmin) return true;
  const { hasPermission } = await checkBusinessPermission(user.userId, businessId);
  return hasPermission;
}

// GET /api/site/:tag — Public one-page business site
// Visitors only see it once it's live (website_enabled / paid hosting).
// Owners, their staff and Tafuta admins can always see a private preview
// (response has preview: true) so the site can be reviewed before payment —
// no need to switch the site on for everyone just to show the customer.
router.get('/:tag', optionalAuth, async (req, res, next) => {
  try {
    // The answer can differ by viewer (404 for visitors, preview for the
    // owner), so caches must key on the Authorization header.
    res.set('Vary', 'Authorization');
    const { tag } = req.params;

    const result = await pool.query(
      `SELECT
         b.business_id,
         b.business_name,
         b.business_tag,
         b.category,
         b.region,
         b.subdomain,
         b.logo_url,
         b.verification_tier,
         b.content_json,
         b.status,
         EXISTS (
           SELECT 1 FROM service_subscriptions ss
           WHERE ss.business_id = b.business_id
             AND ss.service_type = 'website_hosting'
             AND ss.status = 'active'
             AND (ss.expiration_date IS NULL OR ss.expiration_date > CURRENT_DATE)
         ) AS has_website_hosting,
         EXISTS (
           SELECT 1 FROM service_subscriptions ss
           WHERE ss.business_id = b.business_id
             AND ss.service_type = 'website_commerce'
             AND ss.status = 'active'
             AND (ss.expiration_date IS NULL OR ss.expiration_date > CURRENT_DATE)
         ) AS has_website_commerce
       FROM businesses b
       WHERE b.business_tag = $1 AND b.status <> 'deleted'`,
      [tag]
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error('Business not found', 'NOT_FOUND'));
    }

    const b = result.rows[0];
    const c = b.content_json || {};

    // Access control: explicit false → always blocked.
    // Not set → require active website_hosting subscription.
    const websiteEnabled = c.website_enabled;
    const isLive = b.status === 'active'
      && !(websiteEnabled === false || (websiteEnabled === undefined && !b.has_website_hosting));
    const isPreview = !isLive && await canPreview(req.user, b.business_id);
    if (!isLive && !isPreview) {
      return res.status(404).json(error('Website not available', 'WEBSITE_DISABLED'));
    }
    // Only previews are per-user and must never be cached; live public sites
    // keep their normal caching behaviour.
    if (isPreview) {
      res.set('Cache-Control', 'private, no-store');
    }
    const mediaPrimary = c.media || {};

    // Load photos from the filesystem (best-effort — empty if folder missing)
    let images = {};
    try {
      const appConfig = await readAppConfig();
      const businessFolder = getBusinessFolder(b.business_tag);
      const types = Object.keys(appConfig.image_types);
      const results = await Promise.all(
        types.map(t => listImagesForType(businessFolder, t, appConfig, b.business_tag))
      );
      types.forEach((t, i) => {
        images[t] = results[i];
      });
    } catch {
      // non-fatal — site still renders without photos
    }

    res.json(success({
      business_id: b.business_id,
      business_name: b.business_name,
      business_tag: b.business_tag,
      category: b.category,
      region: b.region,
      subdomain: b.subdomain,
      logo_url: b.logo_url,
      verification_tier: b.verification_tier,
      site_template: c.site_template || 'classic',
      color_palette: c.color_palette || null,
      website_enabled: websiteEnabled === true || b.has_website_hosting,
      preview: isPreview,
      locally_owned: c.locally_owned === true,
      commerce_enabled: b.has_website_commerce === true,
      profile: c.profile?.en || {},
      contact: c.contact || {},
      location: redactHiddenCoordinates(c.location || {}),
      hours: c.hours || {},
      images,
      media_primary: mediaPrimary,
      products: Array.isArray(c.products) ? c.products : [],
    }));
  } catch (err) {
    next(err);
  }
});

export default router;
