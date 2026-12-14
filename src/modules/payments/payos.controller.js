"use strict";

const { handleWebhook } = require("./payos.service");

/**
 * POST /api/payments/webhook
 */
async function webhookHandler(req, res) {
  try {
    const result = await handleWebhook(req);
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error("PayOS webhook error:", err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Payment verification failed" });
  }
}

module.exports = { webhookHandler };
