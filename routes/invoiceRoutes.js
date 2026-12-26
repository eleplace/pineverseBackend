import express from "express";
import fs from "node:fs";
import path from "node:path";
import multer from "multer";
import {
  createInvoice,
  getInvoiceById,
  getInvoices,
  updateInvoice,
  uploadInvoicePdf,
} from "../controllers/invoiceController.js";

const router = express.Router();
const invoiceDirectory = path.join(process.cwd(), "uploads", "invoices");
fs.mkdirSync(invoiceDirectory, { recursive: true });

const invoiceStorage = multer.diskStorage({
  destination: (_req, _file, callback) => callback(null, invoiceDirectory),
  filename: (req, _file, callback) => callback(null, `${req.params.invoiceNumber}.pdf`),
});
const invoiceUpload = multer({
  storage: invoiceStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (file.mimetype === "application/pdf") return callback(null, true);
    return callback(new Error("Invoice upload must be a PDF."));
  },
});

const validateInvoiceNumber = (req, res, next) => {
  if (!/^INV-[A-Za-z0-9_-]{1,48}$/.test(String(req.params.invoiceNumber || ""))) {
    return res.status(400).json({ error: "Invalid invoice number." });
  }
  next();
};

router.post("/upload/:invoiceNumber", validateInvoiceNumber, invoiceUpload.single("file"), uploadInvoicePdf);
router.post("/", createInvoice);
router.get("/", getInvoices);
router.get("/user/:userId", getInvoices);
router.get("/:invoiceId", getInvoiceById);
router.patch("/:invoiceId", updateInvoice);

export default router;

export const legacyInvoiceRoutes = express.Router();
legacyInvoiceRoutes.post("/", createInvoice);
