import { Router } from "express";
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { OAuth2Client } from "google-auth-library";
import { rateLimit } from "express-rate-limit";
import { sessionRateLimitOptions } from "../middlewares/rate_limit";
import { isDisposableEmail, isListLoaded, preload } from "@visulima/disposable-email-domains";
import pool from "../config/database_connection";
import { env } from "../config/env";
import { comparePassword, hashPassword } from "../helpers/hashPassword";
import { SendOtp } from "../helpers/Mailer";
import { generateOtp, hashOtp } from "../helpers/otp";
import { getActivityRetentionDays, logActivity } from "../helpers/activityLog";
import { verifyAdminToken, verifyPlayerToken, requireSuperAdmin, type AuthenticatedRequest } from "../middlewares/authentication_middleware";
import {
  AdminLoginSchema, ForgotPasswordSchema, GoogleAuthSchema, UserLoginSchema, RegisterUserSchema,
  DeleteChildProfileSchema, ResendOtpSchema, ResetPasswordSchema, UpdatePassword, VerifyOtpSchema,
  UpdateProfileSchema,
} from "../schemas/authentication_schema";
import { z } from "zod";

const disposableEmailDomainsReady = preload().catch((error) => console.error("Disposable email domain list failed to load", error));
const router = Router();
const googleClient = new OAuth2Client(env.GOOGLE_CLIENT_ID || undefined);
const authLimiter = rateLimit(sessionRateLimitOptions({ windowMs: 15 * 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false }));
const sensitiveLimiter = rateLimit(sessionRateLimitOptions({ windowMs: 15 * 60_000, limit: 8, standardHeaders: "draft-8", legacyHeaders: false }));
router.use(authLimiter);

const AccountDeletionRequestSchema = z.object({
  email: z.string().trim().email().max(254),
  username: z.string().trim().max(80).optional().or(z.literal("")),
  reason: z.string().trim().max(1000).optional().or(z.literal("")),
});
const AccountAccessPolicySchema = z.object({
  requirePlayerEmailVerification: z.boolean(),
  requireChildDeletionOtp: z.boolean(),
});

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const validateNewAccountEmail = async (email: string) => {
  await disposableEmailDomainsReady;
  if (!isListLoaded()) return { status: 503 as const, message: "Email validation is temporarily unavailable. Please try again shortly." };
  if (isDisposableEmail(email)) return { status: 400 as const, message: "Temporary email addresses are not allowed. Please use a different email address." };
  return null;
};
const normalizePhone = (phone: string) => {
  const cleaned = phone.trim().replace(/[\s().-]/g, "");
  if (/^0\d{10}$/.test(cleaned)) return `+234${cleaned.slice(1)}`;
  if (/^234\d{10}$/.test(cleaned)) return `+${cleaned}`;
  return cleaned;
};

router.get("/access-policy", async (_req, res) => {
  const result = await pool.query(
    "SELECT require_player_email_verification,require_child_deletion_otp FROM account_access_policy WHERE id=1",
  );
  const policy = result.rows[0];
  if (!policy) return res.status(503).json({ success: false, message: "Account access policy is unavailable." });
  return res.json({ success: true, policy: {
    requirePlayerEmailVerification: policy.require_player_email_verification,
    requireChildDeletionOtp: policy.require_child_deletion_otp,
  } });
});

router.put("/admin/access-policy", verifyAdminToken,
  (req: AuthenticatedRequest, res, next) => requireSuperAdmin(req, res, next),
  async (req: AuthenticatedRequest, res) => {
    const parsed = AccountAccessPolicySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, message: "Choose valid account access settings." });
    const policy = parsed.data;
    const result = await pool.query(
      `UPDATE account_access_policy SET require_player_email_verification=$1,require_child_deletion_otp=$2,
       updated_by=$3,updated_at=NOW() WHERE id=1
       RETURNING require_player_email_verification,require_child_deletion_otp,updated_at`,
      [policy.requirePlayerEmailVerification, policy.requireChildDeletionOtp, req.user!.role === "super_admin" ? null : req.user!.id],
    );
    await logActivity({ eventType: "account.access_policy_updated", title: "Account access policy updated", description: `Email verification ${policy.requirePlayerEmailVerification ? "required" : "optional"}; child deletion OTP ${policy.requireChildDeletionOtp ? "required" : "disabled"}` })
      .catch((error) => console.error("Account access policy activity log failed", error));
    const saved = result.rows[0];
    return res.json({ success: true, policy: {
      requirePlayerEmailVerification: saved.require_player_email_verification,
      requireChildDeletionOtp: saved.require_child_deletion_otp,
      updatedAt: saved.updated_at,
    } });
  },
);

router.post("/account-deletion-requests", sensitiveLimiter, async (req, res) => {
  const validation = AccountDeletionRequestSchema.safeParse(req.body);
  if (!validation.success) {
    return res.status(400).json({ success: false, message: validation.error.issues[0]?.message || "Enter a valid email address." });
  }

  const email = normalizeEmail(validation.data.email);
  try {
    const existing = await pool.query(
      `SELECT id FROM account_deletion_requests
       WHERE lower(email)=$1 AND status IN ('pending','verified')
       ORDER BY requested_at DESC LIMIT 1`,
      [email],
    );
    const request = existing.rows[0] || (await pool.query(
      `INSERT INTO account_deletion_requests(email,username,reason)
       VALUES($1,$2,$3) RETURNING id`,
      [email, validation.data.username || null, validation.data.reason || null],
    )).rows[0];

    return res.status(202).json({
      success: true,
      message: "Your deletion request has been received. We may contact you by email to verify account ownership.",
      requestId: request.id,
    });
  } catch (error) {
    console.error("Account deletion request failed", error);
    return res.status(500).json({ success: false, message: "Your request could not be submitted right now. Please try again later." });
  }
});
const signSession = (user: { id: string; role: string; token_version: number }) =>
  jwt.sign({ id: user.id, role: user.role, ver: user.token_version }, env.JWT_SECRET, {
    expiresIn: "24h", issuer: "cedugames-api", audience: "cedugames-client",
  });

const signAdminSession = (admin: { id: string; role: string; token_version: number }) =>
  jwt.sign({ id: admin.id, role: admin.role, ver: admin.token_version }, env.JWT_SECRET, {
    expiresIn: "12h", issuer: "cedugames-api", audience: "cedugames-admin",
  });

router.post("/admin/login", sensitiveLimiter, async (req, res) => {
  const validation = AdminLoginSchema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.issues });
  const email = normalizeEmail(validation.data.email);

  if (email === normalizeEmail(env.SUPER_ADMIN_EMAIL) && validation.data.password === env.SUPER_ADMIN_PASSWORD) {
    const admin = { id: "super-admin", name: "Super Admin", email, role: "Super Admin", permissions: ["*"], token_version: 0 };
    await logActivity({ eventType: "admin.signed_in", title: "Admin signed in", description: "Super Admin signed in", actorName: admin.name });
    return res.json({ success: true, message: "Admin sign in successful.", token: signAdminSession({ id: admin.id, role: "super_admin", token_version: 0 }), user: admin });
  }

  try {
    const result = await pool.query("SELECT id,name,email,password,role,is_verified,is_active,admin_title,admin_permissions,token_version FROM users WHERE lower(email)=$1 AND role='admin'", [email]);
    const admin = result.rows[0];
    const matches = admin?.password ? await comparePassword(validation.data.password, admin.password) : false;
    if (!matches) return res.status(401).json({ success: false, message: "Invalid admin email or password." });
    if (!admin.is_verified) return res.status(403).json({ success: false, message: "Verify this admin account before signing in." });
    if (!admin.is_active) return res.status(403).json({ success: false, message: "This administrator account has been deactivated." });
    const user = { id: admin.id, name: admin.name, email: admin.email, role: admin.admin_title, permissions: admin.admin_permissions || [] };
    await logActivity({ eventType: "admin.signed_in", title: "Admin signed in", description: `${admin.name} signed in`, actorId: admin.id, actorName: admin.name });
    return res.json({ success: true, message: "Admin sign in successful.", token: signAdminSession(admin), user });
  } catch (error) {
    console.error("Admin login failed", error);
    return res.status(500).json({ success: false, message: "Admin sign in could not be completed." });
  }
});

