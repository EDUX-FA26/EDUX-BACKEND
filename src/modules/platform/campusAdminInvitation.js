"use strict";

const { createHash, randomBytes } = require("node:crypto");
const { audit, canManageCampus, failure } = require("./campus.service");
const EmailService = require("../../config/email.config");
const { buildCampusInvitationEmail } = require("./campusInvitationEmail");

async function issueSchoolAdminInvitation(client, school, actor, recipient) {
  if (!canManageCampus(school) ||
      (!school.deployment_representative_email && !school.campus_initialized_at && actor.actorRole !== "manager")) {
    throw failure(409, "The campus is not ready for a School Admin invitation");
  }
  if (recipient.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    throw failure(400, "A valid School Admin email is required");
  }
  const { rows: [account] } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM public.platform_admins pa WHERE pa.user_id = u.id) AS platform_account,
            EXISTS (SELECT 1 FROM public.school_memberships sm WHERE sm.school_id = $2 AND sm.user_id = u.id
                      AND sm.role = 'school_admin' AND sm.status = 'active') AS already_has_access
     FROM public.users u WHERE lower(u.email) = $1`, [recipient, school.id]
  );
  if (account?.platform_account) throw failure(409, "Use a School Admin email");
  if (account?.already_has_access && school.deployment_representative_email) return null;

  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  await client.query(
    "UPDATE public.school_invitations SET status = 'cancelled' WHERE school_id = $1 AND status = 'pending'", [school.id]
  );
  const { rows: [invitation] } = await client.query(
    `INSERT INTO public.school_invitations (school_id, recipient_email, token_hash, invited_by, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '7 days') RETURNING id, recipient_email, expires_at`,
    [school.id, recipient, tokenHash, actor.actorId]
  );
  await client.query("UPDATE public.schools SET onboarding_admin_email = $2 WHERE id = $1", [school.id, recipient]);
  await audit(client, actor, "INVITE_SCHOOL_ADMIN", "school", school.id, { invitationId: invitation.id });
  const { rows: [settings] } = await client.query("SELECT address FROM public.school_settings WHERE school_id = $1", [school.id]);
  return { invitation, school: { ...school, address: settings?.address }, rawToken };
}

async function sendSchoolAdminInvitation(issued, deploymentConfirmation) {
  const { invitation, school, rawToken } = issued;
  const clientUrl = (process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "");
  let emailSent = false;
  try {
    await EmailService.sendEmail(buildCampusInvitationEmail({
      school, invitation, clientUrl, rawToken, deploymentConfirmation,
    }));
    emailSent = true;
  } catch (error) {
    console.warn("[Campus invitation] Email dispatch failed:", error.code || error.name);
  }
  return { invitationId: invitation.id, recipientEmail: invitation.recipient_email, expiresAt: invitation.expires_at, emailSent };
}

module.exports = { issueSchoolAdminInvitation, sendSchoolAdminInvitation };
