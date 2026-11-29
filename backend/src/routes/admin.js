import express from 'express';
import bcrypt from 'bcryptjs';
import { requireAuth, requireAdmin, requireRole } from '../middleware/auth.js';
import { success, error, paginated } from '../utils/response.js';
import { formatCategoryName, isValidUUID } from '../utils/validation.js';
import pool from '../config/database.js';
import logger from '../utils/logger.js';
import pesapalService from '../services/pesapal.js';
import { regeneratePhotoSizes } from '../services/media.js';

const router = express.Router();

// All admin routes require authentication and admin role
router.use(requireAuth);
router.use(requireAdmin);

// GET /api/admin/businesses/pending - Get pending businesses
router.get('/businesses/pending', async (req, res, next) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);
    const limitNum = parseInt(limit, 10);

    const result = await pool.query(
      `SELECT b.business_id, b.business_name, b.category, b.region, b.subdomain,
              b.content_json, b.created_at,
              u.full_name as owner_full_name, u.phone as owner_phone, u.email as owner_email,
              b.account_admin_user_id, aa.full_name as account_admin_name,
              EXISTS (SELECT 1 FROM admin_users au WHERE au.user_id = b.account_admin_user_id AND au.is_active = TRUE) as account_admin_active
       FROM businesses b
       JOIN user_business_roles ubr ON b.business_id = ubr.business_id AND ubr.role = 'owner'
       JOIN users u ON ubr.user_id = u.user_id
       LEFT JOIN users aa ON aa.user_id = b.account_admin_user_id
       WHERE b.status = 'pending'
       ORDER BY b.created_at ASC
       LIMIT $1 OFFSET $2`,
      [limitNum, offset]
    );

    const countResult = await pool.query(
      `SELECT COUNT(*) as total FROM businesses WHERE status = 'pending'`
    );

    res.json(paginated(result.rows, {
      page: parseInt(page, 10),
      limit: limitNum,
      total: parseInt(countResult.rows[0].total, 10),
      totalPages: Math.ceil(parseInt(countResult.rows[0].total, 10) / limitNum),
    }));

  } catch (err) {
    next(err);
  }
});

// POST /api/admin/businesses/:id/approve - Approve business
router.post('/businesses/:id/approve', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { verification_tier = 'basic' } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Update business status
      const result = await client.query(
        `UPDATE businesses 
         SET status = 'active', 
             verification_tier = $1,
             approved_by = $2,
             approved_at = NOW(),
             status_changed_at = NOW(),
             updated_at = NOW()
         WHERE business_id = $3 AND status = 'pending'
         RETURNING business_id, business_name`,
        [verification_tier, req.user.userId, id]
      );

      if (result.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json(error('Business not found or already processed', 'NOT_FOUND'));
      }

      // Log audit trail
      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_value)
         VALUES ($1, 'approved_business', 'business', $2, $3)`,
        [req.user.userId, id, JSON.stringify({ verification_tier })]
      );

      await client.query('COMMIT');

      logger.info('Business approved', { businessId: id, adminId: req.user.userId });

      res.json(success({
        business_id: result.rows[0].business_id,
        business_name: result.rows[0].business_name,
        status: 'active',
      }, 'Business approved successfully'));

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

  } catch (err) {
    next(err);
  }
});

// POST /api/admin/businesses/:id/reject - Reject business
router.post('/businesses/:id/reject', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));
    }

    if (!reason) {
      return res.status(400).json(error('Rejection reason is required', 'MISSING_REASON'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Update business status
      const result = await client.query(
        `UPDATE businesses 
         SET status = 'suspended', 
             rejection_reason = $1,
             status_changed_at = NOW(),
             updated_at = NOW()
         WHERE business_id = $2 AND status = 'pending'
         RETURNING business_id, business_name`,
        [reason, id]
      );

      if (result.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json(error('Business not found or already processed', 'NOT_FOUND'));
      }

      // Log audit trail
      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, reason)
         VALUES ($1, 'rejected_business', 'business', $2, $3)`,
        [req.user.userId, id, reason]
      );

      await client.query('COMMIT');

      logger.info('Business rejected', { businessId: id, adminId: req.user.userId, reason });

      res.json(success({
        business_id: result.rows[0].business_id,
        business_name: result.rows[0].business_name,
        status: 'suspended',
      }, 'Business rejected'));

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

  } catch (err) {
    next(err);
  }
});