router.get("/admin/users", verifyAdminToken, async (_req, res) => {
  try {
    const [result, totals] = await Promise.all([
      pool.query(
        `SELECT u.id,u.name,u.username,u.email,u.age,u.profile_image_url,u.total_xp,u.coins_count,u.lives_remaining,u.is_verified,u.is_active,u.created_at,
              (SELECT COUNT(*)::int FROM gameplay_attempts a WHERE a.user_id=u.id) attempts,
              COUNT(c.id)::int child_count,(u.coins_count+COALESCE(SUM(c.coins_count),0))::bigint household_coins_count
       FROM users u LEFT JOIN users c ON c.parent_user_id=u.id
       WHERE u.role='user' AND u.parent_user_id IS NULL
       GROUP BY u.id ORDER BY u.created_at DESC`,
      ),
      pool.query(`SELECT COUNT(*)::int total_users,
        COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int new_today,
        COUNT(*) FILTER (WHERE is_verified=true)::int verified_users
        FROM users WHERE role='user'`),
    ]);
    return res.json({
      success: true,
      count: result.rowCount || 0,
      totalUsers: totals.rows[0]?.total_users || 0,
      newToday: totals.rows[0]?.new_today || 0,
      verifiedUsers: totals.rows[0]?.verified_users || 0,
      users: result.rows,
    });
  } catch (error) {
    console.error("Admin user listing failed", error);
    return res.status(500).json({ success: false, message: "Users could not be loaded." });
  }
});

router.get("/admin/users/:id", verifyAdminToken, async (req, res) => {
  const userId = String(req.params.id || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) {
    return res.status(400).json({ success: false, message: "Invalid user ID." });
  }
  try {
    const userResult = await pool.query(
      `SELECT id,name,username,email,age,role,profile_image_url,total_xp,coins_count,lives_remaining,
       phone,is_verified,is_oauth,is_active,created_at,updated_at
       FROM users WHERE id=$1 AND role='user' AND parent_user_id IS NULL`,
      [userId],
    );
    const user = userResult.rows[0];
    if (!user) return res.status(404).json({ success: false, message: "User not found." });

    const [performance, attempts, coinTransactions, purchases, earnedBadges, childProfiles, institutionMemberships] = await Promise.all([
      pool.query(
        `SELECT COUNT(a.id)::int attempts,
         COUNT(a.id) FILTER (WHERE a.passed)::int passed_attempts,
         COUNT(DISTINCT a.level_id) FILTER (WHERE a.passed)::int completed_levels,
         COALESCE(ROUND(AVG(a.score_percent)),0)::int average_score,
         COALESCE(MAX(a.score_percent),0)::int best_score,
         COALESCE(SUM(a.correct_answers),0)::int correct_answers,
         COALESCE(SUM(a.total_questions),0)::int questions_answered,
         COALESCE(SUM(a.xp_awarded),0)::int gameplay_xp,
         MAX(a.created_at) last_played
         FROM gameplay_attempts a WHERE a.user_id=$1`,
        [user.id],
      ),
      pool.query(
        `SELECT a.id,a.score_percent,a.correct_answers,a.total_questions,a.passed,a.life_lost,
         a.lives_after,a.xp_awarded,a.created_at,l.name level_name,l.level_number,
         c.name category_name,g.name age_group_name
         FROM gameplay_attempts a
         JOIN game_levels l ON l.id=a.level_id
         JOIN game_categories c ON c.id=l.category_id
         JOIN age_groups g ON g.id=c.age_group_id
         WHERE a.user_id=$1 ORDER BY a.created_at DESC LIMIT 10`,
        [user.id],
      ),
      pool.query(
        `SELECT t.id,t.type,t.amount,t.balance_after,t.description,t.reference,t.created_at,
         p.name package_name FROM coin_transactions t
         LEFT JOIN coin_packages p ON p.id=t.package_id
         WHERE t.user_id=$1 ORDER BY t.created_at DESC LIMIT 10`,
        [user.id],
      ),
      pool.query(
        `SELECT COUNT(*) FILTER (WHERE status='completed')::int completed_purchases,
         COUNT(*) FILTER (WHERE status='pending')::int pending_purchases,
         COALESCE(SUM(amount_minor) FILTER (WHERE status='completed' AND currency='NGN'),0)::bigint spent_minor,
         COALESCE(SUM(coins) FILTER (WHERE status='completed'),0)::bigint purchased_coins
         FROM coin_purchase_intents WHERE user_id=$1`,
        [user.id],
      ),
      pool.query(
        `SELECT b.id,b.name,b.description,b.tier,b.criteria_type,b.criteria_value,ub.earned_at
         FROM user_badges ub JOIN badges b ON b.id=ub.badge_id
         WHERE ub.user_id=$1 ORDER BY ub.earned_at DESC`,
        [user.id],
      ),
      pool.query(`SELECT id,name,username,age,profile_image_url,total_xp,coins_count,lives_remaining,created_at FROM users WHERE parent_user_id=$1 ORDER BY created_at`, [user.id]),
      pool.query(`SELECT m.id,m.status,m.source,m.requested_at,m.approved_at,i.id institution_id,i.name institution_name,i.institution_type,i.city,i.state,i.country,i.is_public
        FROM institution_memberships m JOIN institutions i ON i.id=m.institution_id
        WHERE m.user_id=$1 ORDER BY m.requested_at DESC`, [user.id]),
    ]);
    return res.json({
      success: true,
      user: {
        ...user,
        performance: performance.rows[0],
        purchases: purchases.rows[0],
      },
      recentAttempts: attempts.rows,
      recentCoinTransactions: coinTransactions.rows,
      earnedBadges: earnedBadges.rows,
      childProfiles: childProfiles.rows,
      institutionMemberships: institutionMemberships.rows,
    });
  } catch (error) {
    console.error("Admin user profile failed", { userId, error });
    return res.status(500).json({ success: false, message: "User profile could not be loaded." });
  }
});

