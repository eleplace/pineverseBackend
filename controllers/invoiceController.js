import crypto from "node:crypto";
import fs from "node:fs/promises";
import mongoose from "mongoose";
import path from "node:path";
import Invoice from "../models/Invoice.js";
import { getRazorpayClient, getRazorpayConfig } from "./razorpayController.js";

const cleanString = value => String(value ?? "").trim();
const uploadsDirectory = path.resolve(process.cwd(), "uploads");
const invoiceDirectory = path.join(uploadsDirectory, "invoices");

const isPdfPath = value => {
  const pdfPath = cleanString(value);
  return pdfPath.length > 0 && pdfPath.length <= 2048 && /\.pdf(?:$|[?#])/i.test(pdfPath);
};

const getPdfPath = candidate => {
  let pathname = cleanString(candidate);
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return null;
    }
  }
  if (!pathname.startsWith("/")) pathname = `/${pathname}`;
  if (!pathname.startsWith("/uploads/") || !isPdfPath(pathname)) return null;
  const absolutePath = path.resolve(uploadsDirectory, pathname.slice("/uploads/".length));
  if (!absolutePath.startsWith(`${uploadsDirectory}${path.sep}`)) return null;
  return { pathname, absolutePath };
};

const publicPdfUrl = (req, pdfPath) => {
  if (/^https?:\/\//i.test(String(pdfPath || ""))) return pdfPath;
  return `${req.protocol}://${req.get("host")}${pdfPath}`;
};

const serializeInvoice = (req, invoice) => {
  const data = typeof invoice?.toObject === "function" ? invoice.toObject() : invoice;
  return { ...data, pdfUrl: publicPdfUrl(req, data.pdfPath) };
};

export const uploadInvoicePdf = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No invoice PDF was uploaded." });
    const pdfPath = `/uploads/invoices/${req.file.filename}`;
    const attachment = {
      url: publicPdfUrl(req, pdfPath),
      path: pdfPath,
      filename: req.file.filename,
      mime: "application/pdf",
      size: req.file.size,
    };
    console.log("[invoice.upload] PDF stored", { filename: req.file.filename, path: pdfPath });
    return res.status(201).json({ success: true, attachment });
  } catch (error) {
    console.error("[invoice.upload] failed", error?.message || error);
    return res.status(500).json({ error: "Failed to store invoice PDF." });
  }
};

const findMessageForInvoice = async (invoice) => {
  const Message = mongoose.model("Message");
  return Message.findOne({
    senderId: invoice.senderId,
    receiverId: invoice.receiverId,
    "meta.bidId": invoice.bidId,
    "meta.locationId": invoice.jobId,
    "attachments.paymentId": invoice.paymentId,
    "attachments.kind": "invoice",
  });
};

const createChatMessage = async (invoice, pdfUrl) => {
  const Message = mongoose.model("Message");
  const existingMessage = await findMessageForInvoice(invoice);
  if (existingMessage) return existingMessage;

  return new Message({
    senderId: invoice.senderId,
    receiverId: invoice.receiverId,
    text: "Payment invoice attached",
    attachments: [{
      url: pdfUrl,
      filename: `${invoice.invoiceNumber}.pdf`,
      mime: "application/pdf",
      caption: `Payment invoice · ₹${invoice.amount.toFixed(2)}`,
      kind: "invoice",
      paymentId: invoice.paymentId,
    }],
    activeStatus: "accept",
    paymentStatus: "completed",
    getCurrentAmount: invoice.amount,
    status: "sent",
    isRead: false,
    meta: {
      bidId: invoice.bidId,
      jobId: invoice.jobId,
      locationId: invoice.jobId,
    },
  }).save();
};

const formatChatMessage = (message, invoice) => ({
  _id: message._id,
  senderId: message.senderId,
  receiverId: message.receiverId,
  text: message.text,
  attachments: message.attachments || [],
  timestamp: message.createdAt,
  time: message.createdAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
  status: message.status,
  activeStatus: message.activeStatus,
  negotiateAmount: message.negotiateAmount || 0,
  bidId: invoice.bidId,
  locationId: invoice.jobId,
  meta: message.meta,
});

