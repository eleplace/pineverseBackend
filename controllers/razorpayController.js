import crypto from "node:crypto";
import Razorpay from "razorpay";

export const getRazorpayConfig = () => {
  const mode = String(process.env.PAYMENT_MODE || "test").trim().toLowerCase();
  if (mode !== "test" && mode !== "live") {
    const error = new Error("PAYMENT_MODE must be either test or live.");
    error.statusCode = 500;
    error.code = "RAZORPAY_CONFIG_INVALID";
    throw error;
  }
  const prefix = mode === "test" ? "RAZORPAY_TEST" : "RAZORPAY_LIVE";
  const keyId = process.env[`${prefix}_KEY_ID`];
  const keySecret = process.env[`${prefix}_KEY_SECRET`];
  const expectedKeyPrefix = mode === "test" ? "rzp_test_" : "rzp_live_";
  if (!keyId || !keySecret || !keyId.startsWith(expectedKeyPrefix)) {
    const error = new Error(`Razorpay ${mode} credentials are not configured safely.`);
    error.statusCode = 503;
    error.code = "RAZORPAY_CONFIG_MISSING";
    error.mode = mode;
    throw error;
  }
  return { mode, keyId, keySecret };
};

export const getRazorpayClient = () => {
  const { keyId, keySecret } = getRazorpayConfig();
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
};

export const createRazorpayOrder = async (req, res) => {
  if (req.method !== "POST") {
    res.set("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }

  const { amount, currency = "INR", receipt } = req.body || {};
  if (!Number.isSafeInteger(amount) || amount < 100) {
    return res.status(400).json({ error: "Amount must be an integer of at least 100 paise." });
  }
  if (currency !== "INR") {
    return res.status(400).json({ error: "Only INR payments are supported." });
  }
  if (receipt !== undefined && (typeof receipt !== "string" || receipt.length > 40)) {
    return res.status(400).json({ error: "Receipt must be a string of at most 40 characters." });
  }

  try {
    const razorpay = getRazorpayClient();
    const order = await razorpay.orders.create({
      amount,
      currency,
      receipt: receipt || `pineverse_${Date.now()}`,
    });
    const config = getRazorpayConfig();
    return res.status(200).json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: config.keyId,
      mode: config.mode,
    });
  } catch (error) {
    const statusCode = error?.statusCode || error?.status;
    const providerError = error?.error || {};
    const providerCode = providerError?.code || error?.code;
    const providerDescription = providerError?.description || error?.description || error?.message;

    // Log the provider's reason for the live backend logs, but never log credentials.
    console.error("Razorpay order creation failed:", {
      statusCode: statusCode || null,
      code: providerCode || null,
      description: providerDescription || "Unknown Razorpay error",
    });

    if (providerCode === "RAZORPAY_CONFIG_MISSING") {
      return res.status(503).json({
        error: error?.mode === "live"
          ? "Live mode is active, but its live key pair is missing. Configure RAZORPAY_LIVE_KEY_ID and RAZORPAY_LIVE_KEY_SECRET on the backend host."
          : "Demo test mode is active, but test keys are missing. Add RAZORPAY_TEST_KEY_ID and RAZORPAY_TEST_KEY_SECRET to the backend .env file, then restart the backend. Real live keys cannot be used for demo payments.",
      });
    }
    if (statusCode === 401) {
      return res.status(401).json({
        error: "Razorpay rejected the backend credentials. Check that the key ID and secret are a matching pair in the same mode.",
      });
    }
    if (statusCode === 400 || statusCode === 422) {
      return res.status(400).json({
        error: "Razorpay rejected the order details. Check the order amount and backend logs.",
      });
    }
    return res.status(500).json({ error: "Unable to create a Razorpay order." });
  }
};

export const verifyRazorpayPayment = async (req, res) => {
  if (req.method !== "POST") {
    res.set("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }

  const {
    razorpay_order_id: orderId,
    razorpay_payment_id: paymentId,
    razorpay_signature: signature,
  } = req.body || {};
  if (![orderId, paymentId, signature].every(value => typeof value === "string" && value.length > 0)) {
    return res.status(400).json({ error: "Missing payment verification fields." });
  }
  if (!/^[a-f\d]{64}$/i.test(signature)) {
    return res.status(400).json({ error: "Payment signature is invalid." });
  }

  try {
    const { keySecret: RAZORPAY_KEY_SECRET } = getRazorpayConfig();
    const expected = crypto
      .createHmac("sha256", RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest();
    const received = Buffer.from(signature, "hex");
    if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
      return res.status(400).json({ error: "Payment signature verification failed." });
    }
    return res.status(200).json({ verified: true });
  } catch (error) {
    console.error("Razorpay signature verification failed:", error.message);
    return res.status(500).json({ error: "Unable to verify the Razorpay payment." });
  }
};
