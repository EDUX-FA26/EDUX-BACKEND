"use strict";

const { z } = require("zod");
const { pool, withTransaction } = require("../../config/db.config");
const { emitCreatedNotifications } = require("../notifications/notifications.realtime");

const uuid = z.string().uuid();
const campusInput = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/).max(40),
  name: z.string().trim().min(1).max(255),
  address: z.string().trim().min(1).max(1000),
});
const campusCreationInput = campusInput.extend({
  representativeEmail: z.string().trim().toLowerCase().email().max(255),
  projectedStudentCount: z.coerce.number().int().min(1).max(10000000),
});
const proposalInput = z.object({
  planId: z.string().trim().min(1).max(50),
});
const contactInput = z.object({
  address: z.string().trim().min(1).max(1000),
  contactEmail: z.string().trim().email().max(255),
  contactPhone: z.string().trim().max(50).optional(),
});
const setupInput = proposalInput.extend({
  ...contactInput.shape,
  adminEmail: z.string().trim().toLowerCase().email().max(255).optional(),
});

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

function parse(schema, input) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw failure(400, parsed.error.issues.map(({ path, message }) =>
    path.length ? `${path.join(".")}: ${message}` : message
  ).join("; "));
  return parsed.data;
}

function managerScope(schoolColumn, parameter) {
  return `EXISTS (
    SELECT 1 FROM public.school_manager_assignments sma
    JOIN public.platform_admins ma ON ma.user_id = sma.manager_user_id
      AND ma.role = 'manager' AND ma.is_active
    WHERE sma.school_id = ${schoolColumn} AND sma.manager_user_id = ${parameter}
      AND sma.ended_at IS NULL
  )`;
}

function addManagerScope(conditions, params, schoolColumn, managerId) {
  if (!managerId) return;
  params.push(managerId);
  conditions.push(managerScope(schoolColumn, `$${params.length}`));
}

