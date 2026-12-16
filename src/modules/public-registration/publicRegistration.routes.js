"use strict";

const express = require("express");
const { pool } = require("../../config/db.config");
const platformService = require("../platform/platform.service");
const campusVerification = require("../platform/campusVerification.service");
const {
  hashToken,
  issueVerificationToken,
  verifyEmail,
  getActivationDetails,
  issueActivationToken,
  completeActivation,
} = require("./registrationEmail.service");
const payosService = require("../payments/payos.service");

const router = express.Router();

function badRequest(res, message) {
  return res.status(400).json({ success: false, message });
}

router.get("/plans", async (_req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, name, description, price_monthly, price_yearly, student_limit, features
      FROM public.subscription_plans WHERE is_active = TRUE ORDER BY price_monthly ASC
    `);
    return res.json({ success: true, data: rows });
  } catch (error) { return next(error); }
});

function registrationClosed(_req, res) {
  return res.status(410).json({ success: false, code: "PRIVATE_CAMPUS_ONLY", message: "Campus onboarding requires an invitation" });
}

router.post("/registrations", registrationClosed);

router.post("/campus-verification/:action", async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const { action } = req.params;
    if (action !== "preview" && action !== "confirm") return res.sendStatus(404);
    const data = action === "preview"
      ? await campusVerification.previewVerification(req.body?.token)
      : await campusVerification.confirmVerification(req.body || {});
    return res.json({ success: true, data });
  } catch (error) { return next(error); }
});

router.get("/campus-invitations", async (req, res, next) => {
  try {
    if (typeof req.query.token !== "string" || !/^[a-f0-9]{64}$/.test(req.query.token)) {
      return badRequest(res, "Invalid invitation token");
    }
    const invitation = await platformService.verifyInvitation(req.query.token);
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: {
      schoolName: invitation.school_name, schoolCode: invitation.school_code,
      accountExists: invitation.account_exists,
    } });
  } catch (error) { return next(error); }
});

router.post("/campus-invitations", async (req, res, next) => {
  try {
    const data = await platformService.acceptInvitation({
      rawToken: req.body?.token, fullName: req.body?.fullName, password: req.body?.password,
    });
    return res.status(201).json({ success: true, data });
  } catch (error) { return next(error); }
});

router.get("/registrations/:id", async (req, res, next) => {
  const token = req.get("X-Registration-Token");
  if (!token) return res.status(401).json({ success: false, message: "Registration token is required" });
  try {
    const tokenHash = hashToken(token);
    const { rows } = await pool.query(`
      SELECT r.id, r.status, r.plan_id, r.billing_cycle, r.price_snapshot, r.created_at,
             (r.email_verified_at IS NOT NULL) AS email_verified,
             r.verification_email_status, r.activation_email_status, r.provisioning_status,
             s.name AS school_name, s.code AS school_code,
             p.status AS payment_status, p.order_reference AS payment_order_reference,
             p.expires_at AS payment_expires_at
      FROM public.school_registrations r
      JOIN public.schools s ON s.id = r.school_id
      LEFT JOIN public.payment_transactions p ON p.id = r.payment_transaction_id
      WHERE r.id = $1 AND r.tracking_token_hash = $2
    `, [req.params.id, tokenHash]);
    if (!rows[0]) return res.status(404).json({ success: false, message: "Registration not found" });
    const reg = rows[0];

    // Auto-sync with PayOS if order is pending to guarantee instant confirmation in local & webhook environments
    if (reg.status !== "paid" && reg.payment_order_reference && /^\d+$/.test(reg.payment_order_reference)) {
      try {
        const payosStatus = await payosService.checkPaymentStatus(reg.payment_order_reference);
        if (payosStatus?.status === "PAID") {
          reg.status = "paid";
          reg.payment_status = "success";
        }
      } catch {
        // Non-blocking sync error (e.g. order not created yet on PayOS)
      }
    }

    return res.json({ success: true, data: reg });
  } catch (error) { return next(error); }
});

router.post("/registrations/:id/resend-email-verification", async (req, res, next) => {
  try {
    const result = await issueVerificationToken({
      registrationId: req.params.id,
      trackingToken: req.get("X-Registration-Token"),
    });
    return res.json({ success: true, data: result });
  } catch (error) { return next(error); }
});

router.post("/registrations/:id/checkout", registrationClosed);

router.get("/school-admin-activation", async (req, res, next) => {
  try {
    return res.json({ success: true, data: await getActivationDetails(req.query.token) });
  } catch (error) { return next(error); }
});

router.post("/school-admin-activation", async (req, res, next) => {
  try {
    return res.json({
      success: true,
      data: await completeActivation({ rawToken: req.body?.token, password: req.body?.password }),
    });
  } catch (error) { return next(error); }
});

router.post("/registrations/:id/resend-activation", async (req, res, next) => {
  try {
    const result = await issueActivationToken({
      registrationId: req.params.id,
      trackingToken: req.get("X-Registration-Token"),
    });
    return res.json({ success: true, data: result });
  } catch (error) { return next(error); }
});

router.post("/verify-school-email", async (req, res, next) => {
  try {
    return res.json({ success: true, data: await verifyEmail(req.body?.token) });
  } catch (error) { return next(error); }
});

module.exports = router;