// GET /api/admin/businesses - Get all businesses (with optional status filter and search)
router.get('/businesses', async (req, res, next) => {
  try {
    const { page = 1, limit = 50, status, q, category, account_admin } = req.query;
    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const offset = (pageNum - 1) * limitNum;

    const conditions = [];
    const conditionParams = [];
    let paramCount = 1;

    if (status) {
      conditions.push(`b.status = $${paramCount++}`);
      conditionParams.push(status);
    } else {
      conditions.push(`b.status != 'deleted'`);
    }

    if (category) {
      conditions.push(`LOWER(b.category) = LOWER($${paramCount++})`);
      conditionParams.push(category);
    }

    // Text search matches the business name, the owner's name/phone, or the account admin's name
    if (q) {
      const p = paramCount++;
      conditions.push(
        `(b.business_name ILIKE $${p} OR u.full_name ILIKE $${p} OR u.phone ILIKE $${p} OR aa.full_name ILIKE $${p})`
      );
      conditionParams.push(`%${q}%`);
    }

    // Account admin filter: 'me', 'unassigned', or a specific team member's user ID
    if (account_admin === 'unassigned') {
      conditions.push(`b.account_admin_user_id IS NULL`);
    } else if (account_admin === 'me') {
      conditions.push(`b.account_admin_user_id = $${paramCount++}`);
      conditionParams.push(req.user.userId);
    } else if (account_admin) {
      if (!isValidUUID(account_admin)) {
        return res.status(400).json(error('Invalid account_admin filter', 'VALIDATION_ERROR'));
      }
      conditions.push(`b.account_admin_user_id = $${paramCount++}`);
      conditionParams.push(account_admin);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const allParams = [...conditionParams, limitNum, offset];

    const result = await pool.query(
      `SELECT b.business_id, b.business_name, b.category, b.region, b.subdomain,
              b.status, b.verification_tier, b.content_json, b.created_at,
              u.full_name as owner_full_name, u.phone as owner_phone,
              b.account_admin_user_id, aa.full_name as account_admin_name,
              EXISTS (SELECT 1 FROM admin_users au WHERE au.user_id = b.account_admin_user_id AND au.is_active = TRUE) as account_admin_active
       FROM businesses b
       LEFT JOIN user_business_roles ubr ON b.business_id = ubr.business_id AND ubr.role = 'owner'
       LEFT JOIN users u ON ubr.user_id = u.user_id
       LEFT JOIN users aa ON aa.user_id = b.account_admin_user_id
       ${whereClause}
       ORDER BY b.created_at DESC, b.business_id
       LIMIT $${paramCount} OFFSET $${paramCount + 1}`,
      allParams
    );

    const countResult = await pool.query(
      `SELECT COUNT(*) as total
       FROM businesses b
       LEFT JOIN user_business_roles ubr ON b.business_id = ubr.business_id AND ubr.role = 'owner'
       LEFT JOIN users u ON ubr.user_id = u.user_id
       LEFT JOIN users aa ON aa.user_id = b.account_admin_user_id
       ${whereClause}`,
      conditionParams
    );

    res.json(paginated(result.rows, {
      page: pageNum,
      limit: limitNum,
      total: parseInt(countResult.rows[0].total, 10),
      totalPages: Math.ceil(parseInt(countResult.rows[0].total, 10) / limitNum),
    }));

  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/businesses/:id/verification - Update business verification tier
router.patch('/businesses/:id/verification', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { verification_tier } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));
    }

    if (!['basic', 'verified', 'premium'].includes(verification_tier)) {
      return res.status(400).json(error('Invalid verification tier', 'INVALID_TIER'));
    }

    const result = await pool.query(
      `UPDATE businesses
       SET verification_tier = $1, updated_at = NOW()
       WHERE business_id = $2 AND status != 'deleted'
       RETURNING business_id, business_name, verification_tier`,
      [verification_tier, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error('Business not found', 'NOT_FOUND'));
    }

    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_value)
       VALUES ($1, 'updated_business_verification', 'business', $2, $3)`,
      [req.user.userId, id, JSON.stringify({ verification_tier })]
    );

    logger.info('Business verification updated', { businessId: id, adminId: req.user.userId, tier: verification_tier });

    res.json(success(result.rows[0], 'Business verification tier updated'));

  } catch (err) {
    next(err);
  }
});

// GET /api/admin/analytics - Get analytics data
router.get('/analytics', async (req, res, next) => {
  try {
    // Total counts
    const totalUsers = await pool.query(`SELECT COUNT(*) as count FROM users WHERE status != 'deleted'`);
    const totalBusinesses = await pool.query(`SELECT COUNT(*) as count FROM businesses WHERE status = 'active'`);
    const pendingBusinesses = await pool.query(`SELECT COUNT(*) as count FROM businesses WHERE status = 'pending'`);
    const totalRevenue = await pool.query(`SELECT COALESCE(SUM(total_amount), 0) as total FROM transactions WHERE status = 'completed'`);

    // Recent transactions
    const recentTransactions = await pool.query(
      `SELECT COUNT(*) as count, COALESCE(SUM(total_amount), 0) as total
       FROM transactions 
       WHERE status = 'completed' AND completed_at > NOW() - INTERVAL '30 days'`
    );

    // Active subscriptions by type
    const subscriptionsByType = await pool.query(
      `SELECT service_type, COUNT(*) as count
       FROM service_subscriptions
       WHERE status = 'active' AND (expiration_date IS NULL OR expiration_date > CURRENT_DATE)
       GROUP BY service_type`
    );

    // Businesses by category
    const businessesByCategory = await pool.query(
      `SELECT category, COUNT(*) as count
       FROM businesses
       WHERE status = 'active'
       GROUP BY category
       ORDER BY count DESC
       LIMIT 10`
    );

    // Businesses by region
    const businessesByRegion = await pool.query(
      `SELECT region, COUNT(*) as count
       FROM businesses
       WHERE status = 'active'
       GROUP BY region
       ORDER BY count DESC`
    );

    res.json(success({
      totals: {
        users: parseInt(totalUsers.rows[0].count, 10),
        businesses: parseInt(totalBusinesses.rows[0].count, 10),
        pending_businesses: parseInt(pendingBusinesses.rows[0].count, 10),
        total_revenue: parseFloat(totalRevenue.rows[0].total),
      },
      recent: {
        transactions_30d: parseInt(recentTransactions.rows[0].count, 10),
        revenue_30d: parseFloat(recentTransactions.rows[0].total),
      },
      subscriptions_by_type: subscriptionsByType.rows,
      businesses_by_category: businessesByCategory.rows,
      businesses_by_region: businessesByRegion.rows,
    }));

  } catch (err) {
    next(err);
  }
});

// GET /api/admin/analytics/business-growth - Active business signups over time
router.get('/analytics/business-growth', async (req, res, next) => {
  try {
    const granularity = req.query.granularity === 'week' ? 'week' : 'month';

    // period is returned as a plain YYYY-MM-DD string, not a timestamp — a
    // Date object here would get reinterpreted through the server's local
    // timezone on serialization and the browser's on parsing, silently
    // shifting bucket boundaries by hours (enough to flip a business into
    // the wrong week/month).
    const result = await pool.query(
      // Businesses activated without going through the approve endpoint can
      // have approved_at = NULL; fall back to status_changed_at / created_at
      // so they never produce a NULL period (which crashed the chart).
      `SELECT TO_CHAR(DATE_TRUNC($1, COALESCE(approved_at, status_changed_at, created_at)), 'YYYY-MM-DD') AS period,
              COUNT(*) AS count
       FROM businesses
       WHERE status = 'active'
       GROUP BY 1
       ORDER BY 1 ASC`,
      [granularity]
    );

    let cumulative = 0;
    const growth = result.rows.map((row) => {
      const count = parseInt(row.count, 10);
      cumulative += count;
      return { period: row.period, count, cumulative };
    });

    res.json(success({ granularity, growth }));

  } catch (err) {
    next(err);
  }
});

// GET /api/admin/auth-logs - Get authentication logs
router.get('/auth-logs', async (req, res, next) => {
  try {
    const { page = 1, limit = 50, event_type, user_id } = req.query;
    const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);
    const limitNum = parseInt(limit, 10);

    let whereClause = '';
    const params = [];
    let paramCount = 1;

    if (event_type) {
      whereClause += ` WHERE event_type = $${paramCount++}`;
      params.push(event_type);
    }

    if (user_id) {
      whereClause += whereClause ? ' AND' : ' WHERE';
      whereClause += ` user_id = $${paramCount++}`;
      params.push(user_id);
    }

    params.push(limitNum);
    params.push(offset);

    const result = await pool.query(
      `SELECT log_id, user_id, phone, email, event_type, ip_address, timestamp
       FROM auth_logs
       ${whereClause}
       ORDER BY timestamp DESC
       LIMIT $${paramCount++} OFFSET $${paramCount++}`,
      params
    );

    const countResult = await pool.query(
      `SELECT COUNT(*) as total FROM auth_logs ${whereClause}`,
      params.slice(0, paramCount - 3)
    );

    res.json(paginated(result.rows, {
      page: parseInt(page, 10),
      limit: limitNum,
      total: parseInt(countResult.rows[0].total, 10),
      totalPages: Math.ceil(parseInt(countResult.rows[0].total, 10) / limitNum),
    }));

  } catch (err) {
    next(err);
  }
});

// GET /api/admin/audit-logs - Get audit logs
router.get('/audit-logs', async (req, res, next) => {
  try {
    const { page = 1, limit = 50, action, entity_type } = req.query;
    const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);
    const limitNum = parseInt(limit, 10);

    let whereClause = '';
    const params = [];
    let paramCount = 1;

    if (action) {
      whereClause += ` WHERE action = $${paramCount++}`;
      params.push(action);
    }

    if (entity_type) {
      whereClause += whereClause ? ' AND' : ' WHERE';
      whereClause += ` entity_type = $${paramCount++}`;
      params.push(entity_type);
    }

    params.push(limitNum);
    params.push(offset);

    const result = await pool.query(
      `SELECT a.log_id, a.actor_id, a.action, a.entity_type, a.entity_id, 
              a.old_value, a.new_value, a.reason, a.timestamp,
              u.full_name as actor_name
       FROM audit_logs a
       LEFT JOIN users u ON a.actor_id = u.user_id
       ${whereClause}
       ORDER BY a.timestamp DESC
       LIMIT $${paramCount++} OFFSET $${paramCount++}`,
      params
    );

    const countResult = await pool.query(
      `SELECT COUNT(*) as total FROM audit_logs ${whereClause}`,
      params.slice(0, paramCount - 3)
    );

    res.json(paginated(result.rows, {
      page: parseInt(page, 10),
      limit: limitNum,
      total: parseInt(countResult.rows[0].total, 10),
      totalPages: Math.ceil(parseInt(countResult.rows[0].total, 10) / limitNum),
    }));

  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/subscriptions/:id/adjust - Adjust subscription
router.patch('/subscriptions/:id/adjust', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { months_adjustment, reason } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid subscription ID', 'INVALID_ID'));
    }

    if (!months_adjustment || !reason) {
      return res.status(400).json(error('months_adjustment and reason are required', 'VALIDATION_ERROR'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Get current subscription
      const currentResult = await client.query(
        `SELECT * FROM service_subscriptions WHERE subscription_id = $1`,
        [id]
      );

      if (currentResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json(error('Subscription not found', 'NOT_FOUND'));
      }

      const current = currentResult.rows[0];

      // Calculate new values
      const newMonthsPaid = current.months_paid + parseInt(months_adjustment, 10);
      const newExpirationDate = current.expiration_date 
        ? new Date(current.expiration_date.getTime() + (months_adjustment * 30 * 24 * 60 * 60 * 1000))
        : new Date(Date.now() + (months_adjustment * 30 * 24 * 60 * 60 * 1000));

      // Update subscription
      const result = await client.query(
        `UPDATE service_subscriptions
         SET months_paid = $1,
             expiration_date = $2,
             updated_at = NOW()
         WHERE subscription_id = $3
         RETURNING *`,
        [newMonthsPaid, newExpirationDate, id]
      );

      // Log audit trail
      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_value, new_value, reason)
         VALUES ($1, 'adjusted_subscription', 'subscription', $2, $3, $4, $5)`,
        [
          req.user.userId,
          id,
          JSON.stringify({ months_paid: current.months_paid, expiration_date: current.expiration_date }),
          JSON.stringify({ months_paid: newMonthsPaid, expiration_date: newExpirationDate }),
          reason,
        ]
      );

      await client.query('COMMIT');

      logger.info('Subscription adjusted', { subscriptionId: id, adminId: req.user.userId, adjustment: months_adjustment });

      res.json(success(result.rows[0], 'Subscription adjusted successfully'));

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

  } catch (err) {
    next(err);
  }
});