export const createInvoice = async (req, res) => {
  try {
    console.log("[invoice.create] Request received");
    const {
      senderId,
      receiverId,
      bidId,
      invoiceNo,
      attachment,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    } = req.body || {};
    const jobId = cleanString(req.body?.jobId || req.body?.locationId);
    const userId = cleanString(req.body?.userId || senderId);
    const customerName = cleanString(req.body?.customerName);
    const customerNumber = cleanString(req.body?.customerNumber || req.body?.customerMobile);
    const invoiceNumber = cleanString(invoiceNo);
    const pdfCandidate = cleanString(req.body?.pdfPath || attachment?.path || attachment?.url);
    const pdfFile = getPdfPath(pdfCandidate);
    const amount = Number(req.body?.amount);
    const totalAmountInput = Number(req.body?.totalAmount);
    const totalAmount = Number.isFinite(totalAmountInput) && totalAmountInput > 0
      ? Math.max(amount, totalAmountInput)
      : amount;

    if (
      !senderId || !receiverId || !bidId || !jobId || !userId || !customerName ||
      !invoiceNumber || !pdfFile || attachment?.mime !== "application/pdf" ||
      !razorpayOrderId || !razorpayPaymentId ||
      !/^[a-f\d]{64}$/i.test(String(razorpaySignature || "")) ||
      !Number.isFinite(amount) || amount <= 0
    ) {
      return res.status(400).json({ error: "Valid invoice and payment details are required." });
    }

    const { keySecret } = getRazorpayConfig();
    const expectedSignature = crypto
      .createHmac("sha256", keySecret)
      .update(`${razorpayOrderId}|${razorpayPaymentId}`)
      .digest();
    const receivedSignature = Buffer.from(String(razorpaySignature), "hex");
    if (
      expectedSignature.length !== receivedSignature.length ||
      !crypto.timingSafeEqual(expectedSignature, receivedSignature)
    ) {
      return res.status(403).json({ error: "Payment could not be verified for this invoice." });
    }

    const razorpay = getRazorpayClient();
    const [payment, order] = await Promise.all([
      razorpay.payments.fetch(String(razorpayPaymentId)),
      razorpay.orders.fetch(String(razorpayOrderId)),
    ]);
    const expectedAmountPaise = Math.round(amount * 100);
    if (
      payment?.order_id !== String(razorpayOrderId) ||
      payment?.status !== "captured" ||
      order?.id !== String(razorpayOrderId) ||
      order?.status !== "paid" ||
      Number(order?.amount) !== expectedAmountPaise ||
      Number(order?.amount_paid) !== expectedAmountPaise
    ) {
      console.warn("[invoice.create] payment validation failed", {
        paymentStatus: payment?.status,
        orderStatus: order?.status,
        orderAmount: Number(order?.amount),
        orderAmountPaid: Number(order?.amount_paid),
        expectedAmountPaise,
      });
      return res.status(403).json({ error: "A captured payment for this amount is required." });
    }

    let invoice = await Invoice.findOne({ paymentId: String(razorpayPaymentId) });
    if (invoice && (
      invoice.senderId !== String(senderId) ||
      invoice.receiverId !== String(receiverId) ||
      invoice.bidId !== String(bidId) ||
      invoice.jobId !== jobId ||
      invoice.userId !== userId ||
      Number(invoice.amount) !== amount
    )) {
      return res.status(409).json({ error: "This payment is already linked to a different invoice." });
    }
    if (!invoice) {
      await fs.mkdir(invoiceDirectory, { recursive: true });
      const destinationPath = path.join(invoiceDirectory, `${invoiceNumber}.pdf`);
      if (pdfFile.absolutePath !== destinationPath) {
        await fs.rename(pdfFile.absolutePath, destinationPath);
      }
      const storedPdfPath = `/uploads/invoices/${invoiceNumber}.pdf`;
      invoice = await Invoice.create({
        invoiceNumber,
        customerName,
        customerNumber,
        jobId,
        bidId: String(bidId),
        userId,
        senderId: String(senderId),
        receiverId: String(receiverId),
        pdfPath: storedPdfPath,
        amount,
        totalAmount,
        balanceAmount: Math.max(0, totalAmount - amount),
        paymentId: String(razorpayPaymentId),
        razorpayOrderId: String(razorpayOrderId),
      });
    }

    const pdfUrl = publicPdfUrl(req, invoice.pdfPath);
    const message = await createChatMessage(invoice, pdfUrl);
    const payload = formatChatMessage(message, invoice);
    const io = req.app.get("io");
    io?.to(String(invoice.receiverId)).emit("receive_message", payload);
    io?.to(String(invoice.senderId)).emit("receive_message", payload);
    console.log("[invoice.create] Invoice stored and chat message emitted");

    return res.status(201).json({ success: true, invoice: serializeInvoice(req, invoice), message: payload });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.paymentId) {
      const invoice = await Invoice.findOne({ paymentId: String(req.body?.razorpayPaymentId) });
      if (invoice) return res.status(200).json({ success: true, duplicate: true, invoice });
    }
    console.error("[invoice.create]", error?.message || error);
    return res.status(500).json({ error: "Failed to save invoice." });
  }
};