async function audit(client, actor, action, type, id, metadata = {}) {
  await client.query(
    `INSERT INTO public.platform_audit_logs
       (actor_id, actor_role, action, target_type, target_id, metadata, ip_address)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [actor.actorId, actor.actorRole, action, type, id, metadata, actor.ipAddress || null]
  );
}

async function lockCampus(client, id, actor) {
  parse(uuid, id);
  const { rows } = await client.query(
    "SELECT * FROM public.schools WHERE id = $1 AND deleted_at IS NULL FOR UPDATE", [id]
  );
  const school = rows[0];
  if (!school) throw failure(404, "Campus not found");
  if (actor.actorRole === "manager") {
    const { rows: access } = await client.query(
      `SELECT 1 FROM public.schools s
       WHERE s.id = $1 AND s.fpt_approved_at IS NOT NULL AND ${managerScope("s.id", "$2")}`,
      [id, actor.actorId]
    );
    if (!access.length) throw failure(404, "Campus not found");
  }
  return school;
}

async function createCampus(body, actor) {
  const input = parse(campusCreationInput, body);
  return withTransaction(async (client) => {
    const { rowCount } = await client.query(
      "SELECT 1 FROM public.users u JOIN public.platform_admins pa ON pa.user_id = u.id WHERE lower(u.email) = $1",
      [input.representativeEmail]
    );
    if (rowCount) throw failure(409, "Use an email that belongs to a School Admin");
    const { rows } = await client.query(
      `INSERT INTO public.schools
         (code, name, slug, status, provisioning_source, fpt_approved_at, requires_service_activation,
          deployment_representative_email, onboarding_admin_email, projected_student_count)
       SELECT $1::varchar, $2::varchar, $3::varchar, 'pending_setup', 'manager_created', now(), true,
              $4::varchar, $4::varchar, $5::integer
       WHERE NOT EXISTS (SELECT 1 FROM public.schools WHERE upper(code) = $1::varchar)
       ON CONFLICT DO NOTHING RETURNING id, code, name, status, deployment_representative_email, projected_student_count`,
      [input.code, input.name, input.code.toLowerCase(), input.representativeEmail, input.projectedStudentCount]
    );
    const school = rows[0];
    if (!school) throw failure(409, "Campus code already exists");
    await client.query(
      "INSERT INTO public.school_settings (school_id, address, contact_email) VALUES ($1, $2, $3)",
      [school.id, input.address, input.representativeEmail]
    );
    await audit(client, actor, "CAMPUS_APPROVED", "school", school.id, { code: school.code });
    return school;
  });
}

async function editCampus(id, body, actor) {
  const input = parse(campusInput, body);
  return withTransaction(async (client) => {
    const school = await lockCampus(client, id, actor);
    if (!school.fpt_approved_at) throw failure(409, "Approve the FPT campus before editing the catalogue");
    if (school.campus_initialized_at && school.code.toUpperCase() !== input.code) {
      throw failure(409, "The campus code is fixed after initialization");
    }
    const { rows } = await client.query(
      "UPDATE public.schools SET name = $2, code = $3, updated_at = now() WHERE id = $1 RETURNING id, code, name, status",
      [id, input.name, school.campus_initialized_at ? school.code : input.code]
    );
    await saveDeploymentContact(client, id, input);
    if (school.deployment_representative_email && !school.deployment_verified_at) {
      await client.query(
        `UPDATE public.campus_verifications SET revoked_at = now()
         WHERE school_id = $1 AND revoked_at IS NULL AND confirmed_at IS NULL
           AND (campus_snapshot->>'code' IS DISTINCT FROM $2 OR campus_snapshot->>'name' IS DISTINCT FROM $3
             OR campus_snapshot->>'address' IS DISTINCT FROM $4)`,
        [id, rows[0].code, input.name, input.address]
      );
    }
    await audit(client, actor, "CAMPUS_UPDATED", "school", id, { code: input.code, previousCode: school.code });
    return rows[0];
  }).catch((error) => {
    if (error.code === "23505") throw failure(409, "Campus code already exists");
    throw error;
  });
}

async function assignManager(id, body, actor) {
  const { managerId, approveExisting } = parse(z.object({
    managerId: uuid, approveExisting: z.boolean().optional(),
  }), body);
  const { assignment, notifications = [] } = await withTransaction(async (client) => {
    const school = await lockCampus(client, id, actor);
    if (school.deployment_representative_email && !school.deployment_verified_at) {
      throw Object.assign(failure(409, "Campus verification is required before assigning a Manager"), {
        code: "CAMPUS_VERIFICATION_REQUIRED",
      });
    }
    if (!school.fpt_approved_at && approveExisting !== true) {
      throw failure(409, "The existing campus must be explicitly approved for FPT");
    }
    const { rows: managers } = await client.query(
      `SELECT pa.user_id FROM public.platform_admins pa
       JOIN public.users u ON u.id = pa.user_id
       WHERE pa.user_id = $1 AND pa.role = 'manager' AND pa.is_active AND u.is_active
       FOR SHARE OF pa, u`, [managerId]
    );
    if (!managers.length) throw failure(400, "Select an active Manager");
    const { rows: current } = await client.query(
      `SELECT * FROM public.school_manager_assignments
       WHERE school_id = $1 AND ended_at IS NULL`, [id]
    );
    if (current[0]?.manager_user_id === managerId) return { assignment: current[0] };
    if (!school.fpt_approved_at) {
      if (!school.code || !school.name) throw failure(409, "The existing campus requires a name and code");
      await client.query(
        `UPDATE public.schools SET fpt_approved_at = now(), campus_initialized_at = now()
         WHERE id = $1`, [id]
      );
      await audit(client, actor, "CAMPUS_APPROVED", "school", id, { existing: true });
    }
    await client.query(
      "UPDATE public.school_manager_assignments SET ended_at = now() WHERE school_id = $1 AND ended_at IS NULL",
      [id]
    );
    const { rows } = await client.query(
      `INSERT INTO public.school_manager_assignments (school_id, manager_user_id, assigned_by)
       VALUES ($1, $2, $3) RETURNING *`, [id, managerId, actor.actorId]
    );
    await audit(client, actor, current.length ? "MANAGER_TRANSFERRED" : "MANAGER_ASSIGNED", "school", id, {
      previousManagerId: current[0]?.manager_user_id || null, managerId,
    });
    const { rows: notifications } = await client.query(
      `INSERT INTO public.notifications (user_id, title, message, type, related_entity_type, related_entity_id, notification_scope, school_id)
       VALUES ($1, 'Phân công quản lý cơ sở', $2, 'system_announcement', 'campus_assignment', $3, 'platform', NULL)
       RETURNING *`, [managerId, `Bạn được phân công phụ trách cơ sở ${school.name} (${school.code}).`, id]
    );
    return { assignment: rows[0], notifications };
  });
  emitCreatedNotifications(notifications);
  return assignment;
}

async function listAssignments(id, actor) {
  return withTransaction(async (client) => {
    await lockCampus(client, id, actor);
    const { rows } = await client.query(
      `SELECT a.id, a.manager_user_id, u.email, a.assigned_by, a.assigned_at, a.ended_at
       FROM public.school_manager_assignments a JOIN public.users u ON u.id = a.manager_user_id
       WHERE a.school_id = $1 ORDER BY a.assigned_at DESC`, [id]
    );
    return rows;
  });
}

function canManageCampus(school) {
  return Boolean(school.fpt_approved_at) && ["active", "pending_setup"].includes(school.status) &&
    (!school.deployment_representative_email || Boolean(school.deployment_verified_at));
}

async function updateDeployment(id, body, actor, initialize) {
  const input = parse(initialize ? setupInput : proposalInput, body);
  const { result, notifications } = await withTransaction(async (client) => {
    const school = await lockCampus(client, id, actor);
    if (["locked", "suspended", "archived", "deleted"].includes(school.status)) {
      throw failure(409, "Campus deployment is unavailable");
    }
    if (initialize && school.campus_initialized_at) throw failure(409, "Campus is already initialized");
    if (!initialize && !canManageCampus(school)) throw failure(409, "Campus deployment is unavailable");
    const primaryEmail = school.deployment_representative_email;
    if (initialize && primaryEmail && input.adminEmail && input.adminEmail !== primaryEmail) {
      throw failure(400, "Use the campus's verified School Admin email");
    }
    if (initialize && !primaryEmail && !input.adminEmail) throw failure(400, "A School Admin email is required");
    const { rows: [plan] } = await client.query(
      "SELECT id, name FROM public.subscription_plans WHERE id = $1 AND is_active FOR SHARE", [input.planId]
    );
    if (!plan) throw failure(400, "Select an active service plan");
    if (initialize) await saveDeploymentContact(client, id, input);
    const { rows } = await client.query(
      `UPDATE public.schools
       SET proposed_plan_id = $2, proposed_by = $3, proposed_at = now(), updated_at = now(),
           campus_initialized_at = CASE WHEN $4 THEN now() ELSE campus_initialized_at END,
           onboarding_admin_email = COALESCE($5, onboarding_admin_email)
       WHERE id = $1
       RETURNING id, name, code, status, proposed_plan_id, onboarding_admin_email, campus_initialized_at`,
      [id, input.planId, actor.actorId, initialize, primaryEmail || input.adminEmail || null]
    );
    await audit(client, actor, initialize ? "CAMPUS_INITIALIZED" : "PLAN_PROPOSED", "school", id, {
      planId: input.planId,
    });
    const notifications = await notifyCampusAdmins(client, id, {
      title: "Manager đã đề xuất gói dịch vụ",
      message: `Cơ sở ${school.name} (${school.code}) được đề xuất gói ${plan.name}. Xem gói dịch vụ tại Hồ sơ trường.`,
      entityType: "campus_plan_proposal", entityId: id,
    });
    return { result: rows[0], notifications };
  });
  emitCreatedNotifications(notifications);
  return result;
}

async function saveDeploymentContact(client, id, input) {
  await client.query(
    `INSERT INTO public.school_settings (school_id, address, contact_email, contact_phone)
     VALUES ($1, $2, $3, $4) ON CONFLICT (school_id) DO UPDATE
     SET address = EXCLUDED.address,
         contact_email = CASE WHEN $5 THEN EXCLUDED.contact_email ELSE school_settings.contact_email END,
         contact_phone = CASE WHEN $5 THEN EXCLUDED.contact_phone ELSE school_settings.contact_phone END,
         updated_at = now()`,
    [id, input.address, input.contactEmail || null, input.contactPhone || null, Boolean(input.contactEmail)]
  );
}

async function updateContact(id, body, actor) {
  const input = parse(contactInput, body);
  return withTransaction(async (client) => {
    const school = await lockCampus(client, id, actor);
    if (!canManageCampus(school)) {
      throw failure(409, "Campus deployment is unavailable");
    }
    await saveDeploymentContact(client, id, input);
    await audit(client, actor, "CAMPUS_CONTACT_UPDATED", "school", id);
    return { schoolId: id };
  });
}

async function listTerms(planId) {
  const { rows } = await pool.query(
    `SELECT id, plan_id, version, content, published_at FROM public.plan_terms
     WHERE plan_id = $1 ORDER BY version DESC`, [planId]
  );
  return rows;
}

async function publishTerms(planId, body, actor) {
  const { content } = parse(z.object({ content: z.string().trim().min(1).max(30000) }), body);
  return withTransaction(async (client) => {
    const { rowCount } = await client.query(
      "SELECT id FROM public.subscription_plans WHERE id = $1 FOR UPDATE", [planId]
    );
    if (!rowCount) throw failure(404, "Plan not found");
    const { rows } = await client.query(
      `INSERT INTO public.plan_terms (plan_id, version, content, published_by)
       SELECT $1::varchar, COALESCE(max(version), 0) + 1, $2::text, $3::uuid
       FROM public.plan_terms WHERE plan_id = $1::varchar
       RETURNING id, plan_id, version, content, published_at`, [planId, content, actor.actorId]
    );
    await audit(client, actor, "TERMS_PUBLISHED", "plan", planId, { version: rows[0].version });
    return rows[0];
  });
}

async function listSupport(id, actor) {
  parse(uuid, id);
  const query = async (client) => {
    const { rows } = await client.query(
      `SELECT id, subject, message, status, resolution, created_at, updated_at
       FROM public.campus_support_requests WHERE school_id = $1
       ORDER BY created_at DESC LIMIT 100`, [id]
    );
    return rows;
  };
  if (actor.actorRole === "school_admin") return query(pool);
  return withTransaction(async (client) => {
    await lockCampus(client, id, actor);
    return query(client);
  });
}

async function notifyCampusManager(client, schoolId, { title, message, entityType, entityId }) {
  const { rows } = await client.query(
    `INSERT INTO public.notifications (user_id, title, message, type, related_entity_type,
       related_entity_id, notification_scope, school_id)
     SELECT a.manager_user_id, $2, $3, 'system_announcement', $4, $5, 'platform', NULL
     FROM public.school_manager_assignments a
     JOIN public.platform_admins pa ON pa.user_id = a.manager_user_id AND pa.role = 'manager' AND pa.is_active
     JOIN public.users u ON u.id = a.manager_user_id AND u.is_active
     WHERE a.school_id = $1 AND a.ended_at IS NULL RETURNING *`,
    [schoolId, title, message, entityType, entityId]
  );
  return rows;
}

async function notifyCampusAdmins(client, schoolId, { title, message, entityType, entityId }) {
  const { rows } = await client.query(
    `INSERT INTO public.notifications (user_id, title, message, type, related_entity_type,
       related_entity_id, notification_scope, school_id)
     SELECT u.id, $2, $3, 'system_announcement', $4, $5, 'school', sm.school_id
     FROM public.school_memberships sm JOIN public.users u ON u.id = sm.user_id AND u.is_active
     WHERE sm.school_id = $1 AND sm.role = 'school_admin' AND sm.status = 'active' RETURNING *`,
    [schoolId, title, message, entityType, entityId]
  );
  return rows;
}

async function createSupport(id, body, actor) {
  const input = parse(z.object({
    category: z.enum(["support", "plan_upgrade"]).default("support"),
    subject: z.string().trim().min(1).max(200).optional(),
    message: z.string().trim().min(1).max(5000),
  }), body);
  const upgrade = input.category === "plan_upgrade";
  const subject = upgrade ? "Yêu cầu nâng cấp gói" : input.subject;
  if (!subject) throw failure(400, "A request subject is required");
  const { request, notifications } = await withTransaction(async (client) => {
    const school = await lockCampus(client, id, actor);
    const { rows } = await client.query(
      `INSERT INTO public.campus_support_requests (school_id, requested_by, subject, message)
       VALUES ($1, $2, $3, $4) RETURNING id, subject, message, status, created_at`,
      [id, actor.actorId, subject, input.message]
    );
    await audit(client, actor, "CAMPUS_SUPPORT_REQUESTED", "school", id, { requestId: rows[0].id, category: input.category });
    const notifications = await notifyCampusManager(client, id, {
      title: upgrade ? "Yêu cầu nâng cấp gói từ School Admin" : "Yêu cầu hỗ trợ từ School Admin",
      message: `${school.name} (${school.code}) · ${subject}`,
      entityType: "campus_support_request", entityId: rows[0].id,
    });
    return { request: rows[0], notifications };
  });
  emitCreatedNotifications(notifications);
  return { ...request, managerNotified: notifications.length > 0 };
}

async function updateSupport(id, requestId, body, actor) {
  parse(uuid, requestId);
  const input = parse(z.object({
    status: z.enum(["in_progress", "resolved"]),
    resolution: z.string().trim().min(1).max(5000),
  }), body);
  const { request, notifications } = await withTransaction(async (client) => {
    const school = await lockCampus(client, id, actor);
    const { rows } = await client.query(
      `UPDATE public.campus_support_requests
       SET status = $3, resolution = $4, updated_by = $5, updated_at = now()
       WHERE school_id = $1 AND id = $2
       RETURNING id, subject, message, status, resolution, created_at, updated_at`,
      [id, requestId, input.status, input.resolution, actor.actorId]
    );
    if (!rows[0]) throw failure(404, "Support request not found");
    await audit(client, actor, "CAMPUS_SUPPORT_UPDATED", "school", id, { requestId, status: input.status });
    const notifications = await notifyCampusAdmins(client, id, {
      title: "Manager đã phản hồi yêu cầu",
      message: `${school.name} (${school.code}) · ${rows[0].subject} · ${input.status === "resolved" ? "Đã xử lý" : "Đang xử lý"}`,
      entityType: "campus_support_reply", entityId: requestId,
    });
    return { request: rows[0], notifications };
  });
  emitCreatedNotifications(notifications);
  return request;
}

module.exports = {
  addManagerScope, managerScope, lockCampus, canManageCampus, audit, failure, parse,
  createCampus, editCampus, assignManager, listAssignments, updateDeployment, updateContact, listTerms, publishTerms,
  listSupport, createSupport, updateSupport, notifyCampusManager,
};
