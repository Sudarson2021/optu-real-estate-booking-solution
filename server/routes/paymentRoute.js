const express = require("express");
const crypto = require("crypto");
const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();
const router = express.Router();

const ALLOWED_CURRENCIES = new Set(["USDT"]);

function isNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function isValidAmount(v) {
  return Number.isFinite(v) && v > 0;
}

// EVM address validation: 0x + 40 hex chars
function isValidAddress(address) {
  return typeof address === "string" && /^0x[a-fA-F0-9]{40}$/.test(address);
}

function newIntentId() {
  return "pi_" + crypto.randomBytes(12).toString("hex");
}

/**
 * POST /api/payments/create-intent
 * Body:
 * {
 *   "propertyId": "string",
 *   "userId": "string",
 *   "amount": 500,
 *   "address": "0x...",
 *   "currency": "USDT"
 * }
 *
 * Optional header: Idempotency-Key
 */
router.post("/create-intent", async (req, res) => {
  try {
    const { propertyId, userId, amount, address, currency } = req.body ?? {};
    const idempotencyKey = req.header("Idempotency-Key") || null;

    // 1) Validate input
    const errors = [];
    if (!isNonEmptyString(propertyId)) errors.push("propertyId is required (string).");
    if (!isNonEmptyString(userId)) errors.push("userId is required (string).");
    if (!isValidAmount(amount)) errors.push("amount must be a positive number.");
    if (!isNonEmptyString(currency)) errors.push("currency is required (string).");
    if (isNonEmptyString(currency) && !ALLOWED_CURRENCIES.has(currency)) {
      errors.push(`currency must be one of: ${Array.from(ALLOWED_CURRENCIES).join(", ")}`);
    }
    if (!isValidAddress(address)) {
      errors.push("address must be a valid 0x... address (40 hex chars).");
    }

    if (errors.length) {
      return res.status(400).json({ ok: false, message: "Validation failed", errors });
    }

    // 2) Idempotency protection (prevents duplicates on retries)
    if (idempotencyKey) {
      const existingIdem = await prisma.paymentIntent.findFirst({
        where: { userId, propertyId, idempotencyKey },
      });
      if (existingIdem) {
        return res.status(200).json({ ok: true, idempotent: true, intent: existingIdem });
      }
    }

    // 3) Check if user already paid for the same property (duplicate prevention)
    const existing = await prisma.paymentIntent.findFirst({
      where: { userId, propertyId },
      orderBy: { createdAt: "desc" },
    });

    // If already succeeded, block new payment
    if (existing?.status === "SUCCEEDED") {
      return res.status(409).json({
        ok: false,
        code: "ALREADY_PAID",
        message: "User already paid booking fee for this property.",
        existingIntent: existing,
      });
    }

    // If there is a created/pending intent, reuse it (avoid duplicates)
    if (existing && (existing.status === "CREATED" || existing.status === "PENDING")) {
      // enforce consistency (optional but good)
      if (
        existing.amount !== amount ||
        existing.currency !== currency ||
        existing.address.toLowerCase() !== address.toLowerCase()
      ) {
        return res.status(409).json({
          ok: false,
          code: "INTENT_EXISTS_MISMATCH",
          message: "Existing intent exists but payload differs (amount/currency/address).",
          existingIntent: existing,
        });
      }

      return res.status(200).json({ ok: true, reused: true, intent: existing });
    }

    // 4) Create and store new intent + status
    const intent = await prisma.paymentIntent.create({
      data: {
        intentId: newIntentId(),
        propertyId,
        userId,
        amount,
        address,
        currency,
        status: "CREATED",
        idempotencyKey,
      },
    });

    return res.status(201).json({ ok: true, intent });
  } catch (err) {
    console.error("create-intent error:", err);
    return res.status(500).json({
      ok: false,
      message: "Internal server error",
    });
  }
});

module.exports = { paymentRoute: router };
