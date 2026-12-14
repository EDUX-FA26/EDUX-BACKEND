"use strict";

const { pool } = require("../config/db.config");

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * EDUX Multi-Tenant School Context
 *
 * REQUIREMENTS:
 * - authenticate middleware must run first.
 * - req.user.id comes from verified JWT.
 * - X-School-Id is only a requested school, never proof of authorization.
 * - Handles school lifecycle: active, new, locked, suspended, soft-deleted.
 */
async function requireSchoolContext(req, res, next) {
  try {
    // =========================================
    // 1. AUTHENTICATED USER
    // =========================================

    const userId = req.user?.id;

    if (
      typeof userId !== "string" ||
      !UUID_REGEX.test(userId)
    ) {
      return res.status(401).json({
        success: false,
        code: "UNAUTHENTICATED",
        message: "Authentication required",
      });
    }

    // =========================================
    // 2. SELECTED SCHOOL
    // =========================================

    const schoolIdHeader = req.get("X-School-Id") || req.query.school_id || req.query.schoolId || req.query.school;

    let requestedSchoolId =
      typeof schoolIdHeader === "string" && UUID_REGEX.test(schoolIdHeader.trim())
        ? schoolIdHeader.trim()
        : null;

    if (!requestedSchoolId && schoolIdHeader === undefined) {
      // Fallback: Tự động lấy school_id active của user nếu request không mang theo header (như fetch file/preview hoặc iframe)
      const { rows: fallbackRows } = await pool.query(
        `SELECT sm.school_id FROM public.school_memberships sm
         JOIN public.schools s ON s.id = sm.school_id
         WHERE sm.user_id = $1 AND sm.status = 'active' AND (to_jsonb(s)->>'deleted_at') IS NULL
         LIMIT 2`,
        [userId]
      );
      if (fallbackRows.length === 1) {
        requestedSchoolId = fallbackRows[0].school_id;
      }
    }

    if (!requestedSchoolId) {
      return res.status(400).json({
        success: false,
        code: "SCHOOL_CONTEXT_REQUIRED",
        message: "Valid X-School-Id header is required",
      });
    }

    // =========================================
    // 3. VERIFY SCHOOL MEMBERSHIP
    // =========================================

    const { rows } = await pool.query(
      `
      SELECT
        sm.school_id,
        sm.user_id,
        sm.role,
        sm.status AS membership_status,

        s.code AS school_code,
        s.name AS school_name,
        s.slug AS school_slug,
        s.status AS school_status,
        (to_jsonb(s)->>'fpt_approved_at') IS NOT NULL AS approved_campus,
        COALESCE((to_jsonb(s)->>'requires_service_activation')::boolean, FALSE) AS requires_activation,

        -- to_jsonb keeps existing Admin/Lecturer/Student accounts working
        -- before the additive SaaS migration is applied. Missing columns
        -- become NULL rather than making login/context selection fail.
        COALESCE((to_jsonb(s)->>'setup_completed')::boolean, FALSE)
          AS setup_completed,
        to_jsonb(s)->>'lock_reason' AS lock_reason,
        to_jsonb(s)->>'suspension_reason' AS suspension_reason,
        (to_jsonb(s)->>'deleted_at')::timestamptz AS deleted_at

      FROM public.school_memberships sm

      INNER JOIN public.schools s
        ON s.id = sm.school_id

      WHERE sm.user_id = $1
        AND sm.school_id = $2
        AND sm.status = 'active'

      LIMIT 1
      `,
      [userId, requestedSchoolId]
    );

    const membership = rows[0];

    if (!membership) {
      return res.status(403).json({
        success: false,
        code: "SCHOOL_ACCESS_DENIED",
        message: "You do not have access to this school",
      });
    }

    // =========================================
    // 4. CHECK SCHOOL LIFECYCLE & STATUS
    // =========================================

    // Soft-deleted school
    if (membership.deleted_at) {
      return res.status(404).json({
        success: false,
        code: "SCHOOL_NOT_FOUND",
        message: "Trường học không tồn tại hoặc đã bị xóa",
      });
    }

    // Locked school: all actions blocked
    if (membership.school_status === "locked") {
      return res.status(403).json({
        success: false,
        code: "SCHOOL_LOCKED",
        message: "Trường học hiện đang bị khóa.",
        lock_reason: membership.lock_reason || null,
      });
    }

    // Suspended school (e.g. overdue contract):
    // School Admin is allowed to access billing/settings to renew
    const schoolPath = (req.originalUrl || "").split("?")[0].replace(/\/$/, "");
    const isBillingOrSettingsPath = /^\/api\/schools\/(context|admin\/context|setup|settings|support|billing\/plans|billing\/checkout|billing\/status\/[0-9]+)$/.test(schoolPath)
      || schoolPath === "/api/users/me"
      || (membership.approved_campus && /^\/api\/notifications(?:\/(?:unread|read-all|[0-9a-f-]{36}(?:\/read)?))?$/i.test(schoolPath));

    if (membership.school_status === "suspended") {
      if (membership.role === "school_admin" && isBillingOrSettingsPath) {
        // Allow school admin to renew contract
      } else {
        return res.status(403).json({
          success: false,
          code: "SCHOOL_SUSPENDED",
          message:
            "Trường học đang bị tạm dừng dịch vụ do hết hạn hợp đồng. Vui lòng liên hệ quản trị trường để gia hạn.",
          suspension_reason: membership.suspension_reason || null,
        });
      }
    }

    const pendingSetup = ["new", "pending_setup"].includes(membership.school_status);
    let academicAccess = membership.school_status === "active";
    if (membership.requires_activation) {
      const { rows: subscriptions } = await pool.query(
        `SELECT 1 FROM public.school_subscriptions
         WHERE school_id = $1 AND status = 'active' AND start_date <= now()
           AND end_date > now() AND terms_acceptance_id IS NOT NULL`,
        [requestedSchoolId]
      );
      academicAccess = academicAccess && membership.setup_completed && subscriptions.length > 0;
    }
    const canRemediate = membership.role === "school_admin" && isBillingOrSettingsPath;
    if ((membership.requires_activation || pendingSetup) && !academicAccess && !canRemediate) {
      return res.status(403).json({
        success: false,
        code: pendingSetup ? "SCHOOL_PENDING_SETUP" : "SCHOOL_SUBSCRIPTION_REQUIRED",
        message: "Cơ sở cần hoàn tất thiết lập và kích hoạt gói dịch vụ.",
      });
    }
    if (["archived", "deleted"].includes(membership.school_status)) {
      return res.status(403).json({ success: false, code: "SCHOOL_INACTIVE", message: "Campus is inactive" });
    }

    // =========================================
    // 5. TRUSTED TENANT CONTEXT
    // =========================================

    req.tenant = Object.freeze({
      schoolId: membership.school_id,
      userId: membership.user_id,

      // Role from DB membership, not legacy JWT.
      role: membership.role,

      schoolCode: membership.school_code,
      schoolName: membership.school_name,
      schoolSlug: membership.school_slug,
      schoolStatus: membership.school_status,
      setupCompleted: Boolean(membership.setup_completed),
      approvedCampus: membership.approved_campus,
      requiresActivation: membership.requires_activation,
      academicAccess,
    });

    return next();
  } catch (error) {
    console.error(
      "[SchoolContext] Error:",
      error
    );

    return res.status(500).json({
      success: false,
      code: "SCHOOL_CONTEXT_ERROR",
      message: "Failed to verify school context",
    });
  }
}

module.exports = {
  requireSchoolContext,
};
