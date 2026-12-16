"use strict";

/**
 * Shared helpers for School Subscription Quota & Student-Based Enforcement.
 */

function quotaError(message, status, code, details = null) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  if (details) err.details = details;
  return err;
}

/**
 * Fetches current subscription plan & live active student count for a school.
 */
async function getSchoolSubscriptionUsage(dbClient, schoolId) {
  const { rows: subRows } = await dbClient.query(
    `
    SELECT
      sub.id AS subscription_id,
      sub.plan_id,
      sub.billing_cycle,
      sub.status AS subscription_status,
      sub.start_date AS subscription_start,
      sub.end_date AS subscription_end,
      sub.price_snapshot,
      sub.terms_acceptance_id,
      terms.version AS terms_version,
      terms.content AS terms_content,
      sp.name AS plan_name,
      sp.description AS plan_description,
      sp.price_monthly,
      sp.price_yearly,
      CASE WHEN sub.terms_acceptance_id IS NOT NULL THEN sub.student_limit_snapshot
           ELSE COALESCE(sub.student_limit_snapshot, sp.student_limit) END AS student_limit,
      sp.features
    FROM public.school_subscriptions sub
    JOIN public.subscription_plans sp ON sp.id = sub.plan_id
    LEFT JOIN public.service_terms_acceptances acceptance ON acceptance.id = sub.terms_acceptance_id
    LEFT JOIN public.plan_terms terms ON terms.id = acceptance.terms_id
    WHERE sub.school_id = $1
    ORDER BY (sub.status = 'active') DESC, sub.created_at DESC
    LIMIT 1
    `,
    [schoolId]
  );

  const { rows: countRows } = await dbClient.query(
    `
    SELECT
      COUNT(DISTINCT sm.user_id) FILTER (
        WHERE sm.role = 'student'
          AND sm.status = 'active'
          AND u.is_active = TRUE
      )::int AS active_students,
      COUNT(DISTINCT sm.user_id) FILTER (
        WHERE sm.role = 'lecturer'
          AND sm.status = 'active'
          AND u.is_active = TRUE
      )::int AS active_lecturers
    FROM public.school_memberships sm
    JOIN public.users u ON u.id = sm.user_id
    WHERE sm.school_id = $1
    `,
    [schoolId]
  );

  const sub = subRows[0] || null;
  const activeStudents = Number(countRows[0]?.active_students || 0);
  const activeLecturers = Number(countRows[0]?.active_lecturers || 0);
  const studentLimit = sub?.student_limit !== undefined && sub?.student_limit !== null
    ? Number(sub.student_limit)
    : null;

  const isExpired = Boolean(
    sub && (
      sub.subscription_status === "expired" ||
      sub.subscription_status === "cancelled" ||
      (sub.subscription_end && new Date(sub.subscription_end).getTime() <= Date.now())
    )
  );

  const remainingSlots = studentLimit !== null
    ? Math.max(0, studentLimit - activeStudents)
    : null;

  const usagePercent = studentLimit && studentLimit > 0
    ? Math.min(100, Math.round((activeStudents / studentLimit) * 100))
    : 0;

  return {
    subscription_id: sub?.subscription_id || null,
    plan_id: sub?.plan_id || null,
    plan_name: sub?.plan_name || null,
    plan_description: sub?.plan_description || null,
    billing_cycle: sub?.billing_cycle || null,
    subscription_status: sub?.subscription_status || null,
    subscription_start: sub?.subscription_start || null,
    subscription_end: sub?.subscription_end || null,
    price_snapshot: sub?.price_snapshot ?? null,
    terms_version: sub?.terms_version ?? null,
    terms_content: sub?.terms_content ?? null,
    features: sub?.features || [],
    student_limit: studentLimit,
    active_students: activeStudents,
    active_lecturers: activeLecturers,
    remaining_student_slots: remainingSlots,
    student_usage_percent: usagePercent,
    is_limit_reached: studentLimit !== null && activeStudents >= studentLimit,
    is_expired: isExpired,
  };
}

/**
 * Enforces student_limit inside a transaction (caller must already hold a lock
 * on public.schools WHERE id = $1 FOR UPDATE).
 */
async function assertStudentQuotaAvailable(client, schoolId, additionalStudents = 1) {
  if (additionalStudents <= 0) return null;

  const usage = await getSchoolSubscriptionUsage(client, schoolId);

  if (usage.subscription_id && usage.is_expired) {
    throw quotaError(
      `Gói dịch vụ "${usage.plan_name || usage.plan_id}" của trường đã hết hạn. Vui lòng gia hạn hoặc nâng cấp gói tại Hồ sơ trường để tiếp tục thêm sinh viên.`,
      403,
      "SUBSCRIPTION_EXPIRED",
      usage
    );
  }

  if (usage.student_limit !== null) {
    const projected = usage.active_students + additionalStudents;
    if (projected > usage.student_limit) {
      const remaining = Math.max(0, usage.student_limit - usage.active_students);
      const message =
        additionalStudents === 1
          ? `Đã đạt giới hạn tối đa ${usage.active_students}/${usage.student_limit} sinh viên của "${usage.plan_name}". Vui lòng nâng cấp gói hoặc tạm khóa sinh viên không còn học để thêm mới.`
          : `Import bị từ chối: cần thêm ${additionalStudents} suất sinh viên nhưng trường chỉ còn ${remaining} suất trống (${usage.active_students}/${usage.student_limit}) thuộc "${usage.plan_name}". Vui lòng nâng cấp gói dịch vụ.`;

      throw quotaError(message, 403, "STUDENT_LIMIT_EXCEEDED", {
        ...usage,
        requested_count: additionalStudents,
      });
    }
  }

  return usage;
}

module.exports = {
  getSchoolSubscriptionUsage,
  assertStudentQuotaAvailable,
};
