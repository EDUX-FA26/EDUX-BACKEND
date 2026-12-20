"use strict";

const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const AdmZip = require("adm-zip");
function readDocument(attachment) {
  assert.match(attachment.filename, /\.docx$/);
  const zip = new AdmZip(Buffer.from(attachment.content, "base64"));
  assert.match(zip.readAsText("[Content_Types].xml"), /wordprocessingml.document.main/);
  assert.match(zip.readAsText("_rels/.rels"), /word\/document.xml/);
  return zip.readAsText("word/document.xml");
}
const { buildCampusInvitationEmail } = require("../src/modules/platform/campusInvitationEmail");

test("Campus invitation renders detailed HTML, plaintext and a contract without the verification token", () => {
  const school = {
    id: "campus-1", name: "Cơ sở <Miền Bắc>", code: "FPT-HN", address: "Hà Nội",
    projected_student_count: 500, requires_service_activation: true,
  };
  const payload = {
    school,
    invitation: { recipient_email: "admin@example.test", expires_at: "2026-12-21T08:00:00Z" },
    clientUrl: "https://edux.example.test",
    rawToken: "fixture-verification-token",
  };
  const mail = buildCampusInvitationEmail(payload);
  assert.match(mail.subject, /Bàn giao quyền quản trị/);
  assert.match(mail.html, /Cơ sở &lt;Miền Bắc&gt;/);
  assert.doesNotMatch(mail.html, /<Miền Bắc>/);
  assert.match(mail.html, /href="https:\/\/edux\.example\.test\/onboarding\?token=fixture-verification-token"/);
  for (const text of [mail.html, mail.message]) {
    assert.match(text, /Hồ sơ trường/);
    assert.match(text, /PayOS/);
    assert.match(text, /Người dùng/);
    assert.match(text, /15:00/);
  }
  const draft = readDocument(mail.attachments[0]);
  assert.match(draft, /Cơ sở &lt;Miền Bắc&gt;/);
  assert.match(draft, /Dự thảo hợp đồng quản lý cơ sở/);
  assert.doesNotMatch(draft, /500 sinh viên/);
  assert.doesNotMatch(mail.message, /nhập họ tên và đặt mật khẩu/);
  assert.doesNotMatch(draft, /fixture-verification-token/);

  const legacy = buildCampusInvitationEmail({
    ...payload,
    school: { ...school, projected_student_count: null, requires_service_activation: false },
  });
  assert.equal(legacy.attachments, undefined);
  assert.match(legacy.message, /gói đang sử dụng/);
  assert.throws(() => buildCampusInvitationEmail({ ...payload, clientUrl: "javascript:void(0)" }), /CLIENT_URL_INVALID/);
});