router.put("/admin/users/:id", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  const userId = String(req.params.id || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) return res.status(400).json({ success: false, message: "Invalid user ID." });
  const parsed = z.object({ name: z.string().trim().min(2).max(120), username: z.string().trim().min(3).max(40), email: z.string().trim().email().max(254), phone: z.string().trim().max(20).default(""), age: z.number().int().min(1).max(130) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Enter valid user details." });
  const data = parsed.data;
  const email = normalizeEmail(data.email);
  const phone = data.phone ? normalizePhone(data.phone) : null;
  if (phone && !/^\+?[1-9]\d{6,14}$/.test(phone)) return res.status(400).json({ success: false, message: "Enter a valid phone number." });
  try {
    const current = await pool.query("SELECT email,is_oauth FROM users WHERE id=$1 AND role='user' AND parent_user_id IS NULL", [userId]);
    if (!current.rows[0]) return res.status(404).json({ success: false, message: "User not found." });
    const emailChanged = normalizeEmail(current.rows[0].email) !== email;
    if (emailChanged && current.rows[0].is_oauth) return res.status(400).json({ success: false, message: "Google account emails cannot be changed here." });
    const result = await pool.query(
      `UPDATE users SET name=$1,username=$2,email=$3,phone=$4,age=$5,
       is_verified=CASE WHEN lower(email)<>$3 THEN false ELSE is_verified END,
       token_version=CASE WHEN lower(email)<>$3 THEN token_version+1 ELSE token_version END,updated_at=NOW()
       WHERE id=$6 AND role='user' AND parent_user_id IS NULL
       RETURNING id,name,username,email,phone,age,is_verified,is_oauth,is_active,created_at,updated_at`,
      [data.name, data.username.toLowerCase(), email, phone, data.age, userId],
    );
    if (emailChanged) await pool.query("DELETE FROM otps WHERE email=$1 AND purpose='register'", [current.rows[0].email]);
    const actorId = req.user!.role === "super_admin" ? null : req.user!.id;
    await logActivity({ eventType: "admin.user_updated", title: "User updated", description: `${result.rows[0].name}'s account details were updated`, actorId, actorName: req.user!.role === "super_admin" ? "Super Admin" : "Administrator", metadata: { userId } });
    return res.json({ success: true, user: result.rows[0] });
  } catch (error: any) {
    if (error?.code === "23505") return res.status(409).json({ success: false, message: "That email, username, or phone number is already in use." });
    console.error("Admin user update failed", { userId, error });
    return res.status(500).json({ success: false, message: "User could not be updated." });
  }
});

router.patch("/admin/users/:id/status", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  const userId = String(req.params.id || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) return res.status(400).json({ success: false, message: "Invalid user ID." });
  const parsed = z.object({ isActive: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid account status." });
  try {
    const result = await pool.query(
      `UPDATE users SET is_active=$1,token_version=CASE WHEN is_active AND NOT $1 THEN token_version+1 ELSE token_version END,updated_at=NOW()
       WHERE id=$2 AND role='user' AND parent_user_id IS NULL RETURNING id,name,is_active`,
      [parsed.data.isActive, userId],
    );
    if (!result.rows[0]) return res.status(404).json({ success: false, message: "User not found." });
    const actorId = req.user!.role === "super_admin" ? null : req.user!.id;
    await logActivity({ eventType: parsed.data.isActive ? "admin.user_activated" : "admin.user_suspended", title: parsed.data.isActive ? "User activated" : "User suspended", description: `${result.rows[0].name}'s account was ${parsed.data.isActive ? "activated" : "suspended"}`, actorId, actorName: req.user!.role === "super_admin" ? "Super Admin" : "Administrator", metadata: { userId } });
    return res.json({ success: true, user: result.rows[0] });
  } catch (error) {
    console.error("Admin user status update failed", { userId, error });
    return res.status(500).json({ success: false, message: "User status could not be updated." });
  }
});

router.delete("/admin/users/:id", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  const userId = String(req.params.id || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) return res.status(400).json({ success: false, message: "Invalid user ID." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM airtime_redemptions WHERE user_id=$1 OR user_id IN (SELECT id FROM users WHERE parent_user_id=$1)", [userId]);
    // These claims point to coin_transactions with RESTRICT, so remove them before user cascades delete those transactions.
    await client.query("DELETE FROM magic_question_claims WHERE user_id=$1 OR user_id IN (SELECT id FROM users WHERE parent_user_id=$1)", [userId]);
    const result = await client.query("DELETE FROM users WHERE id=$1 AND role='user' AND parent_user_id IS NULL RETURNING id,name,username", [userId]);
    if (!result.rows[0]) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, message: "User not found." }); }
    await client.query("COMMIT");
    const actorId = req.user!.role === "super_admin" ? null : req.user!.id;
    await logActivity({ eventType: "admin.user_deleted", title: "User deleted", description: `${result.rows[0].name}'s account was deleted`, actorId, actorName: req.user!.role === "super_admin" ? "Super Admin" : "Administrator", metadata: { userId, username: result.rows[0].username } });
    return res.json({ success: true, message: "User and associated child profiles deleted." });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    console.error("Admin user deletion failed", { userId, error });
    return res.status(500).json({ success: false, message: "User could not be deleted." });
  } finally { client.release(); }
});
router.get("/admin/activities", verifyAdminToken, async (req, res) => {
  const parsedLimit = Number.parseInt(String(req.query.limit || "20"), 10);
  const parsedPage = Number.parseInt(String(req.query.page || "1"), 10);
  const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 100) : 20;
  const page = Number.isFinite(parsedPage) ? Math.max(parsedPage, 1) : 1;
  try {
    const retentionDays = await getActivityRetentionDays();
    const [activities, total] = await Promise.all([
      pool.query(
        `SELECT id,event_type,title,description,actor_id,actor_name,metadata,created_at
         FROM activity_logs WHERE created_at >= NOW() - ($1 * INTERVAL '1 day') ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [retentionDays, limit, (page - 1) * limit],
      ),
      pool.query("SELECT COUNT(*)::int AS count FROM activity_logs WHERE created_at >= NOW() - ($1 * INTERVAL '1 day')", [retentionDays]),
    ]);
    const count = total.rows[0]?.count || 0;
    return res.json({ success: true, activities: activities.rows, retentionDays, pagination: { page, limit, total: count, totalPages: Math.ceil(count / limit) } });
  } catch (error) {
    console.error("Admin activity listing failed", error);
    return res.status(500).json({ success: false, message: "Activities could not be loaded." });
  }
});

router.get("/admin/upload-analytics", verifyAdminToken, async (req, res) => {
  const granularity = ["day", "week", "month"].includes(String(req.query.granularity)) ? String(req.query.granularity) : "day";
  const fallbackFrom = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const from = new Date(String(req.query.from || fallbackFrom.toISOString()));
  const requestedTo = new Date(String(req.query.to || new Date().toISOString()));
  const to = Number.isNaN(requestedTo.getTime()) ? new Date() : requestedTo;
  if (Number.isNaN(from.getTime()) || from >= to || to.getTime() - from.getTime() > 366 * 24 * 60 * 60 * 1000) {
    return res.status(400).json({ success: false, message: "Choose a valid date range of up to 366 days." });
  }
  const bucket = granularity === "day" ? "day" : granularity === "week" ? "week" : "month";
  const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
  const limit = 15;
  const offset = (page - 1) * limit;
  const values = [from.toISOString(), to.toISOString()];
  try {
    const [summary, trend, ranking, recent, recentCount, admins] = await Promise.all([
      pool.query(`SELECT COALESCE(SUM(question_count),0)::int total_questions,COALESCE(SUM(image_count),0)::int total_images,COUNT(DISTINCT COALESCE(actor_id::text,actor_name))::int active_admins,COUNT(*)::int upload_events FROM admin_upload_events WHERE created_at >= $1 AND created_at < $2`, values),
      pool.query(`SELECT date_trunc('${bucket}',created_at) bucket,COALESCE(SUM(question_count),0)::int questions,COALESCE(SUM(image_count),0)::int images FROM admin_upload_events WHERE created_at >= $1 AND created_at < $2 GROUP BY 1 ORDER BY 1`, values),
      pool.query(`SELECT COALESCE(actor_id::text,'super-admin') admin_id,MAX(actor_name) admin_name,COALESCE(SUM(question_count),0)::int questions,COALESCE(SUM(image_count),0)::int images,COUNT(*)::int upload_events,MAX(created_at) last_upload FROM admin_upload_events WHERE created_at >= $1 AND created_at < $2 GROUP BY 1 ORDER BY questions DESC,images DESC,admin_name`, values),
      pool.query(`SELECT id,actor_id,actor_name,upload_type,question_count,image_count,metadata,created_at FROM admin_upload_events WHERE created_at >= $1 AND created_at < $2 ORDER BY created_at DESC LIMIT $3 OFFSET $4`, [...values, limit, offset]),
      pool.query(`SELECT COUNT(*)::int total FROM admin_upload_events WHERE created_at >= $1 AND created_at < $2`, values),
      pool.query(`SELECT id,name,email,admin_title title,is_active FROM users WHERE role='admin' ORDER BY name`),
    ]);
    const byId = new Map<string, any>(ranking.rows.map((row: Record<string, any>) => [row.admin_id, row] as [string, any]));
    const leaderboard = [
      { id: "super-admin", name: "Super Admin", email: env.SUPER_ADMIN_EMAIL, title: "Super Admin", isActive: true },
      ...admins.rows.map((row: Record<string, any>) => ({ id: row.id, name: row.name, email: row.email, title: row.title, isActive: row.is_active })),
    ].map((admin) => {
      const row = byId.get(admin.id);
      return { ...admin, questions: row?.questions || 0, images: row?.images || 0, uploadEvents: row?.upload_events || 0, lastUpload: row?.last_upload || null };
    }).sort((a, b) => b.questions - a.questions || b.images - a.images || a.name.localeCompare(b.name));
    return res.json({ success: true, range: { from: from.toISOString(), to: to.toISOString(), granularity }, summary: summary.rows[0], trend: trend.rows.map((row: Record<string, any>) => ({ bucket: row.bucket, questions: row.questions, images: row.images })), leaderboard, recentUploads: recent.rows, auditPagination: { page, limit, total: recentCount.rows[0]?.total || 0, totalPages: Math.ceil((recentCount.rows[0]?.total || 0) / limit) } });
  } catch (error: any) {
    if (error?.code === "42P01") return res.status(503).json({ success: false, message: "Upload tracking is not ready. Run npm run migrate on the backend, then redeploy." });
    console.error("Admin upload analytics failed", error);
    return res.status(500).json({ success: false, message: "Upload analytics could not be loaded." });
  }
});

const adminPermissions = ["dashboard","user-management","content","leaderboard","coin-system","airtime","daily-rewards","categories","notifications","settings","admins"] as const;
const createAdminSchema = z.object({
  name: z.string().trim().min(2).max(120), email: z.string().trim().email(),
  password: z.string().min(10).max(128), title: z.string().trim().min(2).max(80),
  permissions: z.array(z.enum(adminPermissions)).min(1),
});
const updateAdminSchema = createAdminSchema.omit({ password: true });
const adminProfileSchema = z.object({ name: z.string().trim().min(2).max(120), title: z.string().trim().min(2).max(80) });
const ensureSuperAdmin = (req: AuthenticatedRequest, res: any) => {
  if (req.user?.role !== "super_admin" || req.user.id !== "super-admin") {
    res.status(403).json({ success: false, message: "Only the Super Admin can manage administrator accounts." });
    return false;
  }
  return true;
};

router.get("/admin/admins", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  if (!ensureSuperAdmin(req, res)) return;
  const result = await pool.query(`SELECT id,name,email,admin_title title,admin_permissions permissions,is_active,created_at
    FROM users WHERE role='admin' ORDER BY created_at DESC`);
  return res.json({ success: true, admins: [
    { id: "super-admin", name: "Super Admin", email: env.SUPER_ADMIN_EMAIL, title: "Super Admin", permissions: ["*"], is_active: true },
    ...result.rows,
  ] });
});

router.post("/admin/admins", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  if (!ensureSuperAdmin(req, res)) return;
  const parsed = createAdminSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Invalid administrator details." });
  const d = parsed.data;
  try {
    const result = await pool.query(`INSERT INTO users(name,username,email,password,role,is_verified,is_active,admin_title,admin_permissions)
      VALUES($1,$2,$3,$4,'admin',true,true,$5,$6) RETURNING id,name,email,admin_title title,admin_permissions permissions,is_active,created_at`,
      [d.name, `admin_${crypto.randomUUID().slice(0,8)}`, normalizeEmail(d.email), await hashPassword(d.password), d.title, JSON.stringify([...new Set(d.permissions)])]);
    await logActivity({ eventType: "admin.created", title: "Administrator created", description: `${d.name} was granted dashboard access`, actorName: "Super Admin", metadata: { adminId: result.rows[0].id } });
    return res.status(201).json({ success: true, admin: result.rows[0] });
  } catch (error: any) {
    if (error.code === "23505") return res.status(409).json({ success: false, message: "An account with that email already exists." });
    throw error;
  }
});

router.patch("/admin/admins/:id/status", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  if (!ensureSuperAdmin(req, res)) return;
  const parsed = z.object({ isActive: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "A valid account status is required." });
  const result = await pool.query(`UPDATE users SET is_active=$1,token_version=CASE WHEN $1 THEN token_version ELSE token_version+1 END,updated_at=NOW()
    WHERE id=$2 AND role='admin' RETURNING id,name,is_active`, [parsed.data.isActive, req.params.id]);
  if (!result.rows[0]) return res.status(404).json({ success: false, message: "Administrator not found." });
  return res.json({ success: true, message: parsed.data.isActive ? "Administrator reactivated." : "Administrator access revoked.", admin: result.rows[0] });
});

router.patch("/admin/admins/:id", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  if (!ensureSuperAdmin(req, res)) return;
  const parsed = updateAdminSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Invalid administrator details." });
  const d = parsed.data;
  try {
    const result = await pool.query(`UPDATE users SET name=$1,email=$2,admin_title=$3,admin_permissions=$4,updated_at=NOW()
      WHERE id=$5 AND role='admin' RETURNING id,name,email,admin_title title,admin_permissions permissions,is_active,created_at`,
      [d.name, normalizeEmail(d.email), d.title, JSON.stringify([...new Set(d.permissions)]), req.params.id]);
    if (!result.rows[0]) return res.status(404).json({ success: false, message: "Administrator not found." });
    return res.json({ success: true, message: "Administrator updated.", admin: result.rows[0] });
  } catch (error: any) {
    if (error.code === "23505") return res.status(409).json({ success: false, message: "An account with that email already exists." });
    throw error;
  }
});

router.get("/admin/account", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  if (req.user!.role === "super_admin") return res.json({ success: true, account: { id: "super-admin", name: "Super Admin", email: env.SUPER_ADMIN_EMAIL, title: "Super Admin", permissions: ["*"], managedByEnvironment: true } });
  const result = await pool.query("SELECT id,name,email,admin_title title,admin_permissions permissions,created_at,updated_at FROM users WHERE id=$1 AND role='admin'", [req.user!.id]);
  if (!result.rows[0]) return res.status(404).json({ success: false, message: "Administrator account not found." });
  return res.json({ success: true, account: result.rows[0] });
});

router.patch("/admin/account", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  if (req.user!.role === "super_admin") return res.status(409).json({ success: false, message: "The Super Admin profile is managed through backend environment settings." });
  const parsed = adminProfileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Invalid profile details." });
  const result = await pool.query("UPDATE users SET name=$1,admin_title=$2,updated_at=NOW() WHERE id=$3 AND role='admin' RETURNING id,name,email,admin_title title,admin_permissions permissions,updated_at", [parsed.data.name, parsed.data.title, req.user!.id]);
  return res.json({ success: true, message: "Admin profile updated.", account: result.rows[0] });
});

router.post("/admin/account/password", verifyAdminToken, async (req: AuthenticatedRequest, res) => {
  if (req.user!.role === "super_admin") return res.status(409).json({ success: false, message: "Change the Super Admin password through SUPER_ADMIN_PASSWORD in the backend environment." });
  const parsed = UpdatePassword.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Invalid password details." });
  const current = await pool.query("SELECT password FROM users WHERE id=$1 AND role='admin'", [req.user!.id]);
  if (!current.rows[0]?.password || !(await comparePassword(parsed.data.currentPassword, current.rows[0].password))) return res.status(401).json({ success: false, message: "Current password is incorrect." });
  await pool.query("UPDATE users SET password=$1,token_version=token_version+1,updated_at=NOW() WHERE id=$2", [await hashPassword(parsed.data.newPassword), req.user!.id]);
  return res.json({ success: true, message: "Password updated. Please sign in again." });
});

router.get("/user/profile", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  try {
    const [userResult, performance, badges] = await Promise.all([
      pool.query(`SELECT u.id,u.name,u.username,COALESCE(parent.email,u.email) email,u.age,u.profile_image_url,u.total_xp,u.coins_count,u.lives_remaining,u.is_verified,u.is_oauth,u.parent_user_id,u.created_at,u.updated_at FROM users u LEFT JOIN users parent ON parent.id=u.parent_user_id WHERE u.id=$1 AND u.role='user'`,[req.user!.id]),
      pool.query(`SELECT COUNT(a.id)::int attempts,COUNT(a.id) FILTER(WHERE a.passed)::int passed_attempts,
        COUNT(DISTINCT a.level_id) FILTER(WHERE a.passed)::int completed_levels,
        COALESCE(ROUND(AVG(a.score_percent)),0)::int average_score,COALESCE(MAX(a.score_percent),0)::int best_score,
        COALESCE(SUM(a.correct_answers),0)::int correct_answers,COALESCE(SUM(a.total_questions),0)::int questions_answered,
        MAX(a.created_at) last_played FROM gameplay_attempts a WHERE a.user_id=$1`,[req.user!.id]),
      pool.query(`SELECT b.id,b.name,b.description,b.tier,b.criteria_type,b.criteria_value,b.sort_order,
        ub.earned_at,(ub.user_id IS NOT NULL) earned FROM badges b
        LEFT JOIN user_badges ub ON ub.badge_id=b.id AND ub.user_id=$1
        WHERE b.is_active=true ORDER BY b.sort_order,b.name`,[req.user!.id]),
    ]);
    if(!userResult.rows[0])return res.status(404).json({success:false,message:"Profile not found."});
    return res.json({success:true,user:{...userResult.rows[0],performance:performance.rows[0]},badges:badges.rows});
  } catch(error) {
    console.error("Player profile failed",{userId:req.user!.id,error});
    return res.status(500).json({success:false,message:"Your profile could not be loaded."});
  }
});

router.get("/user/play-history", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const type = String(req.query.type || "games");
  if (type !== "games" && type !== "learn") return res.status(400).json({ success: false, message: "Choose CeduGames or CEDU-LEARN history." });
  const requestedPage = Number.parseInt(String(req.query.page || "1"), 10);
  const requestedLimit = Number.parseInt(String(req.query.limit || "10"), 10);
  const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit = Number.isFinite(requestedLimit) ? Math.min(25, Math.max(1, requestedLimit)) : 10;
  const offset = (page - 1) * limit;
  const [count, result] = type === "games" ? await Promise.all([
    pool.query("SELECT COUNT(*)::int total FROM gameplay_attempts WHERE user_id=$1 AND level_id IS NOT NULL", [req.user!.id]),
    pool.query(`SELECT a.id,a.score_percent,a.correct_answers,a.total_questions,a.passed,a.xp_awarded,a.created_at,
      l.name level_name,l.level_number,c.name category_name,g.name age_group_name
      FROM gameplay_attempts a JOIN game_levels l ON l.id=a.level_id
      JOIN game_categories c ON c.id=l.category_id JOIN age_groups g ON g.id=c.age_group_id
      WHERE a.user_id=$1 ORDER BY a.created_at DESC,a.id DESC LIMIT $2 OFFSET $3`, [req.user!.id, limit, offset]),
  ]) : await Promise.all([
    pool.query("SELECT COUNT(*)::int total FROM gameplay_attempts WHERE user_id=$1 AND learning_level_id IS NOT NULL", [req.user!.id]),
    pool.query(`SELECT a.id,a.score_percent,a.correct_answers,a.total_questions,a.passed,a.xp_awarded,a.created_at,
      level.title level_name,level.sort_order level_number,program.title program_name,
      COALESCE(topic.title,subject.title,grade.title,section.title,'CEDU-LEARN') category_name,
      CONCAT_WS(' / ',section.title,grade.title,subject.title,topic.title) learning_path
      FROM gameplay_attempts a JOIN learning_items level ON level.id=a.learning_level_id AND level.item_type='level'
      JOIN learning_programs program ON program.id=level.program_id
      LEFT JOIN learning_items topic ON topic.id=level.parent_id
      LEFT JOIN learning_items subject ON subject.id=topic.parent_id
      LEFT JOIN learning_items grade ON grade.id=subject.parent_id
      LEFT JOIN learning_items section ON section.id=grade.parent_id
      WHERE a.user_id=$1 ORDER BY a.created_at DESC,a.id DESC LIMIT $2 OFFSET $3`, [req.user!.id, limit, offset]),
  ]);
  const total = Number(count.rows[0]?.total || 0);
  return res.json({ success: true, type, history: result.rows, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
});

router.patch("/user/profile", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const validation=UpdateProfileSchema.safeParse(req.body);
  if(!validation.success)return res.status(400).json({success:false,errors:validation.error.issues});
  const d=validation.data;
  try {
    const result=await pool.query(`WITH updated AS (
      UPDATE users SET name=$1,username=$2,age=$3,updated_at=NOW() WHERE id=$4 AND role='user' RETURNING *
    ) SELECT u.id,u.name,u.username,COALESCE(parent.email,u.email) email,u.age,u.profile_image_url,u.total_xp,u.coins_count,u.lives_remaining,u.is_verified,u.is_oauth,u.parent_user_id,(u.parent_user_id IS NULL) "isPrimary",u.created_at,u.updated_at
      FROM updated u LEFT JOIN users parent ON parent.id=u.parent_user_id`,
      [d.name,d.username,d.age,req.user!.id]);
    await logActivity({eventType:"user.profile_updated",title:"Profile updated",description:`${d.name} updated their player profile`,actorId:req.user!.id,actorName:d.name});
    return res.json({success:true,message:"Profile updated successfully.",user:result.rows[0]});
  } catch(error:any) {
    if(error.code==="23505")return res.status(409).json({success:false,message:"That username is already in use."});
    console.error("Player profile update failed",{userId:req.user!.id,error});
    return res.status(500).json({success:false,message:"Your profile could not be updated."});
  }
});

const preferenceSchema = z.object({ ageGroupId: z.string().uuid(), categoryId: z.string().uuid() });
const childProfileSchema = z.object({ name: z.string().trim().min(2).max(120), age: z.number().int().min(1).max(25) });

router.get("/user/profiles", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const accountId = req.user!.accountId || req.user!.id;
  const result = await pool.query(
    `SELECT u.id,u.name,u.username,u.age,u.profile_image_url,u.total_xp,u.coins_count,u.lives_remaining,
            u.parent_user_id,(u.id=$1) is_primary,COUNT(a.id)::int attempts,MAX(a.created_at) last_played
     FROM users u LEFT JOIN gameplay_attempts a ON a.user_id=u.id
     WHERE u.id=$1 OR u.parent_user_id=$1
     GROUP BY u.id ORDER BY (u.id=$1) DESC,u.created_at`,
    [accountId],
  );
  return res.json({ success: true, accountId, profiles: result.rows, childCount: result.rows.filter((row: { is_primary: boolean }) => !row.is_primary).length });
});

router.post("/user/profiles", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const parsed = childProfileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Enter valid child details." });
  const accountId = req.user!.accountId || req.user!.id;
  const id = crypto.randomUUID();
  const slug = parsed.data.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 20) || "player";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const account = await client.query("SELECT id FROM users WHERE id=$1 AND parent_user_id IS NULL FOR UPDATE", [accountId]);
    if (!account.rows[0]) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, message: "Household account not found." }); }
    const count = await client.query("SELECT COUNT(*)::int total FROM users WHERE parent_user_id=$1", [accountId]);
    if (Number(count.rows[0].total) >= 10) { await client.query("ROLLBACK"); return res.status(409).json({ success: false, message: "An account can have up to 10 child profiles." }); }
    const result = await client.query(
      `INSERT INTO users(id,name,username,email,age,role,is_verified,parent_user_id,password,coins_count)
       VALUES($1,$2,$3,$4,$5,'user',true,$6,NULL,0)
       RETURNING id,name,username,age,profile_image_url,total_xp,coins_count,lives_remaining,parent_user_id,false is_primary`,
      [id, parsed.data.name, `${slug}_${id.slice(0, 8)}`, `child.${id}@profiles.cedugames.local`, parsed.data.age, accountId],
    );
    await client.query("COMMIT");
    logActivity({ eventType: "profile.child_created", title: "Child profile added", description: `${parsed.data.name} was added to a household`, actorId: accountId, actorName: parsed.data.name, metadata: { profileId: id } }).catch((error) => console.error("Child profile activity log failed", { profileId: id, error }));
    return res.status(201).json({ success: true, message: `${parsed.data.name}'s profile is ready.`, profile: result.rows[0] });
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
});

router.patch("/user/profiles/:id", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  if (!z.string().uuid().safeParse(req.params.id).success) return res.status(400).json({ success: false, message: "Invalid child profile." });
  const parsed = childProfileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Enter valid child details." });
  const accountId = req.user!.accountId || req.user!.id;
  const result = await pool.query(`UPDATE users SET name=$1,age=$2,updated_at=NOW() WHERE id=$3 AND parent_user_id=$4 RETURNING id,name,username,age,profile_image_url,total_xp,coins_count,lives_remaining,parent_user_id,false is_primary`, [parsed.data.name, parsed.data.age, req.params.id, accountId]);
  if (!result.rows[0]) return res.status(404).json({ success: false, message: "Child profile not found." });
  return res.json({ success: true, message: "Child profile updated.", profile: result.rows[0] });
});

router.post("/user/profiles/:id/delete-otp", verifyPlayerToken, sensitiveLimiter, async (req: AuthenticatedRequest, res) => {
  const childId = String(req.params.id || "");
  if (!z.string().uuid().safeParse(childId).success) return res.status(400).json({ success: false, message: "Invalid child profile." });
  const accountId = req.user!.accountId || req.user!.id;

  try {
    const policy = await pool.query("SELECT require_child_deletion_otp FROM account_access_policy WHERE id=1");
    if (!policy.rows[0]) return res.status(503).json({ success: false, message: "Account access policy is unavailable." });
    if (!policy.rows[0].require_child_deletion_otp) return res.status(409).json({ success: false, code: "CHILD_DELETE_OTP_DISABLED", message: "Email code verification is disabled. Confirm deletion to continue." });
    const result = await pool.query(
      `SELECT parent.email FROM users child
       JOIN users parent ON parent.id=child.parent_user_id
       WHERE child.id=$1 AND child.parent_user_id=$2 AND parent.role='user'`,
      [childId, accountId],
    );
    const email = result.rows[0]?.email;
    if (!email) return res.status(404).json({ success: false, message: "Child profile not found." });

    const otp = generateOtp();
    const purpose = "child_delete";
    const saved = await pool.query(
      `INSERT INTO otps(email,otp_code,purpose,expires_at)
       VALUES($1,$2,$3,NOW()+INTERVAL '15 minutes')
       ON CONFLICT(email,purpose) DO UPDATE SET otp_code=EXCLUDED.otp_code,expires_at=EXCLUDED.expires_at,
         is_used=false,failed_attempts=0,created_at=NOW()
       WHERE otps.created_at <= NOW()-INTERVAL '60 seconds' RETURNING id`,
      [email, hashOtp(email, `${purpose}:${childId}`, otp), purpose],
    );
    if (!saved.rowCount) return res.status(429).json({ success: false, message: "Wait 60 seconds before requesting another deletion code." });

    try {
      await SendOtp(email, otp, purpose);
    } catch (error) {
      await pool.query("DELETE FROM otps WHERE id=$1", [saved.rows[0].id]).catch(() => undefined);
      throw error;
    }

    return res.json({ success: true, message: "A deletion code was sent to the email on your account." });
  } catch (error) {
    console.error("Child deletion code could not be sent", { childId, error });
    return res.status(503).json({ success: false, message: "The deletion code could not be sent. Please try again shortly." });
  }
});

router.delete("/user/profiles/:id", verifyPlayerToken, sensitiveLimiter, async (req: AuthenticatedRequest, res) => {
  const childId = String(req.params.id || "");
  if (!z.string().uuid().safeParse(childId).success) return res.status(400).json({ success: false, message: "Invalid child profile." });
  const validation = DeleteChildProfileSchema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, message: validation.error.issues[0]?.message || "Enter the six-digit code from your email." });
  const accountId = req.user!.accountId || req.user!.id;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const account = await client.query("SELECT name,email FROM users WHERE id=$1 AND parent_user_id IS NULL AND role='user' FOR UPDATE", [accountId]);
    const child = await client.query("SELECT id,name FROM users WHERE id=$1 AND parent_user_id=$2 AND role='user' FOR UPDATE", [childId, accountId]);
    if (!account.rows[0] || !child.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Child profile not found." });
    }

    const policy = await client.query("SELECT require_child_deletion_otp FROM account_access_policy WHERE id=1");
    if (!policy.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(503).json({ success: false, message: "Account access policy is unavailable." });
    }
    if (policy.rows[0].require_child_deletion_otp) {
      if (!validation.data.otp) {
        await client.query("ROLLBACK");
        return res.status(400).json({ success: false, message: "Enter the six-digit code from your email." });
      }
      const email = normalizeEmail(account.rows[0].email);
      const purpose = "child_delete";
      const otp = hashOtp(email, `${purpose}:${childId}`, validation.data.otp);
      const saved = await client.query(
        `SELECT id FROM otps WHERE email=$1 AND purpose=$2 AND otp_code=$3 AND is_used=false
         AND failed_attempts<5 AND expires_at>NOW() FOR UPDATE`,
        [email, purpose, otp],
      );
      if (!saved.rows[0]) {
        await client.query(
          `UPDATE otps SET failed_attempts=failed_attempts+1
           WHERE email=$1 AND purpose=$2 AND is_used=false AND failed_attempts<5 AND expires_at>NOW()`,
          [email, purpose],
        );
        await client.query("COMMIT");
        return res.status(400).json({ success: false, message: "Invalid or expired deletion code." });
      }
      await client.query("UPDATE otps SET is_used=true WHERE id=$1", [saved.rows[0].id]);
    }

    await client.query("DELETE FROM users WHERE id=$1 AND parent_user_id=$2", [childId, accountId]);
    await client.query("COMMIT");
    await logActivity({ eventType: "profile.child_deleted", title: "Child profile deleted", description: `${account.rows[0].name} deleted ${child.rows[0].name}'s profile`, actorId: accountId, actorName: account.rows[0].name, metadata: { profileId: childId } })
      .catch((error) => console.error("Child profile deletion activity log failed", { childId, error }));
    return res.json({ success: true, message: `${child.rows[0].name}'s profile and learning data were deleted.` });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Child profile deletion failed", { childId, error });
    return res.status(500).json({ success: false, message: "The child profile could not be deleted." });
  } finally {
    client.release();
  }
});

