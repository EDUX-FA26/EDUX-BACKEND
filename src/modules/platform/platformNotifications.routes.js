"use strict";

const express = require("express");
const { pool } = require("../../config/db.config");

// Mounted after platform authentication and authorization in platform.routes.
const router = express.Router();
const scope = "user_id = $1 AND notification_scope = 'platform' AND school_id IS NULL";

router.get("/", async (req, res, next) => {
  try {
    const requestedPage = Number(req.query.page);
    const requestedLimit = Number(req.query.limit);
    const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? Math.min(requestedPage, 1000000) : 1;
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 20;
    const userId = req.platformAdmin.userId;
    const [count, items] = await Promise.all([
      pool.query(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE NOT is_read) AS unread FROM notifications WHERE ${scope}`, [userId]),
      pool.query(`SELECT id, title, message, type, is_read, read_at, created_at FROM notifications WHERE ${scope} ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [userId, limit, (page - 1) * limit]),
    ]);
    res.json({ success: true, data: items.rows, unread_count: Number(count.rows[0].unread), pagination: { page, limit, total: Number(count.rows[0].total) } });
  } catch (error) { next(error); }
});

router.put("/read-all", async (req, res, next) => {
  try {
    const result = await pool.query(`UPDATE notifications SET is_read = true, read_at = NOW(), updated_at = NOW() WHERE ${scope} AND NOT is_read`, [req.platformAdmin.userId]);
    res.json({ success: true, count: result.rowCount });
  } catch (error) { next(error); }
});

router.put("/:id/read", async (req, res, next) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid notification ID" });
  }
  try {
    const result = await pool.query(`UPDATE notifications SET is_read = true, read_at = COALESCE(read_at, NOW()), updated_at = NOW() WHERE ${scope} AND id = $2 RETURNING id`, [req.platformAdmin.userId, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ success: false, message: "Notification not found" });
    return res.json({ success: true });
  } catch (error) { return next(error); }
});

module.exports = router;
