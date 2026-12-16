"use strict";

require("dotenv").config();
const bcrypt = require("bcryptjs");
const { randomBytes } = require("crypto");
const { PayOS } = require("@payos/node");
const { pool, withTransaction } = require("../../config/db.config");
const { audit, failure, notifyCampusManager } = require("../platform/campus.service");
const { getSchoolSubscriptionUsage } = require("../schools/schoolSubscription.helper");
const { emitCreatedNotifications } = require("../notifications/notifications.realtime");
const EmailService = require("../../config/email.config");
const { issueActivationToken } = require("../public-registration/registrationEmail.service");

// Initialise PayOS client
const payosClient = new PayOS({
  clientId: process.env.PAYOS_CLIENT_ID,
  apiKey: process.env.PAYOS_API_KEY,
  checksumKey: process.env.PAYOS_CHECKSUM_KEY,
});

/**
 * Clean description string for PayOS (max 25 characters, alphanumeric and spaces only)
 */
function sanitizeDescription(desc) {
  return (desc || "EDUX SCH")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 25);
}

/**
 * Provisions a school, its active subscription, and school admin user upon successful payment.
 */
async function provisionSchoolFromRegistration(registrationId, externalClient = null) {
  const execute = async (client) => {
    const { rows } = await client.query(
      `SELECT sr.*, s.name AS school_name, s.code AS school_code
       FROM public.school_registrations sr
       JOIN public.schools s ON s.id = sr.school_id
       WHERE sr.id = $1
       FOR UPDATE OF sr, s`,
      [registrationId]
    );

    if (!rows[0]) throw new Error("REGISTRATION_NOT_FOUND");
    const reg = rows[0];

    // Check if already fully provisioned
    if (reg.admin_user_id && reg.provisioning_status === "completed") {
      return { alreadyProvisioned: true, userId: reg.admin_user_id };
    }

    // 1. Create or ensure active subscription
    const { rows: existingSub } = await client.query(
      `SELECT id FROM public.school_subscriptions WHERE school_id = $1 AND status = 'active' LIMIT 1`,
      [reg.school_id]
    );

    let subscriptionId = existingSub[0]?.id;
    if (!subscriptionId) {
      const interval = reg.billing_cycle === "yearly" ? "1 year" : "1 month";
      const { rows: subRows } = await client.query(
        `INSERT INTO public.school_subscriptions (
           school_id, plan_id, billing_cycle, price_snapshot, status, start_date, end_date
         ) VALUES (
           $1, $2, $3, $4, 'active', NOW(), NOW() + ($5::text)::interval
         ) RETURNING id`,
        [reg.school_id, reg.plan_id, reg.billing_cycle, reg.price_snapshot, interval]
      );
      subscriptionId = subRows[0].id;
    }

    // 2. Find or create admin user
    let adminUserId = reg.admin_user_id;
    let isNewUser = false;

    if (!adminUserId) {
      const { rows: userRows } = await client.query(
        `SELECT id, role, must_change_password FROM public.users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
        [reg.admin_email]
      );

      if (userRows[0]) {
        // Existing user (multi-tenant administrator like admin@art-ai.edu.vn)
        adminUserId = userRows[0].id;
        isNewUser = false;
        // Keep their existing password intact!
      } else {
        // A previously issued order may still reach settlement after the cutover.
        isNewUser = true;
        const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 12);
        const username = `admin-${randomBytes(8).toString("hex")}`;
        const { rows: newUserRows } = await client.query(
          `INSERT INTO public.users (email, username, password_hash, role, is_active, must_change_password)
           VALUES ($1, $2, $3, 'admin', TRUE, TRUE)
           RETURNING id`,
          [reg.admin_email.toLowerCase(), username, passwordHash]
        );
        adminUserId = newUserRows[0].id;

        await client.query(
          `INSERT INTO public.user_profiles (user_id, full_name)
           VALUES ($1, $2)
           ON CONFLICT (user_id) DO NOTHING`,
          [adminUserId, `${reg.school_name} Admin`]
        );
      }
    }

    // 3. Assign school membership as school_admin
    await client.query(
      `INSERT INTO public.school_memberships (school_id, user_id, role, status)
       VALUES ($1, $2, 'school_admin', 'active')
       ON CONFLICT (school_id, user_id)
       DO UPDATE SET role = 'school_admin', status = 'active', updated_at = NOW()`,
      [reg.school_id, adminUserId]
    );

    // 4. Update school status to active
    await client.query(
      `UPDATE public.schools SET status = 'active', updated_at = NOW()
       WHERE id = $1 AND status IN ('new', 'pending_setup') AND NOT requires_service_activation`,
      [reg.school_id]
    );

    // 5. Update payment transaction
    if (reg.payment_transaction_id) {
      await client.query(
        `UPDATE public.payment_transactions
         SET subscription_id = $1, status = 'success', paid_at = COALESCE(paid_at, NOW()), updated_at = NOW()
         WHERE id = $2`,
        [subscriptionId, reg.payment_transaction_id]
      );
    }

    // 6. Update registration record
    await client.query(
      `UPDATE public.school_registrations
       SET status = 'paid',
           admin_user_id = $2,
           provisioning_status = $3,
           updated_at = NOW()
       WHERE id = $1`,
      [reg.id, adminUserId, isNewUser ? "activation_pending" : "completed"]
    );

    return {
      success: true,
      registrationId: reg.id,
      adminUserId,
      schoolName: reg.school_name,
      adminEmail: reg.admin_email,
      schoolCode: reg.school_code,
      planId: reg.plan_id,
      billingCycle: reg.billing_cycle,
      price: reg.price_snapshot,
      isNewUser,
    };
  };

  return externalClient ? execute(externalClient) : withTransaction(execute);
}

async function notifyLegacyRegistration(result) {
  try {
    if (result.isNewUser) {
      await issueActivationToken({ registrationId: result.registrationId, isSystem: true });
    } else {
      const loginUrl = `${process.env.CLIENT_URL || "http://localhost:5173"}/login`;
      await EmailService.sendEmail({
        to: result.adminEmail,
        subject: `[EDUX] Xác nhận thanh toán cho ${result.schoolName}`,
        message: `PayOS đã xác nhận đơn đã phát hành cho ${result.schoolName} (${result.schoolCode}). Đăng nhập bằng tài khoản hiện tại để chọn cơ sở.\n${loginUrl}`,
      });
    }
  } catch (error) {
    console.warn("[PayOS] Legacy activation email could not be sent:", error.code || error.name);
  }
}

/**
 * Create a PayOS order tied to an existing campus and its accepted offer.
 */
async function createCheckoutForSchoolSubscription({
  schoolId, userId, planId, billingCycle, termsId, accepted, reviewedPrice, reviewedStudentLimit,
}) {
  if (!planId || !["monthly", "yearly"].includes(billingCycle) || accepted !== true ||
      !Number.isSafeInteger(reviewedPrice) ||
      !(reviewedStudentLimit === null || Number.isSafeInteger(reviewedStudentLimit))) {
    throw failure(400, "Review and accept the current terms for the selected plan");
  }

  const order = await withTransaction(async (client) => {
    const { rows: schools } = await client.query(
      "SELECT * FROM public.schools WHERE id = $1 AND deleted_at IS NULL FOR UPDATE", [schoolId]
    );
    const school = schools[0];
    if (!school || !["active", "pending_setup", "suspended"].includes(school.status)) {
      throw failure(409, "Campus billing is unavailable");
    }
    if (school.requires_service_activation && !school.setup_completed) {
      throw failure(409, "Complete the campus profile before payment");
    }
    const membership = await client.query(
      `SELECT 1 FROM public.school_memberships WHERE school_id = $1 AND user_id = $2
       AND role = 'school_admin' AND status = 'active'`, [schoolId, userId]
    );
    if (!membership.rowCount) throw failure(403, "School administrator access required");

    const { rows: plans } = await client.query(
      "SELECT * FROM public.subscription_plans WHERE id = $1 AND is_active FOR SHARE", [planId]
    );
    const plan = plans[0];
    if (!plan) throw failure(404, "The service plan is unavailable");

    const { rows: versions } = await client.query(
      "SELECT id, version FROM public.plan_terms WHERE plan_id = $1 ORDER BY version DESC LIMIT 1", [planId]
    );
    const terms = versions[0];
    const amount = Math.round(Number(billingCycle === "yearly" ? plan.price_yearly : plan.price_monthly));
    if (!terms || terms.id !== termsId || amount !== reviewedPrice || plan.student_limit !== reviewedStudentLimit) {
      throw failure(409, "The price, quota or terms changed. Reload and review the current offer.");
    }
    if (amount <= 0) throw failure(400, "This billing cycle is unavailable");
    const usage = await getSchoolSubscriptionUsage(client, schoolId);
    const firstActivation = school.requires_service_activation && !usage.subscription_id;
    if (firstActivation && !school.projected_student_count && school.proposed_plan_id !== planId) {
      throw failure(409, "The first payment must use the plan proposed for this campus");
    }
    const minimumStudents = Math.max(usage.active_students, school.projected_student_count || 0);
    if (plan.student_limit !== null && minimumStudents > plan.student_limit) {
      throw failure(409, "The selected plan cannot accommodate the current students");
    }
    if (usage.subscription_status === "active" && !usage.is_expired && usage.plan_id !== planId &&
        (plan.student_limit ?? Infinity) <= (usage.student_limit ?? Infinity)) {
      throw failure(409, "Select a plan with a higher student limit to upgrade an active subscription");
    }

    const pendingOrder = await client.query(
      `SELECT 1 FROM public.payment_transactions WHERE school_id = $1 AND payment_method = 'payos'
       AND status = 'pending' AND expires_at > now() AND action_type IN ('activation', 'renewal', 'upgrade')`, [schoolId]
    );
    if (pendingOrder.rowCount) throw failure(409, "A payment is already pending. Check its status before creating another.");

    const actionType = firstActivation ? "activation" : usage.plan_id === planId ? "renewal" : "upgrade";
    const duration = billingCycle === "yearly" ? 12 : 1;
    const { rows: acceptances } = await client.query(
      `INSERT INTO public.service_terms_acceptances
         (school_id, user_id, plan_id, terms_id, billing_cycle, price_snapshot, student_limit_snapshot, duration_months)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [schoolId, userId, planId, terms.id, billingCycle, amount, plan.student_limit, duration]
    );
    const acceptanceId = acceptances[0].id;
    const { rows: codes } = await client.query("SELECT nextval('public.campus_payos_order_code') AS code");
    const orderCode = Number(codes[0].code);
    const expiredAt = Math.floor(Date.now() / 1000) + 15 * 60;
    await client.query(
      `INSERT INTO public.payment_transactions
         (school_id, subscription_id, plan_id, amount, payment_method, status, order_reference,
          billing_cycle, action_type, requested_by, expires_at, terms_acceptance_id)
       VALUES ($1, $2, $3, $4, 'payos', 'pending', $5, $6, $7, $8, to_timestamp($9), $10)`,
      [schoolId, usage.subscription_id, planId, amount, String(orderCode), billingCycle, actionType, userId, expiredAt, acceptanceId]
    );
    await audit(client, { actorId: userId, actorRole: "school_admin" }, "TERMS_ACCEPTED", "school", schoolId,
      { planId, termsVersion: terms.version, acceptanceId, orderCode });
    await audit(client, { actorId: userId, actorRole: "school_admin" }, "SUBSCRIPTION_PAYMENT_CREATED", "school", schoolId,
      { orderCode, actionType });
    const description = sanitizeDescription(`${actionType === "renewal" ? "RNW" : "EDUX"} ${school.code}`);
    return { orderCode, amount, description, expiredAt, actionType, planId, planName: plan.name, billingCycle };
  });

  const clientUrl = (process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "");
  const returnPath = order.actionType === "activation" ? "/admin/school-setup" : "/admin/profile";
  const returnParams = new URLSearchParams({ orderCode: String(order.orderCode), schoolId });
  if (order.actionType === "activation") returnParams.set("step", "plan");
  const checkout = await payosClient.paymentRequests.create({
    orderCode: order.orderCode,
    amount: order.amount,
    description: order.description,
    expiredAt: order.expiredAt,
    returnUrl: `${clientUrl}${returnPath}?${new URLSearchParams([...returnParams, ["payment", "return"]])}`,
    cancelUrl: `${clientUrl}${returnPath}?${new URLSearchParams([...returnParams, ["payment", "cancelled"]])}`,
  });
  await pool.query(
    `UPDATE public.payment_transactions SET transaction_reference = $2
     WHERE order_reference = $1 AND (transaction_reference IS NULL OR transaction_reference = $2)`,
    [String(order.orderCode), checkout.paymentLinkId]
  );
  return { ...order, checkoutUrl: checkout.checkoutUrl, qrCode: checkout.qrCode, paymentLinkId: checkout.paymentLinkId };
}