router.get("/user/dashboard-bootstrap", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const retentionDays = await getActivityRetentionDays();
  const [player, preferences, notifications] = await Promise.all([
    pool.query(
      `SELECT u.id,u.name,u.username,COALESCE(parent.email,u.email) email,u.profile_image_url,u.coins_count,u.lives_remaining,u.parent_user_id,
              s.max_lives,s.passing_score_percent,s.refill_coin_cost
       FROM users u CROSS JOIN gameplay_settings s LEFT JOIN users parent ON parent.id=u.parent_user_id
       WHERE u.id=$1 AND s.id=1`,
      [req.user!.id],
    ),
    pool.query("SELECT age_group_id,category_id,updated_at FROM player_preferences WHERE user_id=$1", [req.user!.id]),
    pool.query(
      `SELECT COUNT(*)::int unread_count
       FROM notifications n
       CROSS JOIN users u
       LEFT JOIN notification_reads nr ON nr.notification_id=n.id AND nr.user_id=u.id
       WHERE u.id=$1 AND n.published_at<=NOW() AND n.published_at >= NOW() - ($2 * INTERVAL '1 day')
         AND (n.audience='all' OR (n.audience='verified' AND u.is_verified=true)
           OR (n.audience='unverified' AND u.is_verified=false))
         AND nr.user_id IS NULL`,
      [req.user!.id, retentionDays],
    ),
  ]);
  if (!player.rows[0]) return res.status(404).json({ success: false, message: "Player not found." });
  const preference = preferences.rows[0];
  return res.json({
    success: true,
    user: {
      id: player.rows[0].id,
      name: player.rows[0].name,
      username: player.rows[0].username,
      email: player.rows[0].email,
      profile_image_url: player.rows[0].profile_image_url,
      isPrimary: !player.rows[0].parent_user_id,
    },
    wallet: {
      coins_count: player.rows[0].coins_count,
      lives_remaining: player.rows[0].lives_remaining,
      max_lives: player.rows[0].max_lives,
      passing_score_percent: player.rows[0].passing_score_percent,
      refill_coin_cost: player.rows[0].refill_coin_cost,
    },
    unreadCount: Number(notifications.rows[0]?.unread_count || 0),
    learningSelection: preference
      ? { ageGroupId: preference.age_group_id, categoryId: preference.category_id, updatedAt: preference.updated_at }
      : null,
  });
});
router.get("/user/preferences", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const result = await pool.query("SELECT age_group_id,category_id,updated_at FROM player_preferences WHERE user_id=$1", [req.user!.id]);
  const row = result.rows[0];
  return res.json({ success: true, learningSelection: row ? { ageGroupId: row.age_group_id, categoryId: row.category_id, updatedAt: row.updated_at } : null });
});
router.put("/user/preferences/learning-selection", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const parsed = preferenceSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid age group and category." });
  const d = parsed.data;
  const hierarchy = await pool.query("SELECT 1 FROM game_categories WHERE id=$1 AND age_group_id=$2", [d.categoryId, d.ageGroupId]);
  if (!hierarchy.rowCount) return res.status(400).json({ success: false, message: "That category does not belong to the selected age group." });
  const result = await pool.query(`INSERT INTO player_preferences(user_id,age_group_id,category_id) VALUES($1,$2,$3)
    ON CONFLICT(user_id) DO UPDATE SET age_group_id=EXCLUDED.age_group_id,category_id=EXCLUDED.category_id,updated_at=NOW()
    RETURNING age_group_id,category_id,updated_at`, [req.user!.id, d.ageGroupId, d.categoryId]);
  return res.json({ success: true, learningSelection: { ageGroupId: result.rows[0].age_group_id, categoryId: result.rows[0].category_id, updatedAt: result.rows[0].updated_at } });
});

