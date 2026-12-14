
"use strict";

const express = require("express");

const { pool } = require("../../config/db.config");
const { withTransaction } = require("../../config/db.config");

const {
    requireSchoolContext,
} = require("../../middlewares/requireSchoolContext");
const {
    authorizeSchoolRoles,
} = require("../../middlewares/authorizeSchoolRoles");
const platformService = require("../platform/platform.service");
const campusService = require("../platform/campus.service");
const payosService = require("../payments/payos.service");
const { getSchoolSubscriptionUsage } = require("./schoolSubscription.helper");
/**
 * Receive the existing JWT middleware through
 * dependency injection. This avoids assuming
 * the filename of EDUX's authentication middleware.
 */
function createSchoolsRouter({ authenticate }) {
    if (typeof authenticate !== "function") {
        throw new Error(
            "SchoolsRouter requires authenticate middleware"
        );  
    }

    const router = express.Router();

    // All school endpoints require verified JWT.
    router.use(authenticate);

    // The invited account must already be authenticated. The service verifies
    // the token, expiry and recipient email atomically before adding a
    // school_admin membership.
    router.post("/invitations/accept", async (req, res, next) => {
        try {
            const result = await platformService.acceptInvitation({
                rawToken: req.body?.token,
                userId: req.user.id,
            });
            return res.status(200).json({ success: true, data: result });
        } catch (error) {
            return next(error);
        }
    });

    // ===========================================
    // GET /api/schools/mine
    // ===========================================

    router.get("/mine", async (req, res) => {
        try {
            const userId = req.user?.id;

            if (!userId) {
                return res.status(401).json({
                    success: false,
                    message: "Authentication required",
                });
            }

            const { rows } = await pool.query(
                `
        SELECT
          s.id,
          s.code,
          s.name,
          s.slug,

          sm.role,
          sm.status AS membership_status

        FROM public.school_memberships sm

        INNER JOIN public.schools s
          ON s.id = sm.school_id

        WHERE sm.user_id = $1
          AND sm.status = 'active'
          -- Supports pre-SaaS databases where deleted_at does not yet exist.
          AND (to_jsonb(s)->>'deleted_at') IS NULL
          AND (
            s.status = 'active'
            OR (
              sm.role = 'school_admin'
              AND s.status IN ('new', 'pending_setup', 'suspended')
            )
          )

        ORDER BY s.name ASC
        `,
                [userId]
            );

            return res.status(200).json({
                success: true,
                schools: rows,
                total: rows.length,
            });
        } catch (error) {
            console.error(
                "[Schools] Get my schools failed:",
                error
            );

            return res.status(500).json({
                success: false,
                message: "Failed to load schools",
            });
        }
    });

    // ===========================================
    // GET /api/schools/context
    // ===========================================

    router.get(
        "/context",
        requireSchoolContext,
        (req, res) => {
            return res.status(200).json({
                success: true,
                tenant: req.tenant,
            });
        }
    );


    // ===========================================
    // GET /api/schools/admin/context
    // Only school_admin can access.
    // ===========================================

    router.get(
        "/admin/context",

        requireSchoolContext,

        authorizeSchoolRoles("school_admin"),

        (req, res) => {
            return res.status(200).json({
                success: true,
                message: "School administrator authorized",

                school: {
                    id: req.tenant.schoolId,
                    code: req.tenant.schoolCode,
                    name: req.tenant.schoolName,
                },

                role: req.tenant.role,
            });
        }
    );

    const schoolAdminOnly = [
        requireSchoolContext,
        authorizeSchoolRoles("school_admin"),
    ];

    router.get("/support", ...schoolAdminOnly, async (req, res, next) => {
        try {
            const data = await campusService.listSupport(req.tenant.schoolId, { actorRole: "school_admin" });
            return res.json({ success: true, data });
        } catch (error) { return next(error); }
    });
    router.post("/support", ...schoolAdminOnly, async (req, res, next) => {
        try {
            const data = await campusService.createSupport(req.tenant.schoolId, req.body, {
                actorId: req.tenant.userId, actorRole: "school_admin", ipAddress: req.ip,
            });
            return res.status(201).json({ success: true, data });
        } catch (error) { return next(error); }
    });

    router.get("/settings", ...schoolAdminOnly, async (req, res, next) => {
        try {
            const [{ rows }, usage] = await Promise.all([
                pool.query(
                    `
                    SELECT s.id, s.code, s.name, s.status, s.setup_completed, s.created_at,
                           ss.display_name, ss.logo_url, ss.address, ss.contact_email,
                           ss.contact_phone, ss.description, ss.website
                    FROM public.schools s
                    LEFT JOIN public.school_settings ss ON ss.school_id = s.id
                    WHERE s.id = $1 AND s.deleted_at IS NULL
                    LIMIT 1
                    `,
                    [req.tenant.schoolId]
                ),
                getSchoolSubscriptionUsage(pool, req.tenant.schoolId),
            ]);
            const data = rows[0] ? { ...rows[0], ...usage } : null;
            return res.json({ success: true, data });
        } catch (error) {
            return next(error);
        }
    });

    async function saveSettings(req, res, next, { completingSetup }) {
        try {
            const input = req.body || {};
            const name = typeof input.name === "string" ? input.name.trim() : "";
            if (completingSetup && !name && !req.tenant.approvedCampus) {
                return res.status(400).json({ success: false, message: "School name is required" });
            }
            if (completingSetup && req.tenant.requiresActivation &&
                (typeof input.address !== "string" || !input.address.trim() ||
                 typeof input.contact_email !== "string" || !input.contact_email.trim())) {
                return res.status(400).json({ success: false, message: "Campus address and contact email are required" });
            }
            if (input.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.contact_email)) {
                return res.status(400).json({ success: false, message: "Contact email is invalid" });
            }
            if (input.website && !/^https?:\/\//i.test(input.website)) {
                return res.status(400).json({ success: false, message: "Website must be an absolute http(s) URL" });
            }

            const result = await withTransaction(async (client) => {
                let firstSetup = false;
                if (completingSetup) {
                    const school = await campusService.lockCampus(client, req.tenant.schoolId, { actorRole: "school_admin" });
                    firstSetup = !school.setup_completed;
                }
                if (name || completingSetup) {
                    await client.query(
                        `UPDATE public.schools
                         SET name = CASE WHEN fpt_approved_at IS NULL THEN COALESCE(NULLIF($2, ''), name) ELSE name END,
                             setup_completed = CASE WHEN $3 THEN TRUE ELSE setup_completed END,
                             setup_completed_at = CASE WHEN $3 THEN COALESCE(setup_completed_at, NOW()) ELSE setup_completed_at END,
                             status = CASE WHEN $3 AND requires_service_activation AND status = 'pending_setup'
                               AND EXISTS (SELECT 1 FROM public.school_subscriptions sub WHERE sub.school_id = schools.id
                                 AND sub.status = 'active' AND sub.start_date <= now() AND sub.end_date > now()
                                 AND sub.terms_acceptance_id IS NOT NULL) THEN 'active' ELSE status END,
                             updated_at = NOW()
                         WHERE id = $1 AND deleted_at IS NULL`,
                        [req.tenant.schoolId, name, completingSetup]
                    );
                }

                const settings = {
                    display_name: input.display_name !== undefined ? (input.display_name?.trim() || null) : null,
                    logo_url: input.logo_url !== undefined ? (input.logo_url?.trim() || null) : null,
                    address: input.address !== undefined ? (input.address?.trim() || null) : null,
                    contact_email: input.contact_email !== undefined ? (input.contact_email?.trim() || null) : null,
                    contact_phone: input.contact_phone !== undefined ? (input.contact_phone?.trim() || null) : null,
                    description: input.description !== undefined ? (input.description?.trim() || null) : null,
                    website: input.website !== undefined ? (input.website?.trim() || null) : null,
                };
                await client.query(
                    `INSERT INTO public.school_settings (
                      school_id, display_name, logo_url, address, contact_email,
                      contact_phone, description, website, updated_at
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
                    ON CONFLICT (school_id) DO UPDATE SET
                      display_name = COALESCE(EXCLUDED.display_name, public.school_settings.display_name),
                      logo_url = EXCLUDED.logo_url,
                      address = EXCLUDED.address,
                      contact_email = EXCLUDED.contact_email,
                      contact_phone = EXCLUDED.contact_phone,
                      description = EXCLUDED.description,
                      website = EXCLUDED.website,
                      updated_at = NOW()`,
                    [req.tenant.schoolId, settings.display_name, settings.logo_url, settings.address,
                        settings.contact_email, settings.contact_phone, settings.description, settings.website]
                );
                if (firstSetup) {
                    await campusService.audit(client, {
                        actorId: req.tenant.userId, actorRole: "school_admin", ipAddress: req.ip,
                    }, "CAMPUS_PROFILE_COMPLETED", "school", req.tenant.schoolId);
                }
                const [{ rows }, usage] = await Promise.all([
                    client.query(
                        `SELECT s.id, s.code, s.name, s.status, s.setup_completed, s.created_at,
                                ss.display_name, ss.logo_url, ss.address, ss.contact_email,
                                ss.contact_phone, ss.description, ss.website
                         FROM public.schools s
                         LEFT JOIN public.school_settings ss ON ss.school_id = s.id
                         WHERE s.id = $1`, [req.tenant.schoolId]
                    ),
                    getSchoolSubscriptionUsage(client, req.tenant.schoolId),
                ]);
                return rows[0] ? { ...rows[0], ...usage } : null;
            });
            return res.json({ success: true, data: result });
        } catch (error) {
            return next(error);
        }
    }

    router.put("/setup", ...schoolAdminOnly, (req, res, next) =>
        saveSettings(req, res, next, { completingSetup: true })
    );
    router.patch("/settings", ...schoolAdminOnly, (req, res, next) =>
        saveSettings(req, res, next, { completingSetup: false })
    );

    // ===========================================
    // SCHOOL BILLING, UPGRADE & RENEWAL (PAYOS)
    // ===========================================

    router.get("/billing/plans", ...schoolAdminOnly, async (req, res, next) => {
        try {
            const [plansRes, usage, historyRes, campus] = await Promise.all([
                pool.query(
                    `SELECT p.id, p.name, p.description, p.price_monthly, p.price_yearly, p.student_limit, p.features,
                            terms.id AS terms_id, terms.version AS terms_version, terms.content AS terms_content
                     FROM public.subscription_plans p
                     LEFT JOIN LATERAL (SELECT id, version, content FROM public.plan_terms
                       WHERE plan_id = p.id ORDER BY version DESC LIMIT 1) terms ON TRUE
                     WHERE p.is_active ORDER BY p.price_monthly ASC, p.student_limit ASC`
                ),
                getSchoolSubscriptionUsage(pool, req.tenant.schoolId),
                pool.query(
                    `SELECT pt.id, pt.plan_id, p.name AS plan_name, pt.amount, pt.status,
                            pt.order_reference, pt.billing_cycle, pt.action_type, pt.paid_at, pt.created_at
                     FROM public.payment_transactions pt
                     LEFT JOIN public.subscription_plans p ON p.id = pt.plan_id
                     WHERE pt.school_id = $1
                     ORDER BY pt.created_at DESC
                     LIMIT 10`,
                    [req.tenant.schoolId]
                ),
                pool.query(
                    `SELECT s.proposed_plan_id, s.requires_service_activation, s.status, s.setup_completed,
                            (to_jsonb(s)->>'projected_student_count')::int AS projected_student_count,
                            u.email AS manager_email, profile.full_name AS manager_name
                     FROM public.schools s
                     LEFT JOIN public.school_manager_assignments sma ON sma.school_id = s.id AND sma.ended_at IS NULL
                     LEFT JOIN public.platform_admins pa ON pa.user_id = sma.manager_user_id AND pa.is_active AND pa.role = 'manager'
                     LEFT JOIN public.users u ON u.id = pa.user_id AND u.is_active
                     LEFT JOIN public.user_profiles profile ON profile.user_id = u.id
                     WHERE s.id = $1`, [req.tenant.schoolId]
                ),
            ]);
            const campusInfo = campus.rows[0];
            const firstActivation = campusInfo?.requires_service_activation && !usage.subscription_id;

            return res.json({
                success: true,
                data: {
                    plans: firstActivation && !campusInfo.projected_student_count
                        ? plansRes.rows.filter((plan) => plan.id === campusInfo.proposed_plan_id)
                        : plansRes.rows,
                    campus: campusInfo,
                    usage,
                    transactions: historyRes.rows,
                },
            });
        } catch (error) {
            return next(error);
        }
    });

    router.post("/billing/checkout", ...schoolAdminOnly, async (req, res, next) => {
        try {
            const result = await payosService.createCheckoutForSchoolSubscription({
                schoolId: req.tenant.schoolId,
                userId: req.tenant.userId,
                planId: req.body?.plan_id,
                billingCycle: req.body?.billing_cycle,
                termsId: req.body?.terms_id,
                accepted: req.body?.accepted,
                reviewedPrice: req.body?.reviewed_price,
                reviewedStudentLimit: req.body?.reviewed_student_limit,
            });
            return res.status(201).json({ success: true, data: result });
        } catch (error) {
            return next(error);
        }
    });

    router.get("/billing/status/:orderCode", ...schoolAdminOnly, async (req, res, next) => {
        try {
            const { orderCode } = req.params;
            const { rows: ownRows } = await pool.query(
                `SELECT id, status, plan_id, action_type, billing_cycle, amount, paid_at
                 FROM public.payment_transactions
                 WHERE school_id = $1 AND order_reference = $2
                 LIMIT 1`,
                [req.tenant.schoolId, String(orderCode)]
            );
            if (!ownRows[0]) {
                return res.status(404).json({ success: false, message: "Không tìm thấy giao dịch của trường" });
            }

            let providerStatus = ownRows[0].status === "success" ? "PAID" : null;
            if (!providerStatus) {
                try {
                    providerStatus = (await payosService.checkPaymentStatus(orderCode))?.status || null;
                } catch {
                    // Preserve the recorded status when PayOS is temporarily unavailable.
                }
            }

            const [refreshedTx, usage] = await Promise.all([
                pool.query(
                    `SELECT id, status, plan_id, action_type, billing_cycle, amount, paid_at
                     FROM public.payment_transactions
                     WHERE id = $1 LIMIT 1`,
                    [ownRows[0].id]
                ),
                getSchoolSubscriptionUsage(pool, req.tenant.schoolId),
            ]);

            return res.json({
                success: true,
                data: {
                    transaction: refreshedTx.rows[0],
                    payos_status: providerStatus,
                    usage,
                },
            });
        } catch (error) {
            return next(error);
        }
    });

    return router;
}

module.exports = {
    createSchoolsRouter,
};