// GET /api/admin/users - Get all users (with optional text search)
router.get('/users', async (req, res, next) => {
  try {
    const { page = 1, limit = 50, status, verification_tier, q } = req.query;
    const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);
    const limitNum = parseInt(limit, 10);

    const params = [];
    let paramCount = 1;
    let whereClause;

    if (status) {
      whereClause = `WHERE u.status = $${paramCount++}`;
      params.push(status);
    } else {
      whereClause = `WHERE u.status != 'deleted'`;
    }

    if (verification_tier) {
      whereClause += ` AND u.verification_tier = $${paramCount++}`;
      params.push(verification_tier);
    }

    if (q) {
      const pNum = paramCount++;
      whereClause += ` AND (u.full_name ILIKE $${pNum} OR u.nickname ILIKE $${pNum} OR u.email ILIKE $${pNum} OR u.phone ILIKE $${pNum})`;
      params.push(`%${q}%`);
    }

    params.push(limitNum);
    params.push(offset);

    const result = await pool.query(
      `SELECT u.user_id, u.full_name, u.nickname, u.phone, u.email,
              u.verification_tier, u.status, u.phone_verified, u.email_verified,
              u.created_at, u.last_login_at,
              (SELECT role FROM admin_users WHERE user_id = u.user_id AND is_active = TRUE LIMIT 1) as admin_role
       FROM users u
       ${whereClause}
       ORDER BY u.created_at DESC
       LIMIT $${paramCount++} OFFSET $${paramCount++}`,
      params
    );

    const countResult = await pool.query(
      `SELECT COUNT(*) as total FROM users u ${whereClause}`,
      params.slice(0, paramCount - 3)
    );

    res.json(paginated(result.rows, {
      page: parseInt(page, 10),
      limit: limitNum,
      total: parseInt(countResult.rows[0].total, 10),
      totalPages: Math.ceil(parseInt(countResult.rows[0].total, 10) / limitNum),
    }));

  } catch (err) {
    next(err);
  }
});