router.post("/user/register", sensitiveLimiter, async (req, res) => {
  const validation = RegisterUserSchema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.issues });
  const { name, password, age } = validation.data;
  const referralCode = validation.data.referralCode?.trim().toUpperCase();
  const email = normalizeEmail(validation.data.email);
  const emailPolicyError = await validateNewAccountEmail(email);
  if (emailPolicyError) return res.status(emailPolicyError.status).json({ success: false, message: emailPolicyError.message });
  const phone = normalizePhone(validation.data.phone);
  if (!/^\+?[1-9]\d{6,14}$/.test(phone)) return res.status(400).json({ success: false, message: "Enter a valid phone number." });
  const username = validation.data.username.trim().toLowerCase();
  const accessPolicyResult = await pool.query("SELECT require_player_email_verification FROM account_access_policy WHERE id=1");
  if (!accessPolicyResult.rows[0]) return res.status(503).json({ success: false, message: "Account access policy is unavailable." });
  const requiresVerification = Boolean(accessPolicyResult.rows[0].require_player_email_verification);
  const otp = generateOtp();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let referrerId: string | null = null;
    if (referralCode) {
      const enabled = await client.query("SELECT is_enabled FROM referral_settings WHERE id=1");
      if (enabled.rows[0]?.is_enabled) {
        const referrer = await client.query("SELECT id FROM users WHERE referral_code=$1 AND role='user' AND parent_user_id IS NULL", [referralCode]);
        if (!referrer.rows[0]) {
          await client.query("ROLLBACK");
          return res.status(400).json({ success: false, message: "That referral code is not valid." });
        }
        referrerId = referrer.rows[0].id;
      }
    }
    const hashedPassword = await hashPassword(password);
    const user = await client.query(
      `INSERT INTO users (name, username, email, phone, password, age, is_verified, coins_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7,100) RETURNING id,name,username,email,phone,role,is_verified`,
      [name.trim(), username, email, phone, hashedPassword, age, false],
    );
    if (referrerId) await client.query("INSERT INTO referrals(referrer_id,referred_user_id,referral_code) VALUES($1,$2,$3)", [referrerId,user.rows[0].id,referralCode]);
    const savedOtp = await client.query(
      `INSERT INTO otps(email,otp_code,purpose,expires_at) VALUES($1,$2,'register',NOW()+INTERVAL '15 minutes')
       ON CONFLICT(email,purpose) DO UPDATE SET otp_code=EXCLUDED.otp_code,expires_at=EXCLUDED.expires_at,is_used=false,failed_attempts=0,created_at=NOW()
       RETURNING id`,
      [email, hashOtp(email, "register", otp)],
    );
    await client.query("COMMIT");
    let verificationEmailSent = false;
    try {
      await SendOtp(email, otp, "register");
      verificationEmailSent = true;
    } catch (emailError) {
      // Account creation must remain available while the email provider is down.
      console.error("Registration verification email could not be sent", emailError);
      await pool.query("DELETE FROM otps WHERE id=$1", [savedOtp.rows[0].id]).catch((cleanupError: unknown) => {
        console.error("Failed registration OTP could not be cleared", cleanupError);
      });
    }
    await logActivity({
      eventType: "user.registered",
      title: "New user registered",
      description: `${user.rows[0].name} joined the platform`,
      actorId: user.rows[0].id,
      actorName: user.rows[0].name,
      metadata: { username: user.rows[0].username, verificationRequired: requiresVerification, verificationEmailSent },
    }).catch((activityError) => console.error("Registration activity could not be recorded", activityError));
    return res.status(201).json({
      success: true,
      requiresVerification,
      verificationEmailSent,
      message: requiresVerification
        ? verificationEmailSent
          ? "Registration successful. Verify your email before logging in."
          : "Registration successful, but the verification email could not be sent. Try again later before logging in."
        : verificationEmailSent
          ? "Registration successful. You can log in now; email verification is optional."
          : "Registration successful. You can log in now; email verification is optional and can be completed later.",
      user: user.rows[0],
    });
  } catch (error: any) {
    await client.query("ROLLBACK");
    if (error?.code === "23505") return res.status(409).json({ success: false, message: "Email, phone number, or username is already registered." });
    console.error("Registration failed", error);
    return res.status(500).json({ success: false, message: "Registration could not be completed." });
  } finally { client.release(); }
});