const databaseUrl = process.env.CAMPUS_TEST_DATABASE_URL;
const safeDatabase = databaseUrl && (() => {
  const url = new URL(databaseUrl);
  return ["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname === "/edux_campus_test";
})();

test("Private campus lifecycle over HTTP and PostgreSQL", {
  skip: !safeDatabase && "Set CAMPUS_TEST_DATABASE_URL to an empty local edux_campus_test database",
}, async (t) => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DB_SSL = "false";
  process.env.JWT_SECRET = "local-campus-integration-fixture";
  const { pool } = require("../src/config/db.config");
  t.after(() => pool.end());
  assert.equal((await pool.query("SELECT to_regclass('public.schools') AS schools")).rows[0].schools, null,
    "Use an empty disposable database");

  // Base tables depend on the production tenant schema which predates the SQL migrations.
  await pool.query(`
    CREATE TABLE users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email varchar(255) UNIQUE NOT NULL,
      username varchar(255) UNIQUE, password_hash varchar(255) NOT NULL,
      role varchar(50) NOT NULL CHECK (role IN ('student', 'lecturer', 'admin')),
      is_active boolean DEFAULT true, last_login_at timestamptz,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE user_profiles (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid UNIQUE REFERENCES users(id),
      full_name varchar(255), avatar_url text
    );
    CREATE TABLE schools (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code varchar(100) NOT NULL UNIQUE, name varchar(255) NOT NULL,
      slug varchar(200) NOT NULL UNIQUE, status varchar(50) NOT NULL CHECK (status IN ('active', 'suspended', 'archived')),
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE school_memberships (
      school_id uuid REFERENCES schools(id), user_id uuid REFERENCES users(id),
      role varchar(50), status varchar(50), created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      PRIMARY KEY (school_id, user_id)
    );
    CREATE TABLE notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id), title varchar(255),
      message text, type varchar(100), related_entity_type varchar(100), related_entity_id uuid,
      notification_scope varchar(30), school_id uuid REFERENCES schools(id),
      is_read boolean DEFAULT false, read_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    INSERT INTO schools (code, name, slug, status) VALUES ('LEGACY-1', 'Legacy', 'legacy-1', 'active');
    DO $$
    DECLARE default_school uuid;
    BEGIN
      SELECT id INTO default_school FROM schools WHERE code = 'LEGACY-1';
      EXECUTE format('ALTER TABLE notifications ALTER COLUMN school_id SET DEFAULT %L', default_school);
    END $$;
    ALTER TABLE notifications ADD CONSTRAINT notifications_scope_check CHECK (
      (notification_scope = 'platform' AND school_id IS NULL)
      OR (notification_scope = 'school' AND school_id IS NOT NULL)
    );
  `);
  for (const file of [
    "20261114_saas_platform_management.sql", "20261114_saas_platform_management_hardening.sql",
    "20261115_platform_identity_roles.sql", "20261116_self_school_registration.sql",
    "20261117_schools_status_deleted.sql", "20261120_users_must_change_password.sql",
    "20261122_payment_refunds.sql", "20261123_notifications_type_renewal_reminder.sql",
    "20261129_student_based_subscription.sql",
    "20261212_private_campus.sql", "20261212_private_campus.sql",
    "20261212_campus_student_capacity.sql",
    "20261214_campus_verification.sql", "20261214_campus_verification.sql",
  ]) {
    await pool.query(readFileSync(join(__dirname, "..", "sql", file), "utf8"));
  }
  // Existing Neon deployments can retain the older NOT NULL audit actor constraint.
  await pool.query("ALTER TABLE public.platform_audit_logs ALTER COLUMN actor_id SET NOT NULL");
  const auditMigration = readFileSync(join(__dirname, "..", "sql", "20261214_campus_verification_audit_actor.sql"), "utf8");
  await pool.query(auditMigration);
  await pool.query(auditMigration);
  await pool.query("ALTER TABLE public.school_invitations ALTER COLUMN invited_by SET NOT NULL");
  const automatedInvitationMigration = readFileSync(join(__dirname, "..", "sql", "20261214_automatic_school_admin_invitation.sql"), "utf8");
  await pool.query(automatedInvitationMigration);
  await pool.query(automatedInvitationMigration);
  const { rows: [legacy] } = await pool.query(
    `SELECT id, fpt_approved_at, requires_service_activation,
       (SELECT student_limit_snapshot FROM school_subscriptions WHERE school_id = schools.id) AS quota
     FROM schools WHERE code = 'LEGACY-1'`
  );
  assert.deepEqual([legacy.fpt_approved_at, legacy.requires_service_activation, legacy.quota], [null, false, 500]);

  const signedOrders = new Map();
  const sdk = require.resolve("@payos/node");
  const { PayOS } = require(sdk);
  const checksumKey = "local-campus-webhook-fixture";
  const webhookVerifier = new PayOS({
    clientId: "test-client", apiKey: "test-api", checksumKey,
  }).webhooks;
  require.cache[sdk].exports = {
    PayOS: class {
      paymentRequests = {
        create: async (order) => {
          signedOrders.set(order.orderCode, { id: `link-${order.orderCode}`, ...order, status: "PENDING", amountPaid: 0 });
          return { checkoutUrl: `https://pay.example.test/${order.orderCode}`, paymentLinkId: `link-${order.orderCode}` };
        },
        get: async (orderCode) => signedOrders.get(orderCode),
      };
      webhooks = webhookVerifier;
    },
  };

  const emails = [];
  let rejectConfirmationEmail = false;
  require("../src/config/email.config").sendEmail = async (message) => {
    if (rejectConfirmationEmail && message.subject.includes("Đã xác nhận")) throw new Error("Fixture mail failure");
    emails.push(message);
  };
  const express = require("express");
  const { createSchoolsRouter } = require("../src/modules/schools/schools.routes");
  const { createPlatformRouter } = require("../src/modules/platform/platform.routes");
  const { requireSchoolContext } = require("../src/middlewares/requireSchoolContext");
  const { authenticate } = require("../src/middlewares/auth.middleware");
  const jwt = require("jsonwebtoken");
  const app = express();
  app.use(express.json());
  app.use("/api/schools", createSchoolsRouter({ authenticate }));
  app.use("/api/platform", createPlatformRouter({ authenticate }));
  app.use("/api/public", require("../src/modules/public-registration/publicRegistration.routes"));
  app.use("/api/notifications", require("../src/modules/notifications/notifications.routes"));
  app.use("/api/payments", require("../src/modules/payments/payos.routes"));
  app.get("/api/test/academic", authenticate, requireSchoolContext, (_req, res) => res.sendStatus(204));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ message: error.message, code: error.code }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  async function request(path, { actor, school, method = "GET", body, status = 200, code } = {}) {
    const headers = {};
    if (actor) headers.Authorization = `Bearer ${jwt.sign({ userId: actor, tokenType: "access" }, process.env.JWT_SECRET)}`;
    if (school) headers["X-School-Id"] = school;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = response.status === 204 ? null : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}`);
    if (code) assert.equal(result.code, code);
    return result?.data;
  }

  async function identity(email, role) {
    const { rows: [user] } = await pool.query(
      "INSERT INTO users (email, role, password_hash) VALUES ($1, $2, 'fixture') RETURNING id", [email, role]
    );
    if (["superadmin", "manager"].includes(role)) {
      await pool.query("INSERT INTO platform_admins (user_id, role) VALUES ($1, $2)", [user.id, role]);
    }
    return user.id;
  }
  const root = await identity("root@example.test", "superadmin");
  const manager = await identity("manager@example.test", "manager");
  const replacement = await identity("replacement@example.test", "manager");
  const schoolAdmin = await identity("admin@example.test", "admin");
  await pool.query(
    "INSERT INTO school_memberships (school_id, user_id, role, status) VALUES ($1, $2, 'school_admin', 'active')",
    [legacy.id, schoolAdmin]
  );

  await request("/public/registrations", { method: "POST", status: 410 });
  await request("/payments/checkout", { method: "POST", status: 410 });
  await request("/platform/schools", { actor: manager, method: "POST", status: 403 });
  const create = (code, representativeEmail) => request("/platform/schools", {
    actor: root, method: "POST", status: 201,
    body: { code, name: `Campus ${code}`, address: "Test address", representativeEmail },
  });
  const campus = await create("TEST-FPT-A", "admin@example.test");
  assert.equal(campus.verification.emailSent, true);
  assert.match(emails.at(-1).message, /Thỏa thuận triển khai/);
  assert.doesNotMatch(emails.at(-1).message, /\/onboarding\?/);
  assert.match(readDocument(emails.at(-1).attachments[0]), /Thỏa thuận triển khai cơ sở/);
  assert.doesNotMatch(emails.at(-1).message, /sinh viên dự kiến/);
  const tokenFromMail = () => emails.at(-1).message.match(/#token=([a-f0-9]{64})/)[1];
  const initialToken = tokenFromMail();
  const unrelated = await create("TEST-FPT-B", "representative@example.test");
  const unrelatedToken = tokenFromMail();
  const scope = `/platform/schools/${campus.id}`;
  const preview = (token, status = 200, actor, code) =>
    request("/public/campus-verification/preview", { actor, method: "POST", body: { token }, status, code });
  await preview("x", 404);
  await preview("a".repeat(64), 404, undefined, "VERIFICATION_INVALID");
  for (const actor of [undefined, root, manager]) {
    const view = await preview(initialToken, 200, actor);
    assert.equal(view.campus.code, "TEST-FPT-A");
    assert.equal(Object.hasOwn(view.campus, "projectedStudentCount"), false);
    assert.equal(view.campus.representativeEmail, "admin@example.test");
    assert.ok(view.agreement.vi.length && view.agreement.en.length);
    assert.equal(view.status, "pending");
  }
  await request(`${scope}/manager`, { actor: root, method: "PUT", body: { managerId: manager }, status: 409 });
  await request(`${scope}/invitations`, { actor: root, method: "POST", status: 403 });
  const resend = () => request(`${scope}/deployment-verification`, { actor: root, method: "POST" });
  await request(`${scope}/deployment-verification`, { actor: manager, method: "POST", status: 403 });
  await pool.query(`UPDATE campus_verifications SET expires_at = now() - interval '1 second' WHERE school_id = $1`, [campus.id]);
  await preview(initialToken, 410, undefined, "VERIFICATION_EXPIRED");
  await resend();
  const revokedToken = tokenFromMail();
  await resend();
  const verificationToken = tokenFromMail();
  await preview(revokedToken, 410, undefined, "VERIFICATION_REVOKED");
  const view = await preview(verificationToken);
  const confirm = (token, overrides = {}, status = 200, actor) => request("/public/campus-verification/confirm", {
    actor, method: "POST", status, body: {
      token, agreementVersion: view.agreement.version, detailsConfirmed: true, deploymentAccepted: true, ...overrides,
    },
  });
  await confirm(revokedToken, {}, 410);
  await confirm(verificationToken, { deploymentAccepted: false }, 400);
  await confirm(verificationToken, { agreementVersion: "other-version" }, 400);
  const { rows: usersBefore } = await pool.query("SELECT id, role, password_hash FROM users ORDER BY id");
  const confirmationEmailPath = `${scope}/deployment-verification/confirmation-email`;
  await request(confirmationEmailPath, { actor: root, method: "POST", status: 409 });
  const emailsBeforeConfirmation = emails.length;
  const confirmations = await Promise.all([confirm(verificationToken), confirm(verificationToken, {}, 200, root)]);
  assert.equal(confirmations[0].status, "confirmed");
  assert.deepEqual(confirmations[0], confirmations[1]);
  assert.equal(emails.length, emailsBeforeConfirmation + 1);
  const confirmationEmail = emails.at(-1);
  assert.equal(confirmationEmail.to, "admin@example.test");
  assert.match(confirmationEmail.subject, /Đã xác nhận cơ sở/);
  assert.match(confirmationEmail.message, /đăng nhập/);
  assert.ok(confirmationEmail.message.includes(view.agreement.version));
  const autoInviteToken = confirmationEmail.message.match(/\/onboarding\?token=([a-f0-9]{64})/)[1];
  assert.notEqual(autoInviteToken, verificationToken);
  assert.equal((await request(`/public/campus-invitations?token=${autoInviteToken}`)).accountExists, true);
  await request(confirmationEmailPath, { actor: manager, method: "POST", status: 403 });
  await confirm(verificationToken);
  assert.equal(emails.length, emailsBeforeConfirmation + 1);
  const repeatedEmail = await request(confirmationEmailPath, { actor: root, method: "POST" });
  assert.equal(repeatedEmail.emailSent, true);
  assert.equal(repeatedEmail.recipientEmail, "admin@example.test");
  await request(`/public/campus-invitations?token=${autoInviteToken}`, { status: 400 });
  assert.equal(emails.length, emailsBeforeConfirmation + 2);
  rejectConfirmationEmail = true;
  assert.equal((await confirm(unrelatedToken)).status, "confirmed");
  assert.equal((await request(`/platform/schools/${unrelated.id}/deployment-verification/confirmation-email`,
    { actor: root, method: "POST" })).emailSent, false);
  rejectConfirmationEmail = false;
  assert.equal((await preview(verificationToken)).status, "confirmed");
  assert.equal((await preview(unrelatedToken)).status, "confirmed");
  await request(`${scope}/deployment-verification`, { actor: root, method: "POST", status: 409 });
  assert.deepEqual((await pool.query("SELECT id, role, password_hash FROM users ORDER BY id")).rows, usersBefore);
  const { rows: [verificationState] } = await pool.query(
    `SELECT status, campus_initialized_at,
       (SELECT count(*)::int FROM school_memberships WHERE school_id = schools.id) AS memberships,
       (SELECT count(*)::int FROM school_invitations WHERE school_id = schools.id AND status = 'pending') AS invitations,
       (SELECT count(*)::int FROM school_subscriptions WHERE school_id = schools.id) AS subscriptions,
       (SELECT count(*)::int FROM notifications WHERE related_entity_id = schools.id
          AND related_entity_type = 'campus_verification' AND user_id = $2) AS notices
     FROM schools WHERE id = $1`, [campus.id, root]
  );
  assert.deepEqual(verificationState, { status: "pending_setup", campus_initialized_at: null, memberships: 0, invitations: 1, subscriptions: 0, notices: 1 });
  const { rows: auditEvents } = await pool.query(
    `SELECT actor_id, actor_role, metadata->>'agreementVersion' AS version
     FROM platform_audit_logs WHERE action = 'CAMPUS_DEPLOYMENT_CONFIRMED' AND target_id = $1`, [campus.id]
  );
  assert.deepEqual(auditEvents, [{ actor_id: null, actor_role: "campus_representative", version: view.agreement.version }]);
  const recovered = await request(`/platform/schools/${unrelated.id}/deployment-verification/confirmation-email`, {
    actor: root, method: "POST",
  });
  assert.equal(recovered.emailSent, true);
  const newAccountToken = emails.at(-1).message.match(/\/onboarding\?token=([a-f0-9]{64})/)[1];
  await request("/public/campus-invitations", {
    method: "POST", status: 201, body: { token: newAccountToken, fullName: "New School Admin" },
  });
  const { rows: [newCampusAdmin] } = await pool.query(
    `SELECT u.email, sm.role FROM public.school_memberships sm
     JOIN public.users u ON u.id = sm.user_id WHERE sm.school_id = $1`, [unrelated.id]
  );
  assert.deepEqual(newCampusAdmin, { email: "representative@example.test", role: "school_admin" });
  const initialization = {
    planId: "basic", address: "Test address", contactEmail: "contact@example.test", adminEmail: "admin@example.test",
  };
  await request(`${scope}/initialize`, { actor: manager, method: "POST", body: initialization, status: 404 });
  await request(`${scope}/manager`, { actor: root, method: "PUT", body: { managerId: manager } });
  const { rows: [assignmentNotice] } = await pool.query(
    "SELECT notification_scope, school_id FROM notifications WHERE user_id = $1 AND related_entity_type = 'campus_assignment'",
    [manager]
  );
  assert.deepEqual(assignmentNotice, { notification_scope: "platform", school_id: null });
  assert.deepEqual((await request("/platform/schools", { actor: manager })).items.map((item) => item.id), [campus.id]);
  assert.equal((await request("/platform/overview", { actor: manager })).total_schools, 1);
  await request(`${scope}/initialize`, { actor: manager, method: "POST", body: { ...initialization, adminEmail: "unrelated@example.test" }, status: 400 });
  const proposalWithoutSetup = await request(`${scope}/proposal`, { actor: manager, method: "PATCH", body: { planId: "basic" } });
  assert.equal(proposalWithoutSetup.campus_initialized_at, null);
  for (const actor of [root, manager]) {
    const filtered = await request("/platform/schools?search=TEST-FPT-A&status=pending_setup&limit=1", { actor });
    assert.equal(filtered.pagination.total, 1);
    assert.equal(filtered.items[0].id, campus.id);
    assert.equal(filtered.items[0].proposed_plan_name, "Gói Cơ Bản (Basic)");
    assert.equal(filtered.items[0].manager_active, true);
    assert.equal(filtered.items[0].deployment_verification_status, "confirmed");
  }
  await request("/platform/schools?limit=-1", { actor: manager, status: 400 });
  const outOfScope = await request(`/platform/schools?search=TEST-FPT-B&managerId=${replacement}`, { actor: manager });
  assert.equal(outOfScope.pagination.total, 0);
  await request(`${scope}/contact`, { actor: manager, method: "PATCH", body: initialization });
  const { rows: [campusWithoutSetup] } = await pool.query("SELECT campus_initialized_at FROM schools WHERE id = $1", [campus.id]);
  assert.equal(campusWithoutSetup.campus_initialized_at, null);
  await request(`${scope}/lock`, { actor: manager, method: "POST", status: 403 });
  await request(`${scope}/invitations`, { actor: manager, method: "POST", body: { email: "unrelated@example.test" }, status: 400 });
  const invite = await request(`${scope}/invitations`, { actor: manager, method: "POST", status: 201 });
  assert.equal(invite.emailSent, true);
  assert.equal(invite.rawToken, undefined);
  const token = emails.at(-1).message.match(/token=([a-f0-9]{64})/)[1];
  await request(`/public/campus-invitations?token=${initialToken}`, { status: 404 });
  await request(`/public/campus-invitations?token=${verificationToken}`, { status: 404 });
  await preview(token, 404);
  assert.equal((await request(`/public/campus-invitations?token=${token}`)).accountExists, true);
  await request("/schools/invitations/accept", { actor: replacement, method: "POST", body: { token }, status: 403 });
  await request("/schools/invitations/accept", { actor: schoolAdmin, method: "POST", body: { token } });
  await request("/schools/invitations/accept", { actor: schoolAdmin, method: "POST", body: { token }, status: 400 });
  await request(confirmationEmailPath, { actor: root, method: "POST" });
  assert.match(emails.at(-1).message, /\/login/);
  assert.doesNotMatch(emails.at(-1).message, /onboarding\?token=/);
  await request("/test/academic", { actor: schoolAdmin, school: "invalid", status: 400 });
  await request("/test/academic", { actor: schoolAdmin, status: 400 });
  await request("/test/academic", { actor: schoolAdmin, school: legacy.id, status: 204 });
  await request("/test/academic", { actor: schoolAdmin, school: campus.id, status: 403 });
  await request("/notifications", { actor: schoolAdmin, school: campus.id });
  await request("/notifications", { actor: schoolAdmin, school: unrelated.id, status: 403 });
  await request("/schools/settings", { actor: schoolAdmin, school: unrelated.id, status: 403 });
  await request("/schools/setup", {
    actor: schoolAdmin, school: campus.id, method: "PUT",
    body: { name: "Unauthorized rename", address: initialization.address, contact_email: initialization.contactEmail },
  });

  const termsPath = "/platform/plans/basic/terms";
  const terms = await request(termsPath, { actor: root, method: "POST", body: { content: "Initial terms" }, status: 201 });
  const reviewed = {
    plan_id: "basic", billing_cycle: "monthly", terms_id: terms.id, accepted: true,
    reviewed_price: 10000, reviewed_student_limit: 500,
  };
  const checkout = (body, status) => request("/schools/billing/checkout", {
    actor: schoolAdmin, school: campus.id, method: "POST", body, status,
  });
  await checkout({ ...reviewed, reviewed_price: 1 }, 409);
  await pool.query("UPDATE subscription_plans SET student_limit = 499 WHERE id = 'basic'");
  await checkout(reviewed, 409); // The displayed limit changed before checkout.
  await pool.query("UPDATE subscription_plans SET student_limit = 500 WHERE id = 'basic'");
  await request(`${scope}/proposal`, { actor: manager, method: "PATCH", body: { planId: "standard" } });
  const order = await checkout(reviewed, 201);
  assert.equal(order.actionType, "activation");
  const activationReturn = new URL(signedOrders.get(order.orderCode).returnUrl);
  const activationCancel = new URL(signedOrders.get(order.orderCode).cancelUrl);
  assert.equal(activationReturn.pathname, "/admin/school-setup");
  assert.equal(activationReturn.searchParams.get("step"), "plan");
  assert.equal(activationReturn.searchParams.get("schoolId"), campus.id);
  assert.equal(activationReturn.searchParams.get("orderCode"), String(order.orderCode));
  assert.equal(activationReturn.searchParams.get("payment"), "return");
  assert.equal(activationCancel.searchParams.get("payment"), "cancelled");
  await checkout(reviewed, 409);
  const changedTerms = await request(termsPath, { actor: root, method: "POST", body: { content: "New terms" }, status: 201 });
  assert.equal(changedTerms.version, 2);
  await pool.query("UPDATE subscription_plans SET student_limit = 600 WHERE id = 'basic'");
  const event = {
    orderCode: order.orderCode, paymentLinkId: order.paymentLinkId, code: "00", amount: order.amount,
    description: "Test campus", accountNumber: "0000000000", reference: "LOCAL-TEST",
    transactionDateTime: "2026-12-12 08:00:00", currency: "VND", desc: "Success",
  };
  const webhook = (data, status = 200, useWrongKey = false) => {
    const signingData = Object.keys(data).sort().map((key) => `${key}=${data[key]}`).join("&");
    const signature = createHmac("sha256", useWrongKey ? "wrong-key" : checksumKey).update(signingData).digest("hex");
    return request("/payments/payos/webhook", {
      method: "POST", body: { code: "00", desc: "success", success: true, data, signature }, status,
    });
  };
  await webhook(event, 400, true);
  await webhook({ ...event, amount: 1 }, 400);
  await Promise.all([webhook(event), webhook(event)]);
  const activationNotices = await pool.query("SELECT user_id, notification_scope, school_id FROM notifications WHERE title = 'Cơ sở đã kích hoạt gói EDUX'");
  assert.deepEqual(activationNotices.rows, [{ user_id: manager, notification_scope: "platform", school_id: null }]);
  assert.equal(emails.filter((email) => email.to === "admin@example.test" && email.subject.includes("đã hoạt động")).length, 1);
  await request("/test/academic", { actor: schoolAdmin, school: campus.id, status: 204 });
  const billing = await request("/schools/billing/plans", { actor: schoolAdmin, school: campus.id });
  assert.equal(billing.usage.terms_version, 1);
  assert.equal(billing.usage.student_limit, 500);
  const campusList = await request("/platform/schools?status=active", { actor: manager });
  assert.equal(campusList.items[0].latest_payment_status, "success");
  assert.equal(Number(campusList.items[0].latest_payment_amount), order.amount);
  assert.equal(campusList.items[0].student_limit, 500);
  const historyCount = await pool.query("SELECT count(*)::int AS count FROM subscription_history WHERE school_id = $1", [campus.id]);
  assert.equal(historyCount.rows[0].count, 1);
  assert.equal((await request("/schools/settings", { actor: schoolAdmin, school: campus.id })).name, campus.name);
  await checkout(reviewed, 409);
  await request("/platform/notifications/broadcast", {
    actor: manager, method: "POST", body: { schoolId: unrelated.id, target: "school_admin", title: "Update", message: "Campus update" },
    status: 404,
  });
  await request("/platform/notifications/broadcast", {
    actor: manager, method: "POST", body: { schoolId: campus.id, target: "school_admin", title: "Update", message: "Campus update" },
  });
  await request(`/platform/subscriptions/${billing.usage.subscription_id}/remind`, { actor: manager, method: "POST" });

  await request(`${scope}/manager`, { actor: root, method: "PUT", body: { managerId: replacement } });
  assert.equal((await request("/platform/transactions", { actor: manager })).items.length, 0);
  assert.equal(Number((await request("/platform/overview", { actor: manager })).total_revenue), 0);
  assert.equal((await request("/platform/subscriptions", { actor: manager })).items.length, 0);
  assert.equal((await request("/platform/refunds", { actor: manager })).items.length, 0);
  assert.equal((await request("/platform/transactions", { actor: replacement })).items.length, 1);
  await request(`${scope}/proposal`, { actor: manager, method: "PATCH", body: { planId: "standard" }, status: 404 });
  await request(`${scope}/contact`, { actor: manager, method: "PATCH", body: initialization, status: 404 });
  await request(`/platform/subscriptions/${billing.usage.subscription_id}/remind`, { actor: manager, method: "POST", status: 404 });
  const history = await request(`${scope}/assignments`, { actor: root });
  assert.equal(history.length, 2);
  assert.ok(history[1].ended_at);

  const support = await request("/schools/support", {
    actor: schoolAdmin, school: campus.id, method: "POST", status: 201,
    body: { category: "plan_upgrade", message: "Billing question" },
  });
  assert.equal(support.managerNotified, true);
  const supportNotices = await pool.query(
    "SELECT user_id, notification_scope, school_id FROM notifications WHERE related_entity_id = $1 AND related_entity_type = 'campus_support_request'", [support.id]
  );
  assert.deepEqual(supportNotices.rows, [{ user_id: replacement, notification_scope: "platform", school_id: null }]);
  await request(`${scope}/support`, { actor: manager, status: 404 });
  await request(`${scope}/support/${support.id}`, {
    actor: replacement, method: "PATCH", body: { status: "resolved", resolution: "Checked" },
  });
  assert.equal((await request("/schools/support", { actor: schoolAdmin, school: campus.id }))[0].status, "resolved");
  const replyNotices = await pool.query(
    "SELECT user_id, notification_scope, school_id FROM notifications WHERE related_entity_id = $1 AND related_entity_type = 'campus_support_reply'", [support.id]
  );
  assert.deepEqual(replyNotices.rows, [{ user_id: schoolAdmin, notification_scope: "school", school_id: campus.id }]);

  const renewal = await checkout({ ...reviewed, terms_id: changedTerms.id, reviewed_student_limit: 600 }, 201);
  assert.equal(renewal.actionType, "renewal");
  await request(`${scope}/suspend`, { actor: root, method: "POST", body: { reason: "Review" } });
  await webhook({ ...event, orderCode: renewal.orderCode, paymentLinkId: renewal.paymentLinkId });
  const schoolStatus = await pool.query("SELECT status FROM schools WHERE id = $1", [campus.id]);
  assert.equal(schoolStatus.rows[0].status, "suspended");
  await request("/test/academic", { actor: schoolAdmin, school: campus.id, status: 403 });
  const renewed = (await request("/schools/billing/plans", { actor: schoolAdmin, school: campus.id })).usage;
  assert.equal(renewed.subscription_id, billing.usage.subscription_id);
  assert.ok(new Date(renewed.subscription_end) > new Date(billing.usage.subscription_end));
  await request(`${scope}/restore`, { actor: root, method: "POST" });
  const standard = await request("/platform/plans/standard/terms", {
    actor: root, method: "POST", status: 201, body: { content: "Upgrade terms" },
  });
  const upgrade = await checkout({
    ...reviewed, terms_id: standard.id, plan_id: "standard", reviewed_student_limit: 2000, reviewed_price: 20000,
  }, 201);
  assert.equal(upgrade.actionType, "upgrade");
  const upgradeReturn = new URL(signedOrders.get(upgrade.orderCode).returnUrl);
  assert.equal(upgradeReturn.pathname, "/admin/profile");
  assert.equal(upgradeReturn.searchParams.get("schoolId"), campus.id);
  Object.assign(signedOrders.get(upgrade.orderCode), { status: "PAID", amountPaid: 20000 });
  const status = await request(`/schools/billing/status/${upgrade.orderCode}`, { actor: schoolAdmin, school: campus.id });
  assert.equal(status.transaction.status, "success");
  assert.equal(status.usage.student_limit, 2000);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM school_subscriptions WHERE school_id = $1 AND status = 'active'", [campus.id])).rows[0].count, 1);
  const upgradeNotices = await pool.query("SELECT user_id FROM notifications WHERE title = 'Cơ sở đã nâng cấp gói EDUX'");
  assert.deepEqual(upgradeNotices.rows, [{ user_id: replacement }]);
  const newCampus = `/platform/schools/${unrelated.id}`;
  assert.equal((await confirm(unrelatedToken, {}, 200, manager)).status, "confirmed");
  await request(`${newCampus}/manager`, { actor: root, method: "PUT", body: { managerId: replacement } });
  const deployment = await request(`${newCampus}/initialize`, {
    actor: replacement, method: "POST", body: { ...initialization, adminEmail: "representative@example.test" },
  });
  assert.equal(deployment.onboarding_admin_email, "representative@example.test");
  await request(`${newCampus}/invitations`, { actor: replacement, method: "POST", status: 409 });
  await pool.query("UPDATE platform_admins SET is_active = false WHERE user_id = $1", [replacement]);
  await request("/platform/overview", { actor: replacement, status: 403 });

  // A link that existed before cutover can still settle and activate its recipient.
  const { rows: [oldSchool] } = await pool.query(
    `INSERT INTO schools (code, slug, name, status, provisioning_source)
     VALUES ('LEGACY-ISSUED', 'legacy-issued', 'Legacy Issued', 'pending_setup', 'self_registered') RETURNING id`
  );
  const { rows: [oldPayment] } = await pool.query(
    `INSERT INTO payment_transactions (school_id, plan_id, amount, payment_method, order_reference, transaction_reference)
     VALUES ($1, 'basic', 10000, 'payos', '71349', 'old-payment-link') RETURNING id`, [oldSchool.id]
  );
  await pool.query(
    `INSERT INTO school_registrations (school_id, admin_email, plan_id, billing_cycle, price_snapshot,
       payment_transaction_id, status, terms_version, terms_accepted_at, tracking_token_hash, email_verified_at)
     VALUES ($1, 'legacy-recipient@example.test', 'basic', 'monthly', 10000, $2,
       'pending_payment', 'old-terms', now(), 'legacy-fixture', now())`, [oldSchool.id, oldPayment.id]
  );
  await webhook({ ...event, orderCode: 71349, paymentLinkId: "old-payment-link" });
  const { rows: [oldRegistration] } = await pool.query(
    "SELECT status, provisioning_status FROM school_registrations WHERE school_id = $1", [oldSchool.id]
  );
  assert.deepEqual(oldRegistration, { status: "paid", provisioning_status: "activation_pending" });
  const { setTimeout } = require("node:timers/promises");
  let activationEmail;
  for (let attempt = 0; attempt < 20 && !activationEmail; attempt += 1) {
    activationEmail = emails.find((email) => email.to === "legacy-recipient@example.test");
    if (!activationEmail) await setTimeout(20);
  }
  assert.ok(activationEmail);
  const activationToken = new URL(activationEmail.message.match(/https?:\/\/[^\s]+\/activate-school-admin\?token=[^\s]+/)[0]).searchParams.get("token");
  await request("/public/school-admin-activation", {
    method: "POST", body: { token: activationToken, password: "legacy-test-only-password" },
  });
  assert.equal((await pool.query(
    "SELECT must_change_password FROM users WHERE email = 'legacy-recipient@example.test'"
  )).rows[0].must_change_password, false);
});