/**
 * Applies a paid upgrade or renewal transaction atomically to school_subscriptions.
 */
async function applySchoolSubscriptionPayment(paymentId, externalClient = null) {
  const execute = async (client) => {
    const { rows: payRows } = await client.query(
      `SELECT pt.*, sp.name AS plan_name,
              CASE WHEN pt.terms_acceptance_id IS NOT NULL THEN a.student_limit_snapshot
                   ELSE sp.student_limit END AS student_limit, a.duration_months
       FROM public.payment_transactions pt
       JOIN public.subscription_plans sp ON sp.id = pt.plan_id
       LEFT JOIN public.service_terms_acceptances a ON a.id = pt.terms_acceptance_id
       WHERE pt.id = $1
       FOR UPDATE OF pt`,
      [paymentId]
    );
    const payment = payRows[0];
    if (!payment) throw new Error("PAYMENT_TRANSACTION_NOT_FOUND");
    if (["success", "refunded"].includes(payment.status)) {
      return { alreadyApplied: true, subscriptionId: payment.subscription_id };
    }

    // Lock the school row
    await client.query(`SELECT id FROM public.schools WHERE id = $1 FOR UPDATE`, [payment.school_id]);

    const cycle = payment.billing_cycle === "yearly" ? "yearly" : "monthly";
    const duration = payment.duration_months || (cycle === "yearly" ? 12 : 1);

    const { rows: activeSubs } = await client.query(
      `SELECT * FROM public.school_subscriptions WHERE school_id = $1 AND status = 'active' LIMIT 1 FOR UPDATE`,
      [payment.school_id]
    );
    const currentSub = activeSubs[0] || null;
    const isRenewal = Boolean(
      currentSub &&
      currentSub.plan_id === payment.plan_id &&
      payment.action_type === "renewal"
    );

    let subscriptionId;
    let historyAction;
    let previousEndDate = currentSub?.end_date || null;
    let newEndDate;

    if (isRenewal) {
      const { rows: renewedRows } = await client.query(
        `UPDATE public.school_subscriptions
         SET billing_cycle = $2,
             price_snapshot = $3,
             start_date = COALESCE(start_date, NOW()),
             end_date = GREATEST(COALESCE(end_date, NOW()), NOW()) + make_interval(months => $4),
             student_limit_snapshot = CASE WHEN $5::uuid IS NOT NULL THEN $6 ELSE student_limit_snapshot END,
             terms_acceptance_id = COALESCE($5, terms_acceptance_id),
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, end_date`,
        [currentSub.id, cycle, payment.amount, duration, payment.terms_acceptance_id, payment.student_limit]
      );
      subscriptionId = renewedRows[0].id;
      newEndDate = renewedRows[0].end_date;
      historyAction = "renewed";
    } else {
      if (currentSub) {
        await client.query(
          `UPDATE public.school_subscriptions SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
          [currentSub.id]
        );
      }

      const { rows: insertedRows } = await client.query(
        `INSERT INTO public.school_subscriptions (
           school_id, plan_id, billing_cycle, price_snapshot, status, start_date, end_date,
           terms_acceptance_id, student_limit_snapshot
         ) VALUES (
           $1, $2, $3, $4, 'active', NOW(), NOW() + make_interval(months => $5), $6, $7
         ) RETURNING id, end_date`,
        [payment.school_id, payment.plan_id, cycle, payment.amount, duration, payment.terms_acceptance_id, payment.student_limit]
      );
      subscriptionId = insertedRows[0].id;
      newEndDate = insertedRows[0].end_date;
      historyAction = currentSub ? "upgraded" : "activated";
    }

    // Administrative restrictions can only be lifted by the Superadmin.
    await client.query(
      `UPDATE public.schools
       SET status = 'active',
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending_setup' AND setup_completed AND $2::uuid IS NOT NULL`,
      [payment.school_id, payment.terms_acceptance_id]
    );

    await client.query(
      `INSERT INTO public.subscription_history (
         school_id, subscription_id, action, previous_end_date, new_end_date, payment_transaction_id
       ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [payment.school_id, subscriptionId, historyAction, previousEndDate, newEndDate, payment.id]
    );

    await client.query(
      `UPDATE public.payment_transactions
       SET subscription_id = $1, status = 'success', paid_at = COALESCE(paid_at, NOW()), updated_at = NOW()
       WHERE id = $2`,
      [subscriptionId, payment.id]
    );

    return {
      success: true,
      subscriptionId,
      action: historyAction,
      planId: payment.plan_id,
      planName: payment.plan_name,
      studentLimit: payment.student_limit,
      endDate: newEndDate,
    };
  };

  return externalClient ? execute(externalClient) : withTransaction(execute);
}

/**
 * Handle incoming PayOS webhook
 */
async function sendCampusActivationEmail(campus) {
  const loginUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/login`;
  try {
    await EmailService.sendEmail({
      to: campus.deployment_representative_email,
      subject: `[EDUX] Cơ sở ${campus.name} đã hoạt động`,
      message: [
        `PayOS đã xác nhận thanh toán và EDUX đã kích hoạt cơ sở ${campus.name} (${campus.code}).`,
        `Gói dịch vụ: ${campus.planName} · Hạn mức: ${Number(campus.studentLimit).toLocaleString("vi-VN")} sinh viên.`,
        `Đăng nhập bằng email School Admin: ${loginUrl}`,
        "Chọn đúng cơ sở để quản lý sinh viên, giảng viên và lớp học. Bạn có thể xem hạn dùng và giao dịch tại Hồ sơ trường.",
      ].join("\n"),
    });
  } catch (error) {
    console.warn("[PayOS] Campus activation email could not be sent:", error.code || error.name);
  }
}

async function recordVerifiedPayment({ orderCode, amount, paymentLinkId }) {
  const { notifications = [], legacyRegistration, activatedCampus, ...result } = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT pt.*, sr.id AS registration_id
       FROM public.payment_transactions pt
       LEFT JOIN public.school_registrations sr ON sr.payment_transaction_id = pt.id
       WHERE pt.order_reference = $1 AND pt.payment_method = 'payos'
       FOR UPDATE OF pt`, [String(orderCode)]
    );
    const payment = rows[0];
    if (!payment) return { success: true, message: "Transaction not found" };
    if (!paymentLinkId || (payment.transaction_reference && payment.transaction_reference !== paymentLinkId) ||
        !Number.isSafeInteger(amount) || amount !== Number(payment.amount)) {
      throw failure(400, "PayOS payment does not match the recorded order");
    }
    if (["success", "refunded"].includes(payment.status)) {
      return { success: true, message: "Already processed" };
    }

    await client.query(
      "UPDATE public.payment_transactions SET transaction_reference = $2 WHERE id = $1", [payment.id, paymentLinkId]
    );

    if (["activation", "upgrade", "renewal"].includes(payment.action_type) && !payment.registration_id) {
      const subscription = await applySchoolSubscriptionPayment(payment.id, client);
      await audit(client, { actorRole: "payment_provider" }, "SUBSCRIPTION_PAYMENT_CONFIRMED", "school", payment.school_id,
        { paymentId: payment.id, subscriptionId: subscription.subscriptionId, orderCode, action: subscription.action });
      const { rows: notifications } = await client.query(
        `INSERT INTO public.notifications (user_id, title, message, type, related_entity_type,
           related_entity_id, notification_scope, school_id)
         SELECT u.id, 'Thanh toán EDUX đã được xác nhận', $3, 'system_announcement', 'school_subscription',
           $2, 'school', sm.school_id
         FROM public.school_memberships sm JOIN public.users u ON u.id = sm.user_id AND u.is_active
         WHERE sm.school_id = $1 AND sm.role = 'school_admin' AND sm.status = 'active'
         RETURNING *`,
        [payment.school_id, subscription.subscriptionId, `PayOS đã xác nhận giao dịch ${orderCode}.`]
      );
      let activatedCampus;
      if (payment.action_type === "upgrade" || payment.action_type === "activation") {
        const { rows: [school] } = await client.query(
          "SELECT name, code, status, deployment_representative_email, deployment_verified_at FROM public.schools WHERE id = $1",
          [payment.school_id]
        );
        if (payment.action_type === "activation" && school.status === "active" &&
            school.deployment_verified_at && school.deployment_representative_email) {
          activatedCampus = { ...school, planName: subscription.planName, studentLimit: subscription.studentLimit };
        }
        const managerNotices = await notifyCampusManager(client, payment.school_id, {
          title: payment.action_type === "upgrade" ? "Cơ sở đã nâng cấp gói EDUX" : "Cơ sở đã kích hoạt gói EDUX",
          message: `${school.name} (${school.code}) · ${subscription.planName}`,
          entityType: "school_subscription", entityId: subscription.subscriptionId,
        });
        notifications.push(...managerNotices);
      }
      return { success: true, message: "Payment processed successfully", notifications, activatedCampus };
    } else if (payment.registration_id) {
      await client.query(
        `UPDATE public.payment_transactions SET status = 'success', paid_at = now(), updated_at = now()
         WHERE id = $1`, [payment.id]
      );
      const registration = await provisionSchoolFromRegistration(payment.registration_id, client);
      return { success: true, message: "Payment processed successfully", legacyRegistration: registration };
    } else {
      throw failure(409, "Unsupported PayOS order type");
    }
  });
  emitCreatedNotifications(notifications);
  if (legacyRegistration?.adminEmail) void notifyLegacyRegistration(legacyRegistration);
  if (activatedCampus) void sendCampusActivationEmail(activatedCampus);
  return result;
}

async function handleWebhook(req) {
  let data;
  try {
    data = await payosClient.webhooks.verify(req.body);
  } catch {
    throw failure(400, "Invalid PayOS webhook signature");
  }
  if (data.code !== "00" || (data.currency && data.currency !== "VND")) {
    return { success: true, message: "Payment was not confirmed" };
  }
  return recordVerifiedPayment(data);
}

async function checkPaymentStatus(orderCode) {
  const paymentInfo = await payosClient.paymentRequests.get(Number(orderCode));
  if (paymentInfo.status === "PAID") {
    if (String(paymentInfo.orderCode) !== String(orderCode) || paymentInfo.amount !== paymentInfo.amountPaid) {
      throw failure(400, "PayOS payment does not match the recorded order");
    }
    await recordVerifiedPayment({
      orderCode, amount: paymentInfo.amountPaid, paymentLinkId: paymentInfo.id,
    });
  } else if (["CANCELLED", "EXPIRED", "FAILED"].includes(paymentInfo.status)) {
    await pool.query(
      `UPDATE public.payment_transactions SET status = 'failed', updated_at = now()
       WHERE order_reference = $1 AND payment_method = 'payos' AND status = 'pending'`, [String(orderCode)]
    );
  }
  return paymentInfo;
}

module.exports = {
  createCheckoutForSchoolSubscription,
  handleWebhook,
  checkPaymentStatus,
  provisionSchoolFromRegistration,
};