router.post("/login", sensitiveLimiter, async (req, res) => {
  const validation = UserLoginSchema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.issues });
  const identifier = validation.data.identifier.trim();
  const email = normalizeEmail(identifier);
  const phone = normalizePhone(identifier);
  try {
    const result = await pool.query(
      `SELECT u.id,u.name,u.username,u.email,u.phone,u.password,u.role,u.is_verified,u.is_active,u.profile_image_url,u.token_version,
              p.require_player_email_verification
       FROM users u CROSS JOIN account_access_policy p
       WHERE u.parent_user_id IS NULL AND (lower(u.email)=$1 OR u.phone=$2) AND p.id=1 LIMIT 1`,
      [email, phone],
    );
    const user = result.rows[0];
    const matches = user?.password ? await comparePassword(validation.data.password, user.password) : false;
    if (!matches) return res.status(401).json({ success: false, message: "Invalid email or phone number or password." });
    if (!user.is_active) return res.status(403).json({ success: false, code: "ACCOUNT_SUSPENDED", message: "This account has been suspended. Contact Cedu support for help." });
    if (user.require_player_email_verification && !user.is_verified) return res.status(403).json({ success: false, code: "EMAIL_NOT_VERIFIED", email: user.email, message: "Verify your email before signing in." });
    await logActivity({ eventType: "user.signed_in", title: "User signed in", description: `${user.name} signed in`, actorId: user.id, actorName: user.name });
    return res.json({ success: true, message: "Sign in successful.", token: signSession(user), user: { id: user.id, name: user.name, username: user.username, email: user.email, phone: user.phone, role: user.role, profile_image_url: user.profile_image_url } });
  } catch (error) {
    console.error("Login failed", error);
    return res.status(500).json({ success: false, message: "Sign in could not be completed." });
  }
});

