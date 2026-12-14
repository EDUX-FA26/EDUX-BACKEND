"use strict";

const express = require("express");
const router = express.Router();
const payosController = require("./payos.controller");

// Webhook endpoint (PayOS posts to /api/payments/webhook or /api/payments/payos/webhook)
router.post("/webhook", payosController.webhookHandler);
router.post("/payos/webhook", payosController.webhookHandler);

router.post("/checkout", (_req, res) => res.status(410).json({
  success: false, message: "Public campus registration is closed",
}));

module.exports = router;