// GET /api/admin/users/:id - Get single user with admin info
router.get('/users/:id', async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid user ID', 'INVALID_ID'));
    }

    const result = await pool.query(
      `SELECT u.user_id, u.full_name, u.nickname, u.phone, u.email,
              u.verification_tier, u.status, u.phone_verified, u.email_verified,
              u.last_login_at, u.created_at,
              (SELECT role FROM admin_users WHERE user_id = u.user_id LIMIT 1) as admin_role,
              (SELECT is_active FROM admin_users WHERE user_id = u.user_id LIMIT 1) as admin_is_active
       FROM users u
       WHERE u.user_id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error('User not found', 'NOT_FOUND'));
    }

    res.json(success(result.rows[0]));

  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/users/:id - Update user profile and/or admin role
router.patch('/users/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { full_name, nickname, email, phone, status, admin_role } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid user ID', 'INVALID_ID'));
    }

    if (status !== undefined && !['active', 'deactivated', 'suspended'].includes(status)) {
      return res.status(400).json(error('Invalid status value', 'INVALID_STATUS'));
    }

    const validRoles = ['super_admin', 'admin', 'support_staff', null];
    if (admin_role !== undefined && !validRoles.includes(admin_role)) {
      return res.status(400).json(error('Invalid admin role', 'INVALID_ROLE'));
    }

    const roleHierarchy = { super_admin: 3, admin: 2, support_staff: 1 };
    const actorLevel = roleHierarchy[req.user.adminRole] || 0;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Get target user's current admin role
      const currentAdminResult = await client.query(
        `SELECT role FROM admin_users WHERE user_id = $1 AND is_active = TRUE`,
        [id]
      );
      const currentAdminRole = currentAdminResult.rows[0]?.role || null;

      // Enforce privilege: actor cannot grant or remove a role higher than their own
      if (admin_role !== undefined) {
        if (admin_role !== null) {
          const targetLevel = roleHierarchy[admin_role] || 0;
          if (actorLevel < targetLevel) {
            await client.query('ROLLBACK');
            return res.status(403).json(error('You cannot grant a role higher than your own', 'FORBIDDEN'));
          }
        } else if (currentAdminRole) {
          const currentLevel = roleHierarchy[currentAdminRole] || 0;
          if (actorLevel < currentLevel) {
            await client.query('ROLLBACK');
            return res.status(403).json(error('You cannot remove a role higher than your own', 'FORBIDDEN'));
          }
        }
      }

      // Build user profile update
      const updates = [];
      const values = [];
      let paramCount = 1;

      if (full_name !== undefined) { updates.push(`full_name = $${paramCount++}`); values.push(full_name); }
      if (nickname !== undefined) { updates.push(`nickname = $${paramCount++}`); values.push(nickname); }
      if (email !== undefined) { updates.push(`email = $${paramCount++}`); values.push(email || null); }
      if (phone !== undefined) { updates.push(`phone = $${paramCount++}`); values.push(phone || null); }
      if (status !== undefined) { updates.push(`status = $${paramCount++}`); values.push(status); }

      let updatedUser = null;
      if (updates.length > 0) {
        updates.push(`updated_at = NOW()`);
        values.push(id);
        const result = await client.query(
          `UPDATE users SET ${updates.join(', ')}
           WHERE user_id = $${paramCount}
           RETURNING user_id, full_name, nickname, phone, email, status, verification_tier`,
          values
        );
        if (result.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json(error('User not found', 'NOT_FOUND'));
        }
        updatedUser = result.rows[0];
      }

      // Handle admin role change
      if (admin_role !== undefined) {
        if (admin_role === null) {
          await client.query(`DELETE FROM admin_users WHERE user_id = $1`, [id]);
        } else {
          await client.query(
            `INSERT INTO admin_users (user_id, role, is_active, created_by)
             VALUES ($1, $2, TRUE, $3)
             ON CONFLICT (user_id) DO UPDATE SET role = $2, is_active = TRUE, created_by = $3`,
            [id, admin_role, req.user.userId]
          );
        }
      }

      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_value)
         VALUES ($1, 'updated_user', 'user', $2, $3)`,
        [req.user.userId, id, JSON.stringify(req.body)]
      );

      await client.query('COMMIT');

      logger.info('Admin updated user', { targetUserId: id, adminId: req.user.userId });

      const finalAdminRole = admin_role !== undefined ? admin_role : currentAdminRole;
      res.json(success({
        ...(updatedUser || { user_id: id }),
        admin_role: finalAdminRole,
      }, 'User updated successfully'));

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/users/:id/verification - Update user verification tier and/or manually override phone/email verified flags
router.patch('/users/:id/verification', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { verification_tier, phone_verified, email_verified, reason } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid user ID', 'INVALID_ID'));
    }

    if (verification_tier === undefined && phone_verified === undefined && email_verified === undefined) {
      return res.status(400).json(error('At least one of verification_tier, phone_verified, email_verified is required', 'VALIDATION_ERROR'));
    }

    if (verification_tier !== undefined && !['unverified', 'basic', 'verified', 'premium'].includes(verification_tier)) {
      return res.status(400).json(error('Invalid verification tier', 'INVALID_TIER'));
    }

    if (phone_verified !== undefined && typeof phone_verified !== 'boolean') {
      return res.status(400).json(error('phone_verified must be a boolean', 'VALIDATION_ERROR'));
    }

    if (email_verified !== undefined && typeof email_verified !== 'boolean') {
      return res.status(400).json(error('email_verified must be a boolean', 'VALIDATION_ERROR'));
    }

    if ((phone_verified !== undefined || email_verified !== undefined) && (!reason || !reason.trim())) {
      return res.status(400).json(error('reason is required', 'VALIDATION_ERROR'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const current = await client.query(
        `SELECT phone_verified, email_verified, verification_tier
         FROM users WHERE user_id = $1 FOR UPDATE`,
        [id]
      );

      if (current.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json(error('User not found', 'NOT_FOUND'));
      }

      const before = current.rows[0];

      const updates = [];
      const values = [];
      let paramCount = 1;
      const oldValue = {};
      const newValue = {};

      if (verification_tier !== undefined) {
        updates.push(`verification_tier = $${paramCount++}`);
        values.push(verification_tier);
        oldValue.verification_tier = before.verification_tier;
        newValue.verification_tier = verification_tier;
      }
      if (phone_verified !== undefined) {
        updates.push(`phone_verified = $${paramCount++}`);
        values.push(phone_verified);
        oldValue.phone_verified = before.phone_verified;
        newValue.phone_verified = phone_verified;
      }
      if (email_verified !== undefined) {
        updates.push(`email_verified = $${paramCount++}`);
        values.push(email_verified);
        oldValue.email_verified = before.email_verified;
        newValue.email_verified = email_verified;
      }

      updates.push(`updated_at = NOW()`);
      values.push(id);

      const result = await client.query(
        `UPDATE users
         SET ${updates.join(', ')}
         WHERE user_id = $${paramCount}
         RETURNING user_id, full_name, verification_tier, phone_verified, email_verified`,
        values
      );

      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_value, new_value, reason)
         VALUES ($1, 'updated_user_verification', 'user', $2, $3, $4, $5)`,
        [req.user.userId, id, JSON.stringify(oldValue), JSON.stringify(newValue), reason || null]
      );

      await client.query('COMMIT');

      logger.info('User verification updated', { userId: id, adminId: req.user.userId, oldValue, newValue });

      res.json(success(result.rows[0], 'User verification updated'));

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/users/:id/password - Admin sets/resets a user's password
router.patch('/users/:id/password', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { newPassword, reason } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid user ID', 'INVALID_ID'));
    }

    if (!newPassword || newPassword.length < 8) {
      return res.status(400).json(error('New password must be at least 8 characters', 'VALIDATION_ERROR'));
    }

    if (!reason || !reason.trim()) {
      return res.status(400).json(error('reason is required', 'VALIDATION_ERROR'));
    }

    const existing = await pool.query(`SELECT user_id FROM users WHERE user_id = $1`, [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json(error('User not found', 'NOT_FOUND'));
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await pool.query(
      `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE user_id = $2`,
      [newHash, id]
    );

    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_value, new_value, reason)
       VALUES ($1, 'admin_reset_password', 'user', $2, NULL, $3, $4)`,
      [req.user.userId, id, JSON.stringify({ password_reset: true }), reason.trim()]
    );

    logger.info('Admin reset user password', { userId: id, adminId: req.user.userId });

    res.json(success({ message: 'Password reset successfully' }));

  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/users/:id/status - Soft-delete/restore a user (any valid status to any other)
const USER_STATUSES = ['active', 'deactivated', 'suspended', 'deleted'];
router.patch('/users/:id/status', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, reason } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid user ID', 'INVALID_ID'));
    }
    if (!USER_STATUSES.includes(status)) {
      return res.status(400).json(error('Invalid status', 'VALIDATION_ERROR'));
    }
    if (!reason || !reason.trim()) {
      return res.status(400).json(error('reason is required', 'VALIDATION_ERROR'));
    }
    if (id === req.user.userId) {
      return res.status(400).json(error('You cannot change your own account status', 'VALIDATION_ERROR'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const current = await client.query(
        `SELECT status FROM users WHERE user_id = $1 FOR UPDATE`,
        [id]
      );
      if (current.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json(error('User not found', 'NOT_FOUND'));
      }
      const oldStatus = current.rows[0].status;

      if (oldStatus === status) {
        await client.query('ROLLBACK');
        return res.status(400).json(error('User already has this status', 'VALIDATION_ERROR'));
      }

      const result = await client.query(
        `UPDATE users
         SET status = $1, status_changed_at = NOW(), updated_at = NOW()
         WHERE user_id = $2
         RETURNING user_id, full_name, status`,
        [status, id]
      );

      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_value, new_value, reason)
         VALUES ($1, 'user_status_changed', 'user', $2, $3, $4, $5)`,
        [
          req.user.userId,
          id,
          JSON.stringify({ status: oldStatus }),
          JSON.stringify({ status }),
          reason,
        ]
      );

      await client.query('COMMIT');

      logger.info('User status changed', { targetUserId: id, adminId: req.user.userId, oldStatus, newStatus: status });

      res.json(success(result.rows[0], 'User status updated'));

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

const CATEGORY_NAME_MAX_LENGTH = 80;
const CATEGORY_LIST_MAX_LENGTH = 100;
const CATEGORY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 &/()+'.-]*$/;

function validateCategoryName(raw) {
  const category = formatCategoryName(raw);
  if (!category) {
    return { valid: false, message: 'Category name cannot be blank' };
  }
  if (category.length > CATEGORY_NAME_MAX_LENGTH) {
    return { valid: false, message: `Category name must be ${CATEGORY_NAME_MAX_LENGTH} characters or less` };
  }
  if (!CATEGORY_NAME_PATTERN.test(category)) {
    return {
      valid: false,
      message: 'Category name can only contain letters, numbers, spaces, &, /, (, ), +, apostrophes, periods, and hyphens',
    };
  }
  return { valid: true, category };
}

function normalizeCategories(categories) {
  if (!Array.isArray(categories)) {
    return { valid: false, message: 'categories must be an array' };
  }
  if (categories.length > CATEGORY_LIST_MAX_LENGTH) {
    return { valid: false, message: `No more than ${CATEGORY_LIST_MAX_LENGTH} categories are allowed` };
  }

  const seen = new Set();
  const result = [];
  for (const raw of categories) {
    const validation = validateCategoryName(raw);
    if (!validation.valid) {
      return { valid: false, message: validation.message };
    }

    const key = validation.category.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(validation.category);
    }
  }

  if (result.length === 0) {
    return { valid: false, message: 'At least one category is required' };
  }

  return { valid: true, categories: result.sort((a, b) => a.localeCompare(b)) };
}

async function getConfiguredCategories() {
  const result = await pool.query(`SELECT value FROM system_config WHERE key = 'categories'`);
  return Array.isArray(result.rows[0]?.value)
    ? result.rows[0].value.map(formatCategoryName)
    : [];
}

// PATCH /api/admin/categories/rename - Rename one category and update assigned businesses
router.patch('/categories/rename', requireRole('admin'), async (req, res, next) => {
  try {
    const oldValidation = validateCategoryName(req.body.old_category);
    const newValidation = validateCategoryName(req.body.new_category);

    if (!oldValidation.valid) {
      return res.status(400).json(error(oldValidation.message, 'VALIDATION_ERROR'));
    }
    if (!newValidation.valid) {
      return res.status(400).json(error(newValidation.message, 'VALIDATION_ERROR'));
    }

    const oldCategory = oldValidation.category;
    const newCategory = newValidation.category;
    const configuredCategories = await getConfiguredCategories();
    const existingCategory = configuredCategories.find(
      (category) => category.toLowerCase() === oldCategory.toLowerCase()
    );

    if (!existingCategory) {
      return res.status(404).json(error('Category not found', 'NOT_FOUND'));
    }

    const duplicate = configuredCategories.some(
      (category) =>
        category.toLowerCase() === newCategory.toLowerCase() &&
        category.toLowerCase() !== existingCategory.toLowerCase()
    );
    if (duplicate) {
      return res.status(409).json(error('That category already exists', 'CATEGORY_EXISTS'));
    }

    const categories = configuredCategories
      .map((category) => (
        category.toLowerCase() === existingCategory.toLowerCase() ? newCategory : category
      ))
      .sort((a, b) => a.localeCompare(b));

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const configResult = await client.query(
        `UPDATE system_config
         SET value = $1, updated_by = $2, updated_at = NOW()
         WHERE key = 'categories'
         RETURNING value`,
        [JSON.stringify(categories), req.user.userId]
      );

      const businessResult = await client.query(
        `UPDATE businesses
         SET category = $1,
             content_json = CASE
               WHEN content_json #> '{profile,en}' IS NOT NULL
                 THEN jsonb_set(content_json, '{profile,en,category}', to_jsonb($3::text), true)
               ELSE content_json
             END,
             updated_at = NOW()
         WHERE LOWER(category) = LOWER($2)
         RETURNING business_id`,
        [newCategory, existingCategory, newCategory]
      );

      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, new_value)
         VALUES ($1, 'renamed_category', 'system_config', $2)`,
        [
          req.user.userId,
          JSON.stringify({
            old_category: existingCategory,
            new_category: newCategory,
            businesses_updated: businessResult.rowCount,
          }),
        ]
      );

      await client.query('COMMIT');

      res.json(success({
        categories: configResult.rows[0].value,
        old_category: existingCategory,
        new_category: newCategory,
        businesses_updated: businessResult.rowCount,
      }, 'Category renamed'));
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/categories - Get configured business categories
router.get('/categories', requireRole('admin'), async (req, res, next) => {
  try {
    const categories = await getConfiguredCategories();
    res.json(success({ categories }));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/categories - Replace configured business categories
router.patch('/categories', requireRole('admin'), async (req, res, next) => {
  try {
    const normalized = normalizeCategories(req.body.categories);
    if (!normalized.valid) {
      return res.status(400).json(error(normalized.message, 'VALIDATION_ERROR'));
    }
    const { categories } = normalized;

    const result = await pool.query(
      `INSERT INTO system_config (key, value, description, updated_by, updated_at)
       VALUES ('categories', $1, 'Available business categories', $2, NOW())
       ON CONFLICT (key) DO UPDATE
       SET value = $1, updated_by = $2, updated_at = NOW()
       RETURNING value`,
      [JSON.stringify(categories), req.user.userId]
    );

    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, entity_type, new_value)
       VALUES ($1, 'updated_categories', 'system_config', $2)`,
      [req.user.userId, JSON.stringify({ categories })]
    );

    logger.info('Categories updated', { adminId: req.user.userId, count: categories.length });
    res.json(success({ categories: result.rows[0].value }, 'Categories updated'));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/businesses/:id/category - Update one business category
router.patch('/businesses/:id/category', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const validation = validateCategoryName(req.body.category);

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));
    }
    if (!validation.valid) {
      return res.status(400).json(error(validation.message, 'VALIDATION_ERROR'));
    }

    const configuredCategories = await getConfiguredCategories();
    const category = configuredCategories.find(
      (configured) => configured.toLowerCase() === validation.category.toLowerCase()
    );
    if (!category) {
      return res.status(400).json(error('Category must exist in the configured category list before assigning it to a business', 'INVALID_CATEGORY'));
    }

    const result = await pool.query(
      `UPDATE businesses
       SET category = $1,
           content_json = CASE
             WHEN content_json #> '{profile,en}' IS NOT NULL
               THEN jsonb_set(content_json, '{profile,en,category}', to_jsonb($3::text), true)
             ELSE content_json
           END,
           updated_at = NOW()
       WHERE business_id = $2 AND status != 'deleted'
       RETURNING business_id, business_name, category, updated_at`,
      [category, id, category]
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error('Business not found', 'NOT_FOUND'));
    }

    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_value)
       VALUES ($1, 'updated_business_category', 'business', $2, $3)`,
      [req.user.userId, id, JSON.stringify({ category })]
    );

    res.json(success(result.rows[0], 'Business category updated'));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/businesses/:id/owner - Transfer business ownership to another user
router.patch('/businesses/:id/owner', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { new_owner_user_id, reason } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));
    }
    if (!new_owner_user_id || !isValidUUID(new_owner_user_id)) {
      return res.status(400).json(error('new_owner_user_id is required', 'VALIDATION_ERROR'));
    }
    if (!reason || !reason.trim()) {
      return res.status(400).json(error('reason is required', 'VALIDATION_ERROR'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const businessResult = await client.query(
        `SELECT business_id FROM businesses WHERE business_id = $1`,
        [id]
      );
      if (businessResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json(error('Business not found', 'NOT_FOUND'));
      }

      const newOwnerResult = await client.query(
        `SELECT user_id, full_name, email FROM users WHERE user_id = $1`,
        [new_owner_user_id]
      );
      if (newOwnerResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json(error('User not found', 'NOT_FOUND'));
      }
      const newOwner = newOwnerResult.rows[0];

      const currentOwnerResult = await client.query(
        `SELECT user_id FROM user_business_roles
         WHERE business_id = $1 AND role = 'owner' AND is_deleted = false
         LIMIT 1`,
        [id]
      );
      const currentOwnerUserId = currentOwnerResult.rows[0]?.user_id || null;

      if (currentOwnerUserId === new_owner_user_id) {
        await client.query('ROLLBACK');
        return res.status(400).json(error('User is already the owner of this business', 'VALIDATION_ERROR'));
      }

      // Soft-delete the new owner's existing role on this business, if any, to avoid a
      // stray duplicate row once they're inserted as owner below.
      await client.query(
        `UPDATE user_business_roles
         SET is_deleted = true, updated_at = NOW()
         WHERE business_id = $1 AND user_id = $2 AND is_deleted = false`,
        [id, new_owner_user_id]
      );

      // Fully remove the previous owner's access — there is no staff-management UI
      // today to keep them around in a demoted role.
      if (currentOwnerUserId) {
        await client.query(
          `UPDATE user_business_roles
           SET is_deleted = true, updated_at = NOW()
           WHERE business_id = $1 AND role = 'owner' AND is_deleted = false`,
          [id]
        );
      }

      await client.query(
        `INSERT INTO user_business_roles (user_id, business_id, role)
         VALUES ($1, $2, 'owner')`,
        [new_owner_user_id, id]
      );

      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_value, new_value, reason)
         VALUES ($1, 'business_owner_transferred', 'business', $2, $3, $4, $5)`,
        [
          req.user.userId,
          id,
          JSON.stringify({ user_id: currentOwnerUserId }),
          JSON.stringify({ user_id: newOwner.user_id }),
          reason,
        ]
      );

      await client.query('COMMIT');

      logger.info('Business owner transferred', { businessId: id, adminId: req.user.userId, newOwnerUserId: new_owner_user_id });

      res.json(success({
        owner: { user_id: newOwner.user_id, full_name: newOwner.full_name, email: newOwner.email },
      }, 'Business owner updated'));

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/team - Active admin team members (for the account-admin picker)
router.get('/team', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT u.user_id, u.full_name, u.email
       FROM users u
       WHERE u.status != 'deleted'
         AND EXISTS (SELECT 1 FROM admin_users au WHERE au.user_id = u.user_id AND au.is_active = TRUE)
       ORDER BY u.full_name ASC`
    );
    res.json(success(result.rows));
  } catch (err) {
    next(err);
  }
});

// PUT /api/admin/businesses/:id/account-admin - Assign or clear the account admin (any admin)
router.put('/businesses/:id/account-admin', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { user_id } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));
    }
    if (user_id !== null && (typeof user_id !== 'string' || !isValidUUID(user_id))) {
      return res.status(400).json(error('user_id must be a valid user ID or null', 'VALIDATION_ERROR'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const current = await client.query(
        `SELECT account_admin_user_id FROM businesses WHERE business_id = $1 FOR UPDATE`,
        [id]
      );
      if (current.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json(error('Business not found', 'NOT_FOUND'));
      }
      const oldUserId = current.rows[0].account_admin_user_id;

      let assignee = null;
      if (user_id !== null) {
        const adminResult = await client.query(
          `SELECT u.user_id, u.full_name
           FROM users u
           JOIN admin_users au ON au.user_id = u.user_id AND au.is_active = TRUE
           WHERE u.user_id = $1
           LIMIT 1`,
          [user_id]
        );
        if (adminResult.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(400).json(error('User is not an active admin team member', 'VALIDATION_ERROR'));
        }
        assignee = adminResult.rows[0];
      }

      if (oldUserId === user_id) {
        await client.query('ROLLBACK');
        return res.json(success({
          account_admin: assignee && { user_id: assignee.user_id, full_name: assignee.full_name, active: true },
        }, 'No change'));
      }

      await client.query(
        `UPDATE businesses SET account_admin_user_id = $1 WHERE business_id = $2`,
        [user_id, id]
      );

      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_value, new_value)
         VALUES ($1, 'business_account_admin_changed', 'business', $2, $3, $4)`,
        [req.user.userId, id, JSON.stringify({ user_id: oldUserId }), JSON.stringify({ user_id })]
      );

      await client.query('COMMIT');

      logger.info('Business account admin changed', { businessId: id, adminId: req.user.userId, from: oldUserId, to: user_id });

      res.json(success({
        account_admin: assignee && { user_id: assignee.user_id, full_name: assignee.full_name, active: true },
      }, 'Account admin updated'));
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/businesses/:id/status - Change business status (any valid status to any other)
const BUSINESS_STATUSES = ['pending', 'active', 'suspended', 'deleted'];
router.patch('/businesses/:id/status', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, reason } = req.body;

    if (!isValidUUID(id)) {
      return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));
    }
    if (!BUSINESS_STATUSES.includes(status)) {
      return res.status(400).json(error('Invalid status', 'VALIDATION_ERROR'));
    }
    if (!reason || !reason.trim()) {
      return res.status(400).json(error('reason is required', 'VALIDATION_ERROR'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const current = await client.query(
        `SELECT status FROM businesses WHERE business_id = $1 FOR UPDATE`,
        [id]
      );
      if (current.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json(error('Business not found', 'NOT_FOUND'));
      }
      const oldStatus = current.rows[0].status;

      if (oldStatus === status) {
        await client.query('ROLLBACK');
        return res.status(400).json(error('Business already has this status', 'VALIDATION_ERROR'));
      }

      // Activating via this endpoint must also stamp approved_at (if never
      // approved before) — the analytics growth chart buckets by approved_at.
      const result = await client.query(
        `UPDATE businesses
         SET status = $1::varchar,
             approved_at = CASE WHEN $1::varchar = 'active' THEN COALESCE(approved_at, NOW()) ELSE approved_at END,
             approved_by = CASE WHEN $1::varchar = 'active' AND approved_at IS NULL THEN $3::uuid ELSE approved_by END,
             status_changed_at = NOW(), updated_at = NOW()
         WHERE business_id = $2
         RETURNING business_id, business_name, status`,
        [status, id, req.user.userId]
      );

      await client.query(
        `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_value, new_value, reason)
         VALUES ($1, 'business_status_changed', 'business', $2, $3, $4, $5)`,
        [
          req.user.userId,
          id,
          JSON.stringify({ status: oldStatus }),
          JSON.stringify({ status }),
          reason,
        ]
      );

      await client.query('COMMIT');

      logger.info('Business status changed', { businessId: id, adminId: req.user.userId, oldStatus, newStatus: status });

      res.json(success(result.rows[0], 'Business status updated'));

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/system/config - Get system config
router.get('/system/config', requireRole('super_admin'), async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT config_id, key, value, description, updated_at FROM system_config ORDER BY key`
    );

    res.json(success({ config: result.rows }));

  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/system/config/:key - Update system config