router.post("/google", sensitiveLimiter, async (req, res, next) => {
  const validation = GoogleAuthSchema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.issues });
  if (!env.GOOGLE_CLIENT_ID) return res.status(503).json({ success: false, message: "Google authentication is not configured." });
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: validation.data.idToken, audience: env.GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    if (!payload?.email || !payload.email_verified) return res.status(400).json({ success: false, message: "Google email is not verified." });
    const email = normalizeEmail(payload.email);
    const existingAccount = await pool.query("SELECT id,is_active FROM users WHERE lower(email)=$1 AND role='user' AND parent_user_id IS NULL", [email]);
    if (existingAccount.rows[0] && !existingAccount.rows[0].is_active) return res.status(403).json({ success: false, code: "ACCOUNT_SUSPENDED", message: "This account has been suspended. Contact Cedu support for help." });
    if (!existingAccount.rowCount) {
      const emailPolicyError = await validateNewAccountEmail(email);
      if (emailPolicyError) return res.status(emailPolicyError.status).json({ success: false, message: emailPolicyError.message });
    }
    const base = email.split("@")[0]!.replace(/[^a-z0-9_]/g, "").slice(0, 25) || "player";
    const username = `${base}_${crypto.randomUUID().slice(0, 8)}`;
    const result = await pool.query(
      `INSERT INTO users(name,username,email,role,is_oauth,is_verified,coins_count) VALUES($1,$2,$3,'user',true,true,100)
       ON CONFLICT((lower(email))) DO UPDATE SET name=EXCLUDED.name,is_oauth=true,is_verified=true,updated_at=NOW()
       RETURNING id,name,username,email,role,profile_image_url,token_version`,
      [payload.name || base, username, email],
    );
    const user = result.rows[0];
    await logActivity({ eventType: "user.google_authenticated", title: "Google authentication", description: `${user.name} authenticated with Google`, actorId: user.id, actorName: user.name });
    return res.json({ success: true, message: "Google authentication successful.", token: signSession(user), user });
  } catch (error) { next(error); }
});