export const getInvoices = async (req, res) => {
  try {
    const userId = cleanString(req.params.userId || req.query.userId);
    const bidId = cleanString(req.query.bidId);
    const jobId = cleanString(req.query.jobId);
    if (!userId) return res.status(400).json({ error: "userId is required." });

    const filter = {
      $or: [{ userId }, { senderId: userId }, { receiverId: userId }],
      ...(bidId ? { bidId } : {}),
      ...(jobId ? { jobId } : {}),
    };
    const invoices = await Invoice.find(filter).sort({ createdAt: -1 }).limit(100).lean();
    return res.json({ success: true, count: invoices.length, data: invoices.map(invoice => serializeInvoice(req, invoice)) });
  } catch (error) {
    console.error("[invoice.list]", error?.message || error);
    return res.status(500).json({ error: "Failed to fetch invoices." });
  }
};

export const getInvoiceById = async (req, res) => {
  try {
    const { invoiceId } = req.params;
    const userId = cleanString(req.query.userId);
    if (!mongoose.isValidObjectId(invoiceId)) {
      return res.status(400).json({ error: "Invalid invoice id." });
    }
    if (!userId) return res.status(400).json({ error: "userId is required." });

    const invoice = await Invoice.findOne({
      _id: invoiceId,
      $or: [{ userId }, { senderId: userId }, { receiverId: userId }],
    }).lean();
    if (!invoice) return res.status(404).json({ error: "Invoice not found." });
    return res.json({ success: true, data: serializeInvoice(req, invoice) });
  } catch (error) {
    console.error("[invoice.get]", error?.message || error);
    return res.status(500).json({ error: "Failed to fetch invoice." });
  }
};

export const updateInvoice = async (req, res) => {
  try {
    const { invoiceId } = req.params;
    const userId = cleanString(req.body?.userId);
    if (!mongoose.isValidObjectId(invoiceId)) {
      return res.status(400).json({ error: "Invalid invoice id." });
    }
    if (!userId) return res.status(400).json({ error: "userId is required." });

    const updates = {};
    for (const key of ["customerName", "customerNumber", "jobId", "bidId"]) {
      if (req.body?.[key] !== undefined) updates[key] = cleanString(req.body[key]);
    }
    if (req.body?.pdfPath !== undefined) {
      const pdfFile = getPdfPath(req.body.pdfPath);
      if (!pdfFile || !pdfFile.pathname.startsWith("/uploads/invoices/")) {
        return res.status(400).json({ error: "pdfPath must point to an uploaded invoice PDF." });
      }
      updates.pdfPath = pdfFile.pathname;
    }
    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: "Provide at least one invoice field to update." });
    }
    const invoice = await Invoice.findOneAndUpdate(
      { _id: invoiceId, $or: [{ userId }, { senderId: userId }, { receiverId: userId }] },
      { $set: updates },
      { new: true, runValidators: true },
    );
    if (!invoice) return res.status(404).json({ error: "Invoice not found." });
    await mongoose.model("Message").updateOne(
      {
        senderId: invoice.senderId,
        receiverId: invoice.receiverId,
        "attachments.paymentId": invoice.paymentId,
        "attachments.kind": "invoice",
      },
      {
        $set: {
          "attachments.$.url": publicPdfUrl(req, invoice.pdfPath),
          "attachments.$.filename": `${invoice.invoiceNumber}.pdf`,
          "meta.bidId": invoice.bidId,
          "meta.jobId": invoice.jobId,
          "meta.locationId": invoice.jobId,
        },
      },
    );
    return res.json({ success: true, data: serializeInvoice(req, invoice) });
  } catch (error) {
    console.error("[invoice.update]", error?.message || error);
    return res.status(500).json({ error: "Failed to update invoice." });
  }
};