router.patch('/system/config/:key', requireRole('super_admin'), async (req, res, next) => {
  try {
    const { key } = req.params;
    const { value } = req.body;

    if (!value) {
      return res.status(400).json(error('Value is required', 'MISSING_VALUE'));
    }

    const result = await pool.query(
      `UPDATE system_config 
       SET value = $1, updated_by = $2, updated_at = NOW()
       WHERE key = $3
       RETURNING *`,
      [JSON.stringify(value), req.user.userId, key]
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error('Config key not found', 'NOT_FOUND'));
    }

    // Log audit trail
    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_value)
       VALUES ($1, 'updated_system_config', 'system_config', $2, $3)`,
      [req.user.userId, key, JSON.stringify(value)]
    );

    logger.info('System config updated', { key, adminId: req.user.userId });

    res.json(success(result.rows[0], 'System config updated'));

  } catch (err) {
    next(err);
  }
});

// POST /api/admin/system/regenerate-photo-sizes - Backfill WebP outputs for
// existing photos after a size is added/changed in app-config.jfx
router.post('/system/regenerate-photo-sizes', requireRole('super_admin'), async (req, res, next) => {
  try {
    const { business_tag, image_type, force } = req.body || {};

    const summary = await regeneratePhotoSizes({
      businessTag: business_tag || undefined,
      imageType: image_type || undefined,
      force: Boolean(force),
    });

    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, entity_type, new_value)
       VALUES ($1, 'regenerated_photo_sizes', 'system_config', $2)`,
      [req.user.userId, JSON.stringify({ business_tag, image_type, force: Boolean(force), ...summary })]
    );

    logger.info('Photo sizes regenerated', { adminId: req.user.userId, ...summary });

    res.json(success(summary, 'Photo sizes regenerated'));

  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Service type definitions (stored in system_config)