type OtpIssueResult =
  | { status: "sent" }
  | { status: "throttled"; retryAfterSeconds: number }
  | { status: "unavailable" };

async function issueOtp(emailValue: string, purpose: "register" | "password_reset"): Promise<OtpIssueResult> {
  const email = normalizeEmail(emailValue);
  const user = await pool.query("SELECT id,is_verified FROM users WHERE parent_user_id IS NULL AND lower(email)=$1", [email]);
  if (!user.rows[0]) return { status: "unavailable" };
  if (purpose === "register" && user.rows[0].is_verified) return { status: "unavailable" };
  const otp = generateOtp();
  const saved = await pool.query(
    `INSERT INTO otps(email,otp_code,purpose,expires_at) VALUES($1,$2,$3,NOW()+INTERVAL '15 minutes')
     ON CONFLICT(email,purpose) DO UPDATE SET otp_code=EXCLUDED.otp_code,expires_at=EXCLUDED.expires_at,is_used=false,failed_attempts=0,created_at=NOW()
     WHERE otps.created_at <= NOW()-INTERVAL '60 seconds' RETURNING id`,
    [email, hashOtp(email, purpose, otp), purpose],
  );
  if (!saved.rowCount) {
    const cooldown = await pool.query(
      `SELECT GREATEST(1,CEIL(EXTRACT(EPOCH FROM (created_at+INTERVAL '60 seconds'-NOW())))::int) retry_after_seconds
       FROM otps WHERE email=$1 AND purpose=$2`,
      [email, purpose],
    );
    if (cooldown.rows[0]) return { status: "throttled", retryAfterSeconds: Number(cooldown.rows[0].retry_after_seconds) };
    return { status: "unavailable" };
  }
  try {
    await SendOtp(email, otp, purpose);
  } catch (error) {
    // Do not leave a failed delivery under the 60-second cooldown; the user
    // needs to be able to request another code as soon as the provider works.
    await pool.query("DELETE FROM otps WHERE id=$1", [saved.rows[0].id]).catch(() => undefined);
    throw error;
  }
  return { status: "sent" };
}

router.post("/forgot-password", sensitiveLimiter, async (req, res) => {
  const validation = ForgotPasswordSchema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.issues });
  try { await issueOtp(validation.data.email, "password_reset"); }
  catch (error) { console.error("Password OTP failed", error); }
  return res.json({ success: true, message: "If the account exists, an OTP has been sent." });
});

router.post("/resend-otp", sensitiveLimiter, async (req, res) => {
  const validation = ResendOtpSchema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.issues });
  let result: OtpIssueResult;
  try {
    result = await issueOtp(validation.data.email, validation.data.purpose);
  } catch (error) {
    console.error("OTP resend failed", error);
    if (validation.data.purpose === "register") {
      return res.status(503).json({ success: false, message: "We couldn't send the verification code. Please try again shortly." });
    }
    return res.json({ success: true, message: "If the account exists, a new code was sent or will be available shortly." });
  }

  if (validation.data.purpose === "register" && result.status === "throttled") {
    return res.status(429).json({ success: false, retryAfterSeconds: result.retryAfterSeconds, message: "A code was recently requested. Check your inbox and wait before trying again." });
  }
  if (validation.data.purpose === "register" && result.status === "sent") {
    return res.json({ success: true, resendAfterSeconds: 60, message: "A new verification code was sent. Check your inbox and spam folder." });
  }
  return res.json({ success: true, message: "If the account exists, a new code was sent or will be available shortly." });
});

router.post("/verify-otp", sensitiveLimiter, async (req, res) => {
  const validation = VerifyOtpSchema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.issues });
  const { otp, purpose } = validation.data;
  const email = normalizeEmail(validation.data.email);
  const expected = hashOtp(email, purpose, otp);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT id FROM otps WHERE email=$1 AND purpose=$2 AND otp_code=$3 AND is_used=false
       AND failed_attempts<5 AND expires_at>NOW() FOR UPDATE`, [email, purpose, expected],
    );
    if (!result.rows[0]) {
      await client.query(
        `UPDATE otps SET failed_attempts=failed_attempts+1
         WHERE email=$1 AND purpose=$2 AND is_used=false AND failed_attempts<5 AND expires_at>NOW()`,
        [email, purpose],
      );
      await client.query("COMMIT");
      return res.status(400).json({ success: false, message: "Invalid or expired verification code." });
    }
    if (purpose === "register") {
      await client.query("UPDATE users SET is_verified=true,updated_at=NOW() WHERE parent_user_id IS NULL AND lower(email)=$1", [email]);
      await client.query("UPDATE otps SET is_used=true WHERE id=$1", [result.rows[0].id]);
      await client.query("COMMIT");
      return res.json({ success: true, message: "Account verified successfully. You can now log in." });
    }
    const resetToken = jwt.sign({ email, target: "recovery", otpId: result.rows[0].id }, env.JWT_SECRET, {
      expiresIn: "15m", issuer: "cedugames-api", audience: "cedugames-recovery",
    });
    await client.query("COMMIT");
    return res.json({ success: true, message: "OTP verified successfully.", resetToken });
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
});

router.post("/reset-password", sensitiveLimiter, async (req, res) => {
  const validation = ResetPasswordSchema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.issues });
  const token = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : "";
  if (!token) return res.status(401).json({ success: false, message: "Missing recovery session token." });
  let decoded: { email: string; target: string; otpId: string };
  try {
    decoded = jwt.verify(token, env.JWT_SECRET, { issuer: "cedugames-api", audience: "cedugames-recovery" }) as typeof decoded;
  } catch {
    return res.status(403).json({ success: false, message: "Invalid or expired recovery token." });
  }
  if (decoded.target !== "recovery" || typeof decoded.email !== "string" || typeof decoded.otpId !== "string") {
    return res.status(403).json({ success: false, message: "Invalid recovery token." });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const consumed = await client.query("UPDATE otps SET is_used=true WHERE id=$1 AND email=$2 AND purpose='password_reset' AND is_used=false AND expires_at>NOW() RETURNING id", [decoded.otpId, decoded.email]);
    if (!consumed.rows[0]) { await client.query("ROLLBACK"); return res.status(403).json({ success: false, message: "Recovery token was already used or expired." }); }
    const account = await client.query("SELECT id,role FROM users WHERE parent_user_id IS NULL AND lower(email)=$1 FOR UPDATE", [decoded.email]);
    if (!account.rows[0]) { await client.query("ROLLBACK"); return res.status(403).json({ success: false, message: "This account can no longer be recovered. Contact support." }); }
    if (account.rows[0].role === "admin" && validation.data.newPassword.length < 10) {
      await client.query("ROLLBACK");
      return res.status(400).json({ success: false, message: "Admin passwords must contain at least 10 characters." });
    }
    await client.query("UPDATE users SET password=$1,token_version=token_version+1,updated_at=NOW() WHERE id=$2", [await hashPassword(validation.data.newPassword), account.rows[0].id]);
    await client.query("COMMIT");
    return res.json({ success: true, message: "Password reset successful. You can now log in." });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    console.error("Password reset failed", error);
    return res.status(500).json({ success: false, message: "Password reset could not be completed. Please try again." });
  }
  finally { client.release(); }
});

router.post("/update-password", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const validation = UpdatePassword.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.issues });
  const accountId = req.user!.accountId || req.user!.id;
  const user = await pool.query("SELECT password FROM users WHERE id=$1", [accountId]);
  if (!user.rows[0]?.password || !(await comparePassword(validation.data.currentPassword, user.rows[0].password))) return res.status(401).json({ success: false, message: "Current password is incorrect." });
  await pool.query("UPDATE users SET password=$1,token_version=token_version+1,updated_at=NOW() WHERE id=$2", [await hashPassword(validation.data.newPassword), accountId]);
  return res.json({ success: true, message: "Password updated successfully. Sign in again on other devices." });
});

export default router;
