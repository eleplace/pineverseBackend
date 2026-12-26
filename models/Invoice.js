import mongoose from "mongoose";

const invoiceSchema = new mongoose.Schema(
  {
    invoiceNumber: { type: String, required: true, trim: true, unique: true },
    customerName: { type: String, required: true, trim: true },
    customerNumber: { type: String, default: "", trim: true },
    jobId: { type: String, required: true, index: true },
    bidId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    senderId: { type: String, required: true },
    receiverId: { type: String, required: true },
    pdfPath: { type: String, required: true, trim: true },
    totalAmount: { type: Number, min: 0 },
    amount: { type: Number, required: true, min: 0 },
    balanceAmount: { type: Number, min: 0 },
    paymentId: { type: String, required: true, unique: true },
    razorpayOrderId: { type: String, required: true },
  },
  { timestamps: true },
);

invoiceSchema.index({ userId: 1, createdAt: -1 });
invoiceSchema.index({ bidId: 1, jobId: 1, createdAt: -1 });

const Invoice = mongoose.models.Invoice || mongoose.model("Invoice", invoiceSchema);

export default Invoice;