// ---------------------------------------------------------------------------

async function getServiceTypes() {
  const result = await pool.query(`SELECT value FROM system_config WHERE key = 'service_types'`);
  const raw = Array.isArray(result.rows[0]?.value) ? result.rows[0].value : [];
  // Normalize price field: some older records used price_per_month
  return raw.map(st => ({
    ...st,
    price: Number(st.price ?? st.price_per_month ?? 0),
  }));
}

function validateServiceType(st) {
  if (!st.id || !/^[a-z][a-z0-9_]*$/.test(st.id)) return 'id must be lowercase letters/numbers/underscores';
  if (!st.label || st.label.trim().length < 2) return 'label is required (min 2 chars)';
  if (st.description !== undefined && typeof st.description !== 'string') return 'description must be a string';
  if (st.billing_type && !['weekly', 'monthly', 'annual', 'one_time'].includes(st.billing_type)) return 'billing_type must be weekly, monthly, annual, or one_time';
  const price = Number(st.price ?? st.price_per_month ?? 0);
  if (isNaN(price) || price < 0) return 'price must be a non-negative number';
  return null;
}

// GET /api/admin/service-types
router.get('/service-types', requireRole('admin'), async (req, res, next) => {
  try {
    const types = await getServiceTypes();
    res.json(success({ service_types: types }));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/service-types — replace the full list
router.patch('/service-types', requireRole('admin'), async (req, res, next) => {
  try {
    const { service_types } = req.body;
    if (!Array.isArray(service_types) || service_types.length === 0) {
      return res.status(400).json(error('service_types must be a non-empty array', 'INVALID_INPUT'));
    }

    const ids = service_types.map(t => t.id);
    if (new Set(ids).size !== ids.length) {
      return res.status(400).json(error('Duplicate service type IDs', 'DUPLICATE_ID'));
    }

    for (const st of service_types) {
      const msg = validateServiceType(st);
      if (msg) return res.status(400).json(error(msg, 'INVALID_SERVICE_TYPE'));
    }

    const normalized = service_types.map(st => ({
      id: st.id.trim(),
      label: st.label.trim(),
      billing_type: st.billing_type || 'monthly',
      description: (st.description || '').trim(),
      price: Number(st.price ?? st.price_per_month ?? 0),
      enabled: Boolean(st.enabled),
    }));

    await pool.query(
      `INSERT INTO system_config (key, value, description, updated_by, updated_at)
       VALUES ('service_types', $1, 'Paid service type definitions managed via admin console', $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_by = $2, updated_at = NOW()`,
      [JSON.stringify(normalized), req.user.userId]
    );

    logger.info('Service types updated', { adminId: req.user.userId, count: normalized.length });
    res.json(success({ service_types: normalized }, 'Service types saved'));
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Admin subscription management for a business
// ---------------------------------------------------------------------------

// GET /api/admin/businesses/:id/subscriptions
router.get('/businesses/:id/subscriptions', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidUUID(id)) return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));

    const [subResult, serviceTypes] = await Promise.all([
      pool.query(
        `SELECT subscription_id, service_type, months_paid, expiration_date, status, created_at, updated_at
         FROM service_subscriptions
         WHERE business_id = $1
         ORDER BY service_type`,
        [id]
      ),
      getServiceTypes(),
    ]);

    const map = {};
    for (const st of serviceTypes) {
      map[st.id] = subResult.rows.find(r => r.service_type === st.id) || null;
    }

    res.json(success({ subscriptions: map, service_types: serviceTypes }));
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/businesses/:id/subscriptions — grant/extend a service
router.post('/businesses/:id/subscriptions', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { service_type, months = 1 } = req.body;

    if (!isValidUUID(id)) return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));

    const bizCheck = await pool.query(`SELECT status FROM businesses WHERE business_id = $1`, [id]);
    if (bizCheck.rows.length === 0) return res.status(404).json(error('Business not found', 'NOT_FOUND'));
    if (bizCheck.rows[0].status === 'deleted') {
      return res.status(409).json(error('Cannot grant services to a deleted business', 'BUSINESS_DELETED'));
    }

    const serviceTypes = await getServiceTypes();
    const serviceTypeDef = serviceTypes.find(st => st.id === service_type);
    if (!serviceTypeDef) {
      return res.status(400).json(error(`Invalid service type: ${service_type}`, 'INVALID_SERVICE_TYPE'));
    }

    const isOneTime = serviceTypeDef.billing_type === 'one_time';
    let result;

    if (isOneTime) {
      // One-time purchase: no expiration date, just mark active
      result = await pool.query(
        `INSERT INTO service_subscriptions (business_id, service_type, months_paid, expiration_date, status)
         VALUES ($1, $2, 1, NULL, 'active')
         ON CONFLICT (business_id, service_type) DO UPDATE SET
           status     = 'active',
           updated_at = NOW()
         RETURNING *`,
        [id, service_type]
      );
    } else {
      const monthsNum = Math.max(1, Math.min(60, parseInt(months, 10) || 1));
      result = await pool.query(
        `INSERT INTO service_subscriptions (business_id, service_type, months_paid, expiration_date, status)
         VALUES ($1, $2, $3,
           CURRENT_DATE + ($3::int * INTERVAL '1 month'),
           'active')
         ON CONFLICT (business_id, service_type) DO UPDATE SET
           months_paid     = service_subscriptions.months_paid + $3::int,
           expiration_date = CASE
             WHEN service_subscriptions.expiration_date > CURRENT_DATE
             THEN service_subscriptions.expiration_date + ($3::int * INTERVAL '1 month')
             ELSE CURRENT_DATE + ($3::int * INTERVAL '1 month')
           END,
           status      = 'active',
           updated_at  = NOW()
         RETURNING *`,
        [id, service_type, monthsNum]
      );
    }

    // Auto-enable website when website_hosting is granted
    if (service_type === 'website_hosting') {
      await pool.query(
        `UPDATE businesses
         SET content_json = jsonb_set(COALESCE(content_json, '{}'), '{website_enabled}', 'true'), updated_at = NOW()
         WHERE business_id = $1`,
        [id]
      );
    }

    logger.info('Admin granted subscription', { businessId: id, service_type, isOneTime, adminId: req.user.userId });
    res.json(success(result.rows[0], 'Subscription granted'));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/businesses/:id/subscriptions/:serviceType/deactivate
router.patch('/businesses/:id/subscriptions/:serviceType/deactivate', requireRole('admin'), async (req, res, next) => {
  try {
    const { id, serviceType } = req.params;

    if (!isValidUUID(id)) return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));
    const serviceTypes = await getServiceTypes();
    if (!serviceTypes.some(st => st.id === serviceType)) {
      return res.status(400).json(error(`Invalid service type: ${serviceType}`, 'INVALID_SERVICE_TYPE'));
    }

    const result = await pool.query(
      `UPDATE service_subscriptions
       SET status = 'cancelled', updated_at = NOW()
       WHERE business_id = $1 AND service_type = $2
       RETURNING *`,
      [id, serviceType]
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error('Subscription not found', 'NOT_FOUND'));
    }

    // Auto-disable website when website_hosting is revoked
    if (serviceType === 'website_hosting') {
      await pool.query(
        `UPDATE businesses
         SET content_json = jsonb_set(COALESCE(content_json, '{}'), '{website_enabled}', 'false'), updated_at = NOW()
         WHERE business_id = $1`,
        [id]
      );
    }

    logger.info('Admin deactivated subscription', { businessId: id, serviceType, adminId: req.user.userId });
    res.json(success(result.rows[0], 'Subscription deactivated'));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/businesses/:id/toggle-website — manually enable/disable website
router.patch('/businesses/:id/toggle-website', requireRole('admin'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { enabled } = req.body;
    if (!isValidUUID(id)) return res.status(400).json(error('Invalid business ID', 'INVALID_ID'));
    if (typeof enabled !== 'boolean') return res.status(400).json(error('enabled must be a boolean', 'VALIDATION_ERROR'));

    if (enabled) {
      const bizCheck = await pool.query(`SELECT status FROM businesses WHERE business_id = $1`, [id]);
      if (bizCheck.rows.length === 0) return res.status(404).json(error('Business not found', 'NOT_FOUND'));
      if (bizCheck.rows[0].status === 'deleted') {
        return res.status(409).json(error('Cannot enable the website for a deleted business', 'BUSINESS_DELETED'));
      }
    }

    await pool.query(
      `UPDATE businesses
       SET content_json = jsonb_set(COALESCE(content_json, '{}'), '{website_enabled}', $2::jsonb), updated_at = NOW()
       WHERE business_id = $1`,
      [id, JSON.stringify(enabled)]
    );

    logger.info('Admin toggled website', { businessId: id, enabled, adminId: req.user.userId });
    res.json(success({ enabled }, `Website ${enabled ? 'enabled' : 'disabled'}`));
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/category-featured — Return the full featured map
router.get('/category-featured', requireRole('admin'), async (req, res, next) => {
  try {
    const result = await pool.query(`SELECT value FROM system_config WHERE key = 'category_featured'`);
    res.json(success(result.rows[0]?.value || {}));
  } catch (err) {
    next(err);
  }
});

// PUT /api/admin/category-featured/:category — Replace featured list for one category
router.put('/category-featured/:category', requireRole('admin'), async (req, res, next) => {
  try {
    const { category } = req.params;
    const { business_ids } = req.body;
    if (!Array.isArray(business_ids)) {
      return res.status(400).json(error('business_ids must be an array', 'INVALID_INPUT'));
    }
    // Validate all IDs are UUIDs and belong to active businesses in this category
    const validIds = business_ids.filter(id => isValidUUID(id));

    // Load current map
    const current = await pool.query(`SELECT value FROM system_config WHERE key = 'category_featured'`);
    const featuredMap = current.rows[0]?.value || {};
    if (validIds.length === 0) {
      delete featuredMap[category];
    } else {
      featuredMap[category] = validIds;
    }
    await pool.query(
      `INSERT INTO system_config (key, value) VALUES ('category_featured', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
      [JSON.stringify(featuredMap)]
    );
    res.json(success(featuredMap, 'Featured list updated'));
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/payments/retry-pending
// Dev/admin utility: check PesaPal status for all pending transactions and
// complete any that PesaPal says are already paid. Useful when the ngrok
// tunnel was down during a real payment so the callback never fired.
router.post('/payments/retry-pending', async (req, res, next) => {
  try {
    const rows = await pool.query(
      `SELECT transaction_id, pesapal_tracking_id, pesapal_merchant_reference
       FROM transactions
       WHERE status = 'pending' AND pesapal_tracking_id IS NOT NULL
       ORDER BY created_at DESC
       LIMIT 50`
    );

    const results = [];
    for (const tx of rows.rows) {
      try {
        const status = await pesapalService.getTransactionStatus(tx.pesapal_tracking_id);
        const isCompleted =
          status.payment_status_description?.toLowerCase() === 'completed' ||
          status.payment_status_code === '1' ||
          status.status_code === 1;

        if (isCompleted) {
          // Inline the same logic as processCompletedPayment from payments.js
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            const upd = await client.query(
              `UPDATE transactions
               SET status = 'completed', payment_method = $1, completed_at = NOW(),
                   updated_at = NOW(),
                   receipt_number = 'TFT-' || EXTRACT(YEAR FROM NOW())::text
                     || '-' || LPAD(nextval('receipt_number_seq')::text, 5, '0')
               WHERE pesapal_tracking_id = $2 AND status != 'completed'
               RETURNING transaction_id, business_id, items, receipt_number`,
              [status.payment_method || 'PesaPal', tx.pesapal_tracking_id]
            );

            if (upd.rows.length > 0) {
              const t = upd.rows[0];
              const typesRow = await client.query(`SELECT value FROM system_config WHERE key = 'service_types'`);
              const typeMap = Object.fromEntries(
                (Array.isArray(typesRow.rows[0]?.value) ? typesRow.rows[0].value : []).map(st => [st.id, st])
              );
              for (const item of t.items) {
                const isOneTime = typeMap[item.service_type]?.billing_type === 'one_time';
                if (isOneTime) {
                  await client.query(
                    `INSERT INTO service_subscriptions (business_id, service_type, months_paid, expiration_date, status)
                     VALUES ($1, $2, 1, NULL, 'active')
                     ON CONFLICT (business_id, service_type) DO UPDATE SET status = 'active', updated_at = NOW()`,
                    [t.business_id, item.service_type]
                  );
                } else {
                  await client.query(
                    `INSERT INTO service_subscriptions (business_id, service_type, months_paid, expiration_date, status)
                     VALUES ($1, $2, $3::int, CURRENT_DATE + ($3::int * INTERVAL '1 month'), 'active')
                     ON CONFLICT (business_id, service_type) DO UPDATE SET
                       months_paid = service_subscriptions.months_paid + $3::int,
                       expiration_date = CASE
                         WHEN service_subscriptions.expiration_date > CURRENT_DATE
                         THEN service_subscriptions.expiration_date + ($3::int * INTERVAL '1 month')
                         ELSE CURRENT_DATE + ($3::int * INTERVAL '1 month')
                       END,
                       status = 'active', updated_at = NOW()`,
                    [t.business_id, item.service_type, item.months]
                  );
                }
              }
              await client.query(
                `UPDATE invoices SET status = 'paid', paid_at = NOW(), updated_at = NOW()
                 WHERE transaction_id = $1 AND status != 'paid'`,
                [t.transaction_id]
              );
              await client.query('COMMIT');
              results.push({ transaction_id: tx.transaction_id, result: 'completed', receipt_number: t.receipt_number });
              logger.info('Admin retry completed payment', { transactionId: t.transaction_id });
            } else {
              await client.query('ROLLBACK');
              results.push({ transaction_id: tx.transaction_id, result: 'already_completed' });
            }
          } catch (err) {
            await client.query('ROLLBACK');
            results.push({ transaction_id: tx.transaction_id, result: 'error', message: err.message });
          } finally {
            client.release();
          }
        } else {
          results.push({
            transaction_id: tx.transaction_id,
            result: 'still_pending',
            pesapal_status: status.payment_status_description,
          });
        }
      } catch (err) {
        results.push({ transaction_id: tx.transaction_id, result: 'error', message: err.message });
      }
    }

    const completed = results.filter(r => r.result === 'completed').length;
    res.json(success(results, `Checked ${results.length} pending transactions; ${completed} newly completed`));
  } catch (err) {
    next(err);
  }
});

export default router;
