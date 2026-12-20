"use strict";
const { randomUUID } = require("crypto");
const { addManagerScope, audit, failure } = require("./campus.service");

const { pool, withTransaction } = require("../../config/db.config");

const PlatformRepository = {
  // =========================================================================
  // MANAGERS MANAGEMENT
  // =========================================================================

  async listManagers({ page, limit, search, status } = {}) {
    // If no pagination/search parameters are provided, return all managers for backward compatibility
    if (!page && !limit && !search && status === undefined) {
      const { rows } = await pool.query(
        `
        SELECT
          pa.user_id AS id,
          pa.role,
          pa.is_active,
          pa.created_at,
          pa.updated_at,
          u.email,
          u.username,
          u.last_login_at,
          up.full_name,
          up.avatar_url,
          gb.email AS granted_by_email
        FROM public.platform_admins pa
        INNER JOIN public.users u ON u.id = pa.user_id
        LEFT JOIN public.user_profiles up ON up.user_id = u.id
        LEFT JOIN public.users gb ON gb.id = pa.granted_by
        ORDER BY pa.role ASC, pa.created_at DESC
        `
      );
      return rows;
    }

    const curPage = Math.max(1, Number(page) || 1);
    const curLimit = Math.max(1, Number(limit) || 20);
    const offset = (curPage - 1) * curLimit;
    const whereConditions = ["pa.role = 'manager'"];
    const params = [];

    if (status !== undefined && status !== "" && status !== null) {
      const isActive = status === "true" || status === true;
      params.push(isActive);
      whereConditions.push(`pa.is_active = $${params.length}`);
    }

    if (search) {
      params.push(`%${search.trim()}%`);
      whereConditions.push(`(u.email ILIKE $${params.length} OR u.username ILIKE $${params.length} OR up.full_name ILIKE $${params.length})`);
    }

    const whereClause = `WHERE ${whereConditions.join(" AND ")}`;

    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM public.platform_admins pa
       INNER JOIN public.users u ON u.id = pa.user_id
       LEFT JOIN public.user_profiles up ON up.user_id = u.id
       ${whereClause}`,
      params
    );
    const total = countResult.rows[0]?.total || 0;

    params.push(curLimit);
    params.push(offset);

    const { rows } = await pool.query(
      `
      SELECT
        pa.user_id AS id,
        pa.role,
        pa.is_active,
        pa.created_at,
        pa.updated_at,
        u.email,
        u.username,
        u.last_login_at,
        up.full_name,
        up.avatar_url,
        gb.email AS granted_by_email
      FROM public.platform_admins pa
      INNER JOIN public.users u ON u.id = pa.user_id
      LEFT JOIN public.user_profiles up ON up.user_id = u.id
      LEFT JOIN public.users gb ON gb.id = pa.granted_by
      ${whereClause}
      ORDER BY pa.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
      `,
      params
    );

    return {
      items: rows,
      pagination: {
        page: curPage,
        limit: curLimit,
        total,
        totalPages: Math.ceil(total / curLimit) || 1,
      },
    };
  },

  async findManagerById(userId) {
    const { rows } = await pool.query(
      `
      SELECT
        pa.user_id AS id,
        pa.role,
        pa.is_active,
        u.email,
        u.username,
        up.full_name
      FROM public.platform_admins pa
      INNER JOIN public.users u ON u.id = pa.user_id
      LEFT JOIN public.user_profiles up ON up.user_id = u.id
      WHERE pa.user_id = $1
      LIMIT 1
      `,
      [userId]
    );
    return rows[0] || null;
  },

  async createManagerAccount({ email, username, passwordHash, fullName, grantedBy }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // 1. Insert user
      const { rows: userRows } = await client.query(
        `
        INSERT INTO public.users (email, username, password_hash, role, is_active)
        VALUES ($1, $2, $3, 'manager', TRUE)
        RETURNING id, email, username, role, created_at
        `,
        [email, username, passwordHash]
      );
      const user = userRows[0];

      // 2. Insert profile
      await client.query(
        `
        INSERT INTO public.user_profiles (user_id, full_name)
        VALUES ($1, $2)
        `,
        [user.id, fullName || username]
      );

      // 3. Grant platform manager role
      await client.query(
        `
        INSERT INTO public.platform_admins (user_id, role, is_active, granted_by)
        VALUES ($1, 'manager', TRUE, $2)
        `,
        [user.id, grantedBy || null]
      );

      await client.query("COMMIT");
      return {
        ...user,
        full_name: fullName || username,
        platform_role: "manager",
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  async toggleManagerStatus(userId, isActive) {
    const { rows } = await pool.query(
      `
      UPDATE public.platform_admins
      SET is_active = $2, updated_at = NOW()
      WHERE user_id = $1
      RETURNING user_id, role, is_active
      `,
      [userId, isActive]
    );
    return rows[0] || null;
  },

  async updateManager(userId, { email, username, fullName, passwordHash }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `UPDATE public.users u
         SET email = COALESCE($2, u.email),
             username = COALESCE($3, u.username),
             password_hash = COALESCE($4, u.password_hash),
             updated_at = NOW()
         FROM public.platform_admins pa
         WHERE pa.user_id = u.id AND pa.user_id = $1 AND pa.role = 'manager'
         RETURNING u.id, u.email, u.username`,
        [userId, email ?? null, username ?? null, passwordHash ?? null]
      );
      if (!rows[0]) { await client.query("ROLLBACK"); return null; }
      if (fullName !== undefined) {
        await client.query(`UPDATE public.user_profiles SET full_name = $2, updated_at = NOW() WHERE user_id = $1`, [userId, fullName]);
      }
      await client.query("COMMIT");
      return rows[0];
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  },

  async deleteManager(userId) {
    const { rows } = await pool.query(
      `UPDATE public.platform_admins SET is_active = FALSE, updated_at = NOW()
       WHERE user_id = $1 AND role = 'manager' AND is_active = TRUE
       RETURNING user_id`,
      [userId]
    );
    return Boolean(rows[0]);
  },

  // =========================================================================
  // SUBSCRIPTION PLANS
  // =========================================================================

  async listPlans(includeInactive = false) {
    const where = includeInactive ? "" : "WHERE sp.is_active = TRUE";
    const { rows } = await pool.query(
      `
      SELECT
        sp.id,
        sp.name,
        sp.description,
        sp.price_monthly,
        sp.price_yearly,
        sp.student_limit,
        sp.storage_limit_gb,
        sp.ai_requests_limit,
        sp.features,
        sp.is_active,
        sp.created_at,
        sp.updated_at,
        COUNT(DISTINCT ss.school_id) FILTER (WHERE ss.status = 'active')::int AS active_school_count
      FROM public.subscription_plans sp
      LEFT JOIN public.school_subscriptions ss ON ss.plan_id = sp.id
      ${where}
      GROUP BY sp.id
      ORDER BY sp.price_monthly ASC
      `
    );
    return rows;
  },

  async getPlanById(id) {
    const { rows } = await pool.query(
      `SELECT * FROM public.subscription_plans WHERE id = $1 LIMIT 1`,
      [id]
    );
    return rows[0] || null;
  },

  async createPlan(data) {
    const { rows } = await pool.query(
      `
      INSERT INTO public.subscription_plans (
        id,
        name,
        description,
        price_monthly,
        price_yearly,
        student_limit,
        storage_limit_gb,
        ai_requests_limit,
        features,
        is_active
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
      RETURNING *
      `,
      [
        data.id,
        data.name,
        data.description || "",
        data.price_monthly,
        data.price_yearly,
        Number(data.student_limit || 500),
        data.storage_limit_gb !== undefined ? Number(data.storage_limit_gb) : 0,
        data.ai_requests_limit !== undefined ? Number(data.ai_requests_limit) : 0,
        JSON.stringify(data.features || []),
        data.is_active ?? true,
      ]
    );
    return rows[0];
  },

  async updatePlan(id, data) {
    const fields = [];
    const values = [];
    let idx = 1;

    for (const [col, val] of Object.entries({
      name: data.name,
      description: data.description,
      price_monthly: data.price_monthly,
      price_yearly: data.price_yearly,
      student_limit: data.student_limit !== undefined ? Number(data.student_limit) : undefined,
      storage_limit_gb: data.storage_limit_gb !== undefined ? Number(data.storage_limit_gb) : undefined,
      ai_requests_limit: data.ai_requests_limit !== undefined ? Number(data.ai_requests_limit) : undefined,
      features: data.features !== undefined ? JSON.stringify(data.features) : undefined,
      is_active: data.is_active,
    })) {
      if (val !== undefined) {
        if (col === "features") {
          fields.push(`${col} = $${idx++}::jsonb`);
        } else {
          fields.push(`${col} = $${idx++}`);
        }
        values.push(val);
      }
    }

    if (!fields.length) return this.getPlanById(id);

    fields.push(`updated_at = NOW()`);
    values.push(id);

    const { rows } = await pool.query(
      `UPDATE public.subscription_plans SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`,
      values
    );
    return rows[0] || null;
  },

  async deletePlan(id) {
    return withTransaction(async (client) => {
      await client.query("SELECT id FROM public.subscription_plans WHERE id = $1 FOR UPDATE", [id]);
      const { rows: [usage] } = await client.query(
        `SELECT EXISTS (SELECT 1 FROM public.school_subscriptions WHERE plan_id = $1)
             OR EXISTS (SELECT 1 FROM public.plan_terms WHERE plan_id = $1)
             OR EXISTS (SELECT 1 FROM public.payment_transactions WHERE plan_id = $1)
             OR EXISTS (SELECT 1 FROM public.schools WHERE proposed_plan_id = $1)
             OR EXISTS (SELECT 1 FROM public.school_registrations WHERE plan_id = $1) AS in_use`, [id]
      );
      if (usage.in_use) {
        const { rows } = await client.query(
          "UPDATE public.subscription_plans SET is_active = FALSE, updated_at = now() WHERE id = $1 RETURNING *",
          [id]
        );
        return { action: "deactivated", plan: rows[0] };
      }
      const { rows } = await client.query(
        "DELETE FROM public.subscription_plans WHERE id = $1 RETURNING *", [id]
      );
      return { action: "deleted", plan: rows[0] };
    });
  },

  // =========================================================================
  // SCHOOLS / TENANTS MANAGEMENT
  // =========================================================================

  async listSchools({ page = 1, limit = 20, status, search, includeDeleted = false, managerId } = {}) {
    const offset = (Math.max(1, page) - 1) * limit;
    const whereConditions = [];
    const params = [];

    addManagerScope(whereConditions, params, "s.id", managerId);
    if (!includeDeleted && status !== "deleted") {
      whereConditions.push("s.deleted_at IS NULL");
    }

    if (status) {
      params.push(status);
      whereConditions.push(`s.status = $${params.length}`);
    }

    if (search) {
      params.push(`%${search.trim()}%`);
      whereConditions.push(`(s.name ILIKE $${params.length} OR s.code ILIKE $${params.length} OR s.slug ILIKE $${params.length})`);
    }

    const whereClause = whereConditions.length > 0
      ? `WHERE ${whereConditions.join(" AND ")}`
      : "";

    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM public.schools s ${whereClause}`,
      params
    );
    const total = countResult.rows[0]?.total || 0;

    params.push(limit);
    params.push(offset);

    const { rows } = await pool.query(
      `
      SELECT
        s.id,
        s.name,
        s.code,
        s.slug,
        s.status,
        s.fpt_approved_at,
        s.requires_service_activation,
        s.campus_initialized_at,
        s.onboarding_admin_email,
        s.deployment_representative_email,
        s.deployment_verified_at,
        CASE
          WHEN s.deployment_verified_at IS NOT NULL THEN 'confirmed'
          WHEN s.deployment_representative_email IS NULL THEN 'not_required'
          ELSE COALESCE((
            SELECT CASE WHEN v.revoked_at IS NOT NULL THEN 'revoked'
              WHEN v.expires_at <= now() THEN 'expired' ELSE 'pending' END
            FROM public.campus_verifications v WHERE v.school_id = s.id
            ORDER BY v.created_at DESC, v.id DESC LIMIT 1
          ), 'not_sent')
        END AS deployment_verification_status,
        (to_jsonb(s)->>'projected_student_count')::int AS projected_student_count,
        s.proposed_plan_id,
        (SELECT name FROM public.subscription_plans WHERE id = s.proposed_plan_id) AS proposed_plan_name,
        ss.address,
        ss.contact_email,
        ss.contact_phone,
        (SELECT sma.manager_user_id FROM public.school_manager_assignments sma
         WHERE sma.school_id = s.id AND sma.ended_at IS NULL) AS manager_user_id,
        (SELECT mu.email FROM public.school_manager_assignments sma
         JOIN public.users mu ON mu.id = sma.manager_user_id
         WHERE sma.school_id = s.id AND sma.ended_at IS NULL) AS manager_email,
        (SELECT pa.is_active AND mu.is_active FROM public.school_manager_assignments sma
         JOIN public.platform_admins pa ON pa.user_id = sma.manager_user_id
         JOIN public.users mu ON mu.id = sma.manager_user_id
         WHERE sma.school_id = s.id AND sma.ended_at IS NULL) AS manager_active,
        (SELECT CASE WHEN si.status = 'pending' AND si.expires_at <= now() THEN 'expired' ELSE si.status END
         FROM public.school_invitations si
         WHERE si.school_id = s.id ORDER BY si.created_at DESC, si.id DESC LIMIT 1) AS invitation_status,
        latest_payment.status AS latest_payment_status,
        latest_payment.amount AS latest_payment_amount,
        latest_payment.paid_at AS latest_payment_paid_at,
        (SELECT terms.version FROM public.service_terms_acceptances acceptance
         JOIN public.plan_terms terms ON terms.id = acceptance.terms_id
         WHERE acceptance.school_id = s.id ORDER BY acceptance.accepted_at DESC, acceptance.id DESC LIMIT 1) AS accepted_terms_version,
        s.provisioning_source,
        s.setup_completed,
        s.setup_completed_at,
        s.locked_at,
        s.lock_reason,
        s.suspended_at,
        s.suspension_reason,
        s.deleted_at,
        s.created_at,
        s.updated_at,
        ss.display_name,
        ss.logo_url,
        sub.plan_id AS current_plan_id,
        CASE WHEN sub.status = 'active' AND sub.end_date <= now() THEN 'expired'
             ELSE sub.status END AS subscription_status,
        sub.end_date AS subscription_end_date,
        p.name AS plan_name,
        CASE WHEN sub.terms_acceptance_id IS NOT NULL THEN sub.student_limit_snapshot
             ELSE COALESCE(sub.student_limit_snapshot, p.student_limit) END AS student_limit,
        COUNT(DISTINCT member.id)::int AS total_members,
        COUNT(DISTINCT member.id) FILTER (WHERE sm.role = 'school_admin')::int AS admin_count,
        COUNT(DISTINCT member.id) FILTER (WHERE sm.role = 'lecturer')::int AS lecturer_count,
        COUNT(DISTINCT member.id) FILTER (WHERE sm.role = 'student')::int AS student_count
      FROM public.schools s
      LEFT JOIN public.school_settings ss ON ss.school_id = s.id
      LEFT JOIN LATERAL (
        SELECT id, plan_id, status, end_date, terms_acceptance_id, student_limit_snapshot
        FROM public.school_subscriptions
        WHERE school_id = s.id
        ORDER BY (status = 'active') DESC, created_at DESC
        LIMIT 1
      ) sub ON TRUE
      LEFT JOIN public.subscription_plans p ON p.id = sub.plan_id
      LEFT JOIN LATERAL (
        SELECT status, amount, paid_at FROM public.payment_transactions
        WHERE school_id = s.id ORDER BY created_at DESC, id DESC LIMIT 1
      ) latest_payment ON TRUE
      LEFT JOIN public.school_memberships sm ON sm.school_id = s.id AND sm.status = 'active'
      LEFT JOIN public.users member ON member.id = sm.user_id AND member.is_active
      ${whereClause}
      GROUP BY
        s.id,
        ss.display_name,
        ss.logo_url,
        sub.plan_id,
        sub.status,
        sub.end_date,
        sub.terms_acceptance_id,
        sub.student_limit_snapshot,
        p.name,
        p.student_limit,
        ss.address,
        ss.contact_email,
        ss.contact_phone,
        latest_payment.status,
        latest_payment.amount,
        latest_payment.paid_at
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
      `,
      params
    );

    return {
      items: rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  },


  async lockSchool(schoolId, reason) {
    const { rows } = await pool.query(
      `
      UPDATE public.schools
      SET status = 'locked', locked_at = NOW(), lock_reason = $2, updated_at = NOW()
      WHERE id = $1 AND deleted_at IS NULL AND status NOT IN ('locked', 'suspended', 'archived')
      RETURNING *
      `,
      [schoolId, reason || "Khóa bởi quản trị viên"]
    );
    return rows[0] || null;
  },

  async unlockSchool(schoolId) {
    const { rows } = await pool.query(
      `
      UPDATE public.schools
      SET status = CASE WHEN requires_service_activation AND NOT setup_completed
        THEN 'pending_setup' ELSE 'active' END,
          locked_at = NULL, lock_reason = NULL, updated_at = NOW()
      WHERE id = $1 AND deleted_at IS NULL AND status = 'locked'
      RETURNING *
      `,
      [schoolId]
    );
    return rows[0] || null;
  },

  async suspendSchool(schoolId, reason) {
    const { rows } = await pool.query(
      `
      UPDATE public.schools
      SET status = 'suspended', suspended_at = NOW(), suspension_reason = $2, updated_at = NOW()
      WHERE id = $1 AND deleted_at IS NULL AND status NOT IN ('locked', 'suspended', 'archived')
      RETURNING *
      `,
      [schoolId, reason || "Hết hạn hợp đồng hoặc tạm dừng"]
    );
    return rows[0] || null;
  },

  async unsuspendSchool(schoolId) {
    const { rows } = await pool.query(
      `
      UPDATE public.schools
      SET status = CASE WHEN requires_service_activation AND NOT setup_completed
        THEN 'pending_setup' ELSE 'active' END,
          suspended_at = NULL, suspension_reason = NULL, updated_at = NOW()
      WHERE id = $1 AND deleted_at IS NULL AND status = 'suspended'
      RETURNING *
      `,
      [schoolId]
    );
    return rows[0] || null;
  },

  async softDeleteSchool(schoolId) {
    const { rows } = await pool.query(
      `
      UPDATE public.schools
      SET deleted_at = NOW(), status = 'deleted', updated_at = NOW()
      WHERE id = $1 AND deleted_at IS NULL
      RETURNING id, name, status, deleted_at
      `,
      [schoolId]
    );
    return rows[0] || null;
  },

  // =========================================================================
  // HANDOVER & INVITATIONS
  // =========================================================================


  async findInvitationByToken(tokenHash) {
    const { rows } = await pool.query(
      `
      SELECT
        si.*,
        s.name AS school_name,
        s.code AS school_code,
        s.status AS school_status,
        EXISTS (SELECT 1 FROM public.users u WHERE lower(u.email) = lower(si.recipient_email)) AS account_exists
      FROM public.school_invitations si
      INNER JOIN public.schools s ON s.id = si.school_id
      WHERE si.token_hash = $1 AND s.deleted_at IS NULL AND s.status IN ('active', 'pending_setup', 'new')
        AND (s.deployment_representative_email IS NULL OR (s.deployment_verified_at IS NOT NULL AND lower(si.recipient_email) = s.deployment_representative_email))
      LIMIT 1
      `,
      [tokenHash]
    );
    return rows[0] || null;
  },

  async acceptInvitation({ tokenHash, userId, fullName, passwordHash }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const { rows: campuses } = await client.query(
        `SELECT s.id, s.name, s.code FROM public.schools s
         JOIN public.school_invitations i ON i.school_id = s.id
         WHERE i.token_hash = $1 AND s.deleted_at IS NULL
           AND s.status IN ('active', 'pending_setup', 'new')
           AND (s.deployment_representative_email IS NULL OR (s.deployment_verified_at IS NOT NULL AND lower(i.recipient_email) = s.deployment_representative_email))
         FOR UPDATE OF s`, [tokenHash]
      );
      if (!campuses.length) throw failure(400, "INVITATION_INVALID_OR_EXPIRED");
      const { rows: invitationRows } = await client.query(
        `
        SELECT id, school_id, recipient_email, status, expires_at
        FROM public.school_invitations
        WHERE token_hash = $1
        FOR UPDATE
        `,
        [tokenHash]
      );
      const invitation = invitationRows[0];
      if (!invitation || invitation.status !== "pending" || new Date(invitation.expires_at) <= new Date()) {
        const error = new Error("INVITATION_INVALID_OR_EXPIRED");
        error.status = 400;
        throw error;
      }

      const email = invitation.recipient_email.toLowerCase();
      let createdUser;
      if (userId) {
        const { rowCount } = await client.query(
          `SELECT 1 FROM public.users u WHERE u.id = $1 AND u.is_active AND lower(u.email) = $2
           AND NOT EXISTS (SELECT 1 FROM public.platform_admins pa WHERE pa.user_id = u.id)`, [userId, email]
        );
        if (!rowCount) throw failure(403, "INVITATION_RECIPIENT_MISMATCH");
      } else {
        const { rows } = await client.query(
          `INSERT INTO public.users (email, username, password_hash, role, is_active)
           SELECT $1::varchar, $2::varchar, $3::varchar, 'admin', TRUE
           WHERE NOT EXISTS (SELECT 1 FROM public.users WHERE lower(email) = $1::varchar)
           ON CONFLICT DO NOTHING RETURNING id, email, username, role, is_active`,
          [email, `admin-${randomUUID().replaceAll("-", "").slice(0, 16)}`, passwordHash]
        );
        if (!rows.length) throw failure(409, "INVITATION_ACCOUNT_LOGIN_REQUIRED");
        createdUser = rows[0];
        userId = createdUser.id;
        await client.query(
          "INSERT INTO public.user_profiles (user_id, full_name) VALUES ($1, $2)",
          [userId, fullName.trim()]
        );
      }

      // 1. Mark invitation accepted
      await client.query(
        `
        UPDATE public.school_invitations
        SET status = 'accepted', accepted_at = NOW()
        WHERE id = $1 AND status = 'pending'
        `,
        [invitation.id]
      );

      // 2. Assign user as school_admin in school_memberships
      await client.query(
        `
        INSERT INTO public.school_memberships (school_id, user_id, role, status)
        VALUES ($1, $2, 'school_admin', 'active')
        ON CONFLICT (school_id, user_id)
        DO UPDATE SET role = 'school_admin', status = 'active', updated_at = NOW()
        `,
        [invitation.school_id, userId]
      );

      await audit(client, { actorId: userId, actorRole: "school_admin" }, "INVITATION_ACCEPTED", "school",
        invitation.school_id, { invitationId: invitation.id });
      await client.query("COMMIT");
      return { ...invitation, createdUser, user_id: userId, school_name: campuses[0].name, school_code: campuses[0].code };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },


  // =========================================================================
  // CONTRACTS & SUBSCRIPTIONS
  // =========================================================================

  async listContracts({ page = 1, limit = 20, status, schoolId, search, managerId } = {}) {
    const offset = (Math.max(1, page) - 1) * limit;
    const whereConditions = [];
    const params = [];
    const effectiveStatus = "CASE WHEN ss.status = 'active' AND ss.end_date <= now() THEN 'expired' ELSE ss.status END";

    addManagerScope(whereConditions, params, "s.id", managerId);
    if (status) {
      params.push(status);
      whereConditions.push(`(${effectiveStatus}) = $${params.length}`);
    }

    if (schoolId) {
      params.push(schoolId);
      whereConditions.push(`ss.school_id = $${params.length}`);
    }

    if (search) {
      params.push(`%${search.trim()}%`);
      whereConditions.push(`(s.name ILIKE $${params.length} OR s.code ILIKE $${params.length} OR p.name ILIKE $${params.length})`);
    }

    const whereClause = whereConditions.length > 0
      ? `WHERE ${whereConditions.join(" AND ")}`
      : "";

    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total 
       FROM public.school_subscriptions ss 
       INNER JOIN public.schools s ON s.id = ss.school_id
       INNER JOIN public.subscription_plans p ON p.id = ss.plan_id
       ${whereClause}`,
      params
    );
    const total = countResult.rows[0]?.total || 0;

    params.push(limit);
    params.push(offset);

    const { rows } = await pool.query(
      `
      SELECT
        ss.id,
        ss.school_id,
        s.name AS school_name,
        s.code AS school_code,
        ss.plan_id,
        p.name AS plan_name,
        CASE WHEN ss.terms_acceptance_id IS NOT NULL THEN ss.student_limit_snapshot
             ELSE COALESCE(ss.student_limit_snapshot, p.student_limit) END AS student_limit,
        ss.billing_cycle,
        ss.price_snapshot,
        ${effectiveStatus} AS status,
        ss.start_date,
        ss.end_date,
        ss.created_at,
        ss.updated_at,
        COUNT(DISTINCT sm.user_id) FILTER (
          WHERE sm.role = 'student'
            AND sm.status = 'active'
            AND u.is_active = TRUE
        )::int AS active_students
      FROM public.school_subscriptions ss
      INNER JOIN public.schools s ON s.id = ss.school_id
      INNER JOIN public.subscription_plans p ON p.id = ss.plan_id
      LEFT JOIN public.school_memberships sm ON sm.school_id = ss.school_id
      LEFT JOIN public.users u ON u.id = sm.user_id
      ${whereClause}
      GROUP BY
        ss.id,
        s.name,
        s.code,
        p.name,
        p.student_limit
      ORDER BY ss.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
      `,
      params
    );

    return {
      items: rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  },

  // =========================================================================
  // TRANSACTIONS
  // =========================================================================

  async listTransactions({ page = 1, limit = 20, status, schoolId, search, managerId } = {}) {
    const offset = (Math.max(1, page) - 1) * limit;
    const whereConditions = [];
    const params = [];

    addManagerScope(whereConditions, params, "s.id", managerId);
    if (status) {
      params.push(status);
      whereConditions.push(`pt.status = $${params.length}`);
    }

    if (schoolId) {
      params.push(schoolId);
      whereConditions.push(`pt.school_id = $${params.length}`);
    }

    if (search) {
      params.push(`%${search.trim()}%`);
      whereConditions.push(`(s.name ILIKE $${params.length} OR s.code ILIKE $${params.length} OR pt.order_reference ILIKE $${params.length} OR pt.transaction_reference ILIKE $${params.length})`);
    }

    const whereClause = whereConditions.length > 0
      ? `WHERE ${whereConditions.join(" AND ")}`
      : "";

    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total 
       FROM public.payment_transactions pt 
       INNER JOIN public.schools s ON s.id = pt.school_id
       ${whereClause}`,
      params
    );
    const total = countResult.rows[0]?.total || 0;

    params.push(limit);
    params.push(offset);

    const { rows } = await pool.query(
      `
      SELECT
        pt.id,
        pt.school_id,
        s.name AS school_name,
        s.code AS school_code,
        pt.subscription_id,
        pt.plan_id,
        p.name AS plan_name,
        pt.amount,
        pt.payment_method,
        pt.status,
        pt.order_reference,
        pt.transaction_reference,
        pt.refunded_amount,
        pt.vnp_pay_date,
        pt.vnp_bank_code,
        pt.vnp_response_code,
        pt.paid_at,
        pt.created_at
      FROM public.payment_transactions pt
      INNER JOIN public.schools s ON s.id = pt.school_id
      LEFT JOIN public.subscription_plans p ON p.id = pt.plan_id
      ${whereClause}
      ORDER BY pt.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
      `,
      params
    );

    return {
      items: rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  },

  // =========================================================================
  // REVENUE REPORTS
  // =========================================================================

  async getRevenueReports() {
    // 1. Total revenue & refunds
    const totalRes = await pool.query(
      `
      SELECT
        COALESCE(SUM(amount), 0)::numeric(15, 2) AS total_gross_revenue,
        COALESCE(SUM(refunded_amount), 0)::numeric(15, 2) AS total_refunded,
        (COALESCE(SUM(amount), 0) - COALESCE(SUM(refunded_amount), 0))::numeric(15, 2) AS total_revenue,
        COUNT(*)::int AS total_successful_payments
      FROM public.payment_transactions
      WHERE status IN ('success', 'refunded')
      `
    );

    // 2. Pending & processed refunds
    const refundPendingRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'requested')::int AS pending_refunds_count,
         COALESCE(SUM(amount) FILTER (WHERE status = 'requested'), 0)::numeric(15, 2) AS pending_refunds_amount,
         COUNT(*) FILTER (WHERE status = 'succeeded')::int AS successful_refunds_count
       FROM public.payment_refunds`
    );

    // 3. Revenue by plan
    const planRes = await pool.query(
      `
      SELECT
        COALESCE(p.name, 'Chưa xác định') AS plan_name,
        COALESCE(p.id, pt.plan_id) AS plan_id,
        COUNT(pt.id)::int AS transaction_count,
        COALESCE(SUM(pt.amount), 0)::numeric(15, 2) AS gross_revenue,
        COALESCE(SUM(pt.refunded_amount), 0)::numeric(15, 2) AS refunded_amount,
        (COALESCE(SUM(pt.amount), 0) - COALESCE(SUM(pt.refunded_amount), 0))::numeric(15, 2) AS revenue
      FROM public.payment_transactions pt
      LEFT JOIN public.subscription_plans p ON p.id = pt.plan_id
      WHERE pt.status IN ('success', 'refunded')
      GROUP BY p.name, p.id, pt.plan_id
      ORDER BY revenue DESC
      `
    );

    // 4. Revenue by month (last 12 months)
    const monthlyRes = await pool.query(
      `
      SELECT
        TO_CHAR(COALESCE(paid_at, created_at), 'YYYY-MM') AS month,
        COUNT(id)::int AS transaction_count,
        COALESCE(SUM(amount), 0)::numeric(15, 2) AS gross_revenue,
        COALESCE(SUM(refunded_amount), 0)::numeric(15, 2) AS refunded_amount,
        (COALESCE(SUM(amount), 0) - COALESCE(SUM(refunded_amount), 0))::numeric(15, 2) AS revenue
      FROM public.payment_transactions
      WHERE status IN ('success', 'refunded')
        AND COALESCE(paid_at, created_at) >= NOW() - INTERVAL '12 months'
      GROUP BY TO_CHAR(COALESCE(paid_at, created_at), 'YYYY-MM')
      ORDER BY month ASC
      `
    );

    // 5. Revenue by school (top 10)
    const schoolRes = await pool.query(
      `
      SELECT
        s.id AS school_id,
        s.name AS school_name,
        s.code AS school_code,
        COUNT(pt.id)::int AS transaction_count,
        COALESCE(SUM(pt.amount), 0)::numeric(15, 2) AS total_gross,
        COALESCE(SUM(pt.refunded_amount), 0)::numeric(15, 2) AS total_refunded,
        (COALESCE(SUM(pt.amount), 0) - COALESCE(SUM(pt.refunded_amount), 0))::numeric(15, 2) AS total_paid
      FROM public.payment_transactions pt
      INNER JOIN public.schools s ON s.id = pt.school_id
      WHERE pt.status IN ('success', 'refunded')
      GROUP BY s.id, s.name, s.code
      ORDER BY total_paid DESC
      LIMIT 10
      `
    );

    return {
      summary: {
        ...(totalRes.rows[0] || { total_gross_revenue: 0, total_refunded: 0, total_revenue: 0, total_successful_payments: 0 }),
        ...(refundPendingRes.rows[0] || { pending_refunds_count: 0, pending_refunds_amount: 0, successful_refunds_count: 0 }),
      },
      by_plan: planRes.rows,
      by_month: monthlyRes.rows,
      by_school: schoolRes.rows,
    };
  },

  // =========================================================================
  // REFUNDS MANAGEMENT
  // =========================================================================

  async listRefunds({ page = 1, limit = 20, status, search, managerId } = {}) {
    const curPage = Math.max(1, Number(page) || 1);
    const curLimit = Math.max(1, Number(limit) || 20);
    const offset = (curPage - 1) * curLimit;
    const whereConditions = [];
    const params = [];

    addManagerScope(whereConditions, params, "s.id", managerId);
    if (status) {
      params.push(status);
      whereConditions.push(`pr.status = $${params.length}`);
    }

    if (search) {
      params.push(`%${search.trim()}%`);
      whereConditions.push(`(s.name ILIKE $${params.length} OR s.code ILIKE $${params.length} OR pt.order_reference ILIKE $${params.length})`);
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(" AND ")}` : "";

    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM public.payment_refunds pr
       JOIN public.schools s ON s.id = pr.school_id
       JOIN public.payment_transactions pt ON pt.id = pr.payment_transaction_id
       ${whereClause}`,
      params
    );
    const total = countResult.rows[0]?.total || 0;

    params.push(curLimit);
    params.push(offset);

    const { rows } = await pool.query(
      `
      SELECT
        pr.*,
        s.name AS school_name,
        s.code AS school_code,
        pt.order_reference,
        pt.payment_method,
        pt.amount AS transaction_amount,
        pt.refunded_amount AS tx_refunded_amount,
        u_req.email AS requester_email,
        up_req.full_name AS requester_name,
        u_app.email AS approver_email,
        up_app.full_name AS approver_name
      FROM public.payment_refunds pr
      JOIN public.schools s ON s.id = pr.school_id
      JOIN public.payment_transactions pt ON pt.id = pr.payment_transaction_id
      LEFT JOIN public.users u_req ON u_req.id = pr.requested_by
      LEFT JOIN public.user_profiles up_req ON up_req.user_id = pr.requested_by
      LEFT JOIN public.users u_app ON u_app.id = pr.approved_by
      LEFT JOIN public.user_profiles up_app ON up_app.user_id = pr.approved_by
      ${whereClause}
      ORDER BY pr.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
      `,
      params
    );

    return {
      items: rows,
      pagination: {
        page: curPage,
        limit: curLimit,
        total,
        totalPages: Math.ceil(total / curLimit) || 1,
      },
    };
  },

  async findRefundById(id) {
    const { rows } = await pool.query(
      `SELECT pr.*, pt.order_reference, pt.amount AS transaction_amount, pt.refunded_amount, s.name AS school_name
       FROM public.payment_refunds pr
       JOIN public.schools s ON s.id = pr.school_id
       JOIN public.payment_transactions pt ON pt.id = pr.payment_transaction_id
       WHERE pr.id = $1 LIMIT 1`,
      [id]
    );
    return rows[0] || null;
  },

  async approveRefund(id, approverId) {
    const { rows } = await pool.query(
      `UPDATE public.payment_refunds
       SET status = 'approved', approved_by = $2, updated_at = NOW()
       WHERE id = $1 AND status = 'requested'
       RETURNING *`,
      [id, approverId]
    );
    return rows[0] || null;
  },

  async rejectRefund(id, approverId, rejectionReason) {
    const { rows } = await pool.query(
      `UPDATE public.payment_refunds
       SET status = 'rejected', approved_by = $2, rejection_reason = $3, updated_at = NOW()
       WHERE id = $1 AND status IN ('requested', 'approved')
       RETURNING *`,
      [id, approverId, rejectionReason || 'Không đủ điều kiện hoàn tiền']
    );
    return rows[0] || null;
  },

  async executeRefund(id, { payoutReference, notes, actorId }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: refundRows } = await client.query(
        `SELECT * FROM public.payment_refunds WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!refundRows[0]) throw new Error("REFUND_NOT_FOUND");
      const refund = refundRows[0];
      if (refund.status !== "approved" && refund.status !== "requested") {
        throw new Error("REFUND_INVALID_STATUS");
      }

      // Update refund record
      const { rows: updatedRefund } = await client.query(
        `UPDATE public.payment_refunds
         SET status = 'succeeded',
             payout_reference = COALESCE($2, payout_reference),
             notes = COALESCE($3, notes),
             executed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id, payoutReference, notes]
      );

      // Update payment_transactions
      await client.query(
        `UPDATE public.payment_transactions
         SET refunded_amount = COALESCE(refunded_amount, 0) + $1,
             status = CASE WHEN (COALESCE(refunded_amount, 0) + $1) >= amount THEN 'refunded' ELSE status END,
             updated_at = NOW()
         WHERE id = $2`,
        [refund.amount, refund.payment_transaction_id]
      );

      await client.query("COMMIT");
      return updatedRefund[0];
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  },
};

module.exports = PlatformRepository;
