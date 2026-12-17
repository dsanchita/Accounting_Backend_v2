import mongoose from "mongoose";
import { getDatabase } from "../../../config/databases.js";

const bankTransactionSchema = new mongoose.Schema(
  {
    companyId: {
      type: String,
      required: [true, "Company ID is required"],
      index: true,
    },
    // Senior requested: date
    date: {
      type: Date,
      required: [true, "Transaction date is required"],
      index: true,
    },
    // Keeping for frontend compatibility
    transactionDate: {
      type: Date,
      index: true,
    },
    valueDate: {
      type: Date,
      default: null,
    },
    postedAt: {
      type: Date,
      default: null,
    },
    statementOrder: {
      type: Number,
      default: 0,
    },
    dedupeHash: {
      type: String,
      default: "",
      index: true,
    },
    amount: {
      type: Number,
      required: [true, "Amount is required"],
    },
    debitAmount: {
      type: Number,
      default: 0,
    },
    creditAmount: {
      type: Number,
      default: 0,
    },
    direction: {
      type: String,
      enum: ["DEBIT", "CREDIT"],
    },
    type: {
      type: String,
      enum: ["DEBIT", "CREDIT"],
      required: [true, "Type is required"],
      default: "CREDIT",
    },
    // Senior requested: referenceNo
    referenceNo: {
      type: String,
      default: "",
    },
    // Keeping for frontend compatibility
    reference: {
      type: String,
      default: "",
    },
    normalizedReference: {
      type: String,
      default: "",
      index: true,
    },
    description: {
      type: String,
      default: "",
    },
    normalizedNarration: {
      type: String,
      default: "",
      index: true,
    },
    narrationTokens: {
      type: [String],
      default: [],
    },
    extractedReferences: {
      type: [String],
      default: [],
      index: true,
    },
    bankLedgerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      index: true,
    },
    balance: {
      type: Number,
      default: null,
    },
    closingBalance: {
      type: Number,
      default: null,
    },
    originalRowData: {
      type: Object,
      default: null,
    },
    fileName: {
      type: String,
      default: "",
    },
    importBatchId: {
      type: String,
      default: "",
      index: true,
    },
    sourceRow: {
      type: Object,
      default: null,
    },
    isReconciled: {
      type: Boolean,
      default: false,
      index: true,
    },
    reconciliationStatus: {
      type: String,
      enum: ["UNMATCHED", "PARTIAL", "MATCHED"],
      default: "UNMATCHED",
      index: true,
    },
    allocatedAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    matchSuggestions: [
      {
        paymentId: String,
        score: Number,
        matchType: {
          type: String,
          enum: ["EXACT", "POTENTIAL", "PARTIAL"],
          default: "POTENTIAL",
        },
        reference: String,
        amount: Number,
        date: Date,
        narration: String,
        reasons: [String],
        failures: [String],
        sharedTokens: [String],
      },
    ],
    createdBy: {
      type: String,
      default: null,
    },
    updatedBy: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Middleware to sync date/transactionDate and reference/referenceNo
bankTransactionSchema.pre("save", function () {
  if (this.date && !this.transactionDate) this.transactionDate = this.date;
  if (this.transactionDate && !this.date) this.date = this.transactionDate;
  if (this.referenceNo && !this.reference) this.reference = this.referenceNo;
  if (this.reference && !this.referenceNo) this.referenceNo = this.reference;
});

bankTransactionSchema.index({ companyId: 1, reconciliationStatus: 1, date: -1 });
bankTransactionSchema.index({ bankLedgerId: 1, date: -1 });

export const getBankTransactionModel = async () => {
  const db = getDatabase("accounting");
  return db.models.BankTransaction || db.model("BankTransaction", bankTransactionSchema);
};
