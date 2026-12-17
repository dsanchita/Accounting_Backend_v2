import mongoose from "mongoose";
import crypto from "crypto";
import ApiResponse from "../../../utils/ApiResponse.js";
import AppError from "../../../utils/AppError.js";
import { createAuditLog } from "../../../utils/createAuditLog.js";
import { getBankTransactionModel } from "../models/BankTransaction.js";
import { getBankReconciliationAllocationModel } from "../models/BankReconciliationAllocation.js";
import { getPaymentModel } from "../models/Payment.js";
import { getInvoiceModel } from "../../Invoice/models/Invoice.js";
import { getJournalLineModel } from "../models/JournalLine.js";
import { getJournalModel } from "../models/Journal.js";
import { getBankLedgerTransactionModel } from "../models/BankLedgerTransaction.js";
import { getAccountModel } from "../models/Account.js";
import { BankReconciliationService } from "../services/bankReconciliationService.js";
import { recordPaymentForInvoice } from "../../Invoice/controllers/invoiceAccountingController.js";

const handleControllerError = (error, res) => {
  const statusCode = error?.statusCode || 500;
  return res.status(statusCode).json({
    status: error?.status || "error",
    message: error?.message || "Internal Server Error",
    origin: error?.origin || error?.name || "Error",
  });
};

const parseImportDate = (value) => BankReconciliationService.parseBankDate(value);

const round2 = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

const PLACEHOLDER_REFS = new Set(["", "-", "--", "NA", "N/A", "NIL", "NONE", "NULL"]);
const sanitizeReference = (value) => {
  const text = String(value || "").trim();
  return PLACEHOLDER_REFS.has(text.toUpperCase()) ? "" : text;
};

const getAbsoluteAmount = (value) => Math.abs(Number(value || 0));

const getAllocatedAmount = (allocations = []) =>
  allocations.reduce((sum, item) => sum + getAbsoluteAmount(item?.allocatedAmount), 0);

const getReconciliationStatus = (totalAmount, allocatedAmount) => {
  const total = getAbsoluteAmount(totalAmount);
  const allocated = Math.min(total, getAbsoluteAmount(allocatedAmount));

  if (allocated <= 0) return "UNMATCHED";
  if (allocated >= total) return "MATCHED";
  return "PARTIAL";
};

const getMonthKey = (value) => {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "unknown";
  return parsed.toISOString().slice(0, 7);
};

const createMonthlySummaryBucket = (month) => ({
  month,
  bankTransactions: {
    count: 0,
    totalAmount: 0,
    allocatedAmount: 0,
    unallocatedAmount: 0,
    matched: { count: 0, amount: 0 },
    partial: { count: 0, amount: 0 },
    unmatched: { count: 0, amount: 0 },
  },
  journalEntries: {
    count: 0,
    totalAmount: 0,
    allocatedAmount: 0,
    unallocatedAmount: 0,
    matched: { count: 0, amount: 0 },
    partial: { count: 0, amount: 0 },
    unmatched: { count: 0, amount: 0 },
  },
  allocations: {
    count: 0,
    totalAmount: 0,
  },
});

/**
 * Normalizes output for frontend compatibility
 */
const enrichBankTransaction = (tx, allocationsByBank, ledgerTxMap = new Map()) => {
  const rawAllocations = allocationsByBank.get(String(tx._id)) || [];
  const totalAmount = Math.abs(Number(tx.amount || 0));
  const sumFromAllocs = rawAllocations.reduce((sum, item) => sum + Math.abs(Number(item?.allocatedAmount || 0)), 0);
  const allocatedAmount = Math.min(totalAmount, Math.max(Math.abs(Number(tx.allocatedAmount || 0)), round2(sumFromAllocs)));

  return {
    ...tx,
    transactionDate: tx.date || tx.transactionDate,
    reference: sanitizeReference(tx.referenceNo || tx.reference),
    allocatedAmount,
    availableAmount: Math.max(0, round2(totalAmount - allocatedAmount)),
    reconciliationAllocations: rawAllocations.map((a) => {
      const ledgerTx = a.bankLedgerTransactionId ? ledgerTxMap.get(String(a.bankLedgerTransactionId)) : null;
      return {
        ...a,
        _id: String(a._id),
        bankTransactionId: String(a.bankTransactionId),
        paymentId: a.paymentId ? String(a.paymentId) : null,
        bankLedgerTransactionId: a.bankLedgerTransactionId ? String(a.bankLedgerTransactionId) : null,
        bookEntry: ledgerTx
          ? {
              _id: String(ledgerTx._id),
              journalNumber: ledgerTx.journalId?.number || "",
              date: ledgerTx.date,
              reference: ledgerTx.referenceNo || ledgerTx.journalId?.referenceNumber || "",
              narration: ledgerTx.narration || ledgerTx.journalId?.narration || "",
              transactionType: ledgerTx.transactionType,
              amount: ledgerTx.amount,
            }
          : null,
      };
    }),
  };
};

const enrichBookEntry = (ledgerTx, paymentMap, allocationsByLedger, invoiceMap, journalLinesByJournalId) => {
  const journal = ledgerTx.journalId;
  const payment = paymentMap.get(String(journal?._id));
  const allocations = (allocationsByLedger.get(String(ledgerTx._id)) || []).map(a => ({
    ...a,
    bankTransactionId: String(a.bankTransactionId),
    journalId: a.journalId ? String(a.journalId) : null,
    bankLedgerTransactionId: a.bankLedgerTransactionId ? String(a.bankLedgerTransactionId) : null,
  }));
  const totalAmount = Math.abs(Number(ledgerTx.amount || 0));
  const sumFromAllocs = allocations.reduce((sum, item) => sum + Math.abs(Number(item?.allocatedAmount || 0)), 0);
  const allocatedAmount = Math.min(totalAmount, Math.max(Math.abs(Number(ledgerTx.allocatedAmount || 0)), round2(sumFromAllocs)));
  const unreconciledAmount = Math.max(0, round2(totalAmount - allocatedAmount));
  const journalLines = (journalLinesByJournalId.get(String(journal?._id)) || []).map((line) => ({
    ...line,
    isBankLedgerLine: String(line._id) === String(ledgerTx.journalLineId),
  }));

  return {
    _id: String(ledgerTx._id),
    journalLineId: ledgerTx.journalLineId,
    journalId: journal?._id,
    paymentId: payment?._id,
    date: ledgerTx.date || journal?.date,
    amount: unreconciledAmount,
    totalAmount,
    allocatedAmount,
    unreconciledAmount,
    transactionType: ledgerTx.transactionType,
    journalNumber: journal?.number || "",
    voucherType: journal?.voucherType || "",
    reference: payment?.reference || journal?.referenceNumber || journal?.externalDocNo || "",
    description: ledgerTx.narration || journal?.narration || "",
    reconciliationStatus: ledgerTx.reconciliationStatus || "UNMATCHED",
    isReconciled: Boolean(ledgerTx.isReconciled),
    paymentDetails: payment ? {
      ...payment,
      invoice: invoiceMap.get(String(payment.invoiceId))
    } : null,
    journalLines,
    reconciliationAllocations: allocations,
    matchedBankTransactionIds: allocations.map(a => String(a.bankTransactionId)),
  };
};

export const getReconciliationOverview = async (req, res, next) => {
  try {
    const { companyId } = req.params;
    const { status = "ALL", search = "", bankLedgerId, startDate, endDate, asOnDate } = req.query;

    if (!bankLedgerId) {
      return new ApiResponse({
        statusCode: 200,
        data: {
          bankTransactions: [],
          payments: [],
          openInvoices: [],
          brs: await BankReconciliationService.getBRSReport(companyId, null),
          bankSummary: { total: 0, matched: 0, unmatched: 0 },
          paymentSummary: { total: 0, matched: 0, unmatched: 0 }
        },
        message: "Please select a bank account to view reconciliation data",
      }).send(res);
    }

    const BankTransaction = await getBankTransactionModel();
    const Payment = await getPaymentModel();
    const Allocation = await getBankReconciliationAllocationModel();
    const Invoice = await getInvoiceModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const JournalLine = await getJournalLineModel();
    await getJournalModel();
    await getAccountModel();
    await BankReconciliationService.ensureBankLedgerTransactionsForAccount(companyId, bankLedgerId);

    const parsedStart = startDate ? parseImportDate(startDate) : null;
    const parsedEnd = endDate ? parseImportDate(endDate) : null;
    if (parsedStart) parsedStart.setUTCHours(0, 0, 0, 0);
    if (parsedEnd) parsedEnd.setUTCHours(23, 59, 59, 999);
    const dateRange = {};
    if (parsedStart) dateRange.$gte = parsedStart;
    if (parsedEnd) dateRange.$lte = parsedEnd;
    const hasDateFilter = Object.keys(dateRange).length > 0;

    const bankFilter = {
      companyId,
      bankLedgerId,
      ...(hasDateFilter ? { date: dateRange } : {}),
    };
    if (status !== "ALL") bankFilter.reconciliationStatus = status;
    if (search) {
      bankFilter.$or = [
        { referenceNo: { $regex: search, $options: "i" } },
        { reference: { $regex: search, $options: "i" } },
        { description: { $regex: search, $options: "i" } },
      ];
    }

    const ledgerFilter = {
      companyId,
      bankLedgerId,
      ...(hasDateFilter ? { date: dateRange } : {}),
      ...(status !== "ALL" ? { reconciliationStatus: status } : {}),
    };

    const [bankTransactions, bankLedgerTransactions, allBankForStats, allLedgerForStats, payments, allocations, openInvoices] = await Promise.all([
      BankTransaction.find(bankFilter).sort({ date: -1, postedAt: -1, statementOrder: -1 }).lean(),
      BankLedgerTransaction.find(ledgerFilter)
        .populate("journalId")
        .sort({ date: -1, createdAt: -1 })
        .lean(),
      BankTransaction.find({
        companyId,
        bankLedgerId,
        ...(hasDateFilter ? { date: dateRange } : {}),
      }).lean(),
      BankLedgerTransaction.find({
        companyId,
        bankLedgerId,
        ...(hasDateFilter ? { date: dateRange } : {}),
      }).lean(),
      Payment.find({ companyId }).populate("journalId").lean(),
      Allocation.find({ companyId }).lean(),
      Invoice.find({ companyId, remainingAmount: { $gt: 0 } })
        .sort({ invoiceDate: -1 })
        .limit(100)
        .lean(),
    ]);

    const allocationsByBank = new Map();
    const allocationsByLedger = new Map();
    allocations.forEach(a => {
      if (a.bankTransactionId) {
        if (!allocationsByBank.has(String(a.bankTransactionId))) allocationsByBank.set(String(a.bankTransactionId), []);
        allocationsByBank.get(String(a.bankTransactionId)).push(a);
      }
      if (a.bankLedgerTransactionId) {
        if (!allocationsByLedger.has(String(a.bankLedgerTransactionId))) allocationsByLedger.set(String(a.bankLedgerTransactionId), []);
        allocationsByLedger.get(String(a.bankLedgerTransactionId)).push(a);
      }
    });

    const ledgerTxMap = new Map(bankLedgerTransactions.map((entry) => [String(entry._id), entry]));
    const missingLinkedLedgerIds = [
      ...new Set(
        allocations
          .map((a) => String(a.bankLedgerTransactionId || ""))
          .filter((id) => id && !ledgerTxMap.has(id))
      ),
    ];
    if (missingLinkedLedgerIds.length) {
      const extraLedgers = await BankLedgerTransaction.find({ _id: { $in: missingLinkedLedgerIds } })
        .populate("journalId")
        .lean();
      extraLedgers.forEach((entry) => ledgerTxMap.set(String(entry._id), entry));
    }

    const paymentMap = new Map();
    payments.forEach(p => {
      if (p.journalId?._id) paymentMap.set(String(p.journalId._id), p);
    });

    const journalIds = [
      ...new Set(
        bankLedgerTransactions
          .map((entry) => entry.journalId?._id)
          .filter(Boolean)
          .map((id) => String(id))
      ),
    ];
    const journalLines = journalIds.length
      ? await JournalLine.find({ journalId: { $in: journalIds } })
          .populate({ path: "accountId", select: "name code" })
          .sort({ lineNumber: 1, createdAt: 1 })
          .lean()
      : [];
    const journalLinesByJournalId = new Map();
    journalLines.forEach((line) => {
      const journalId = String(line.journalId);
      if (!journalLinesByJournalId.has(journalId)) journalLinesByJournalId.set(journalId, []);
      const populatedAccount = line.accountId && typeof line.accountId === "object" ? line.accountId : null;
      journalLinesByJournalId.get(journalId).push({
        _id: String(line._id),
        journalId,
        lineNumber: line.lineNumber,
        description: line.description || "",
        accountId: populatedAccount?._id ? String(populatedAccount._id) : String(line.accountId || ""),
        accountName: line.accountName || populatedAccount?.name || "Unknown Account",
        accountCode: line.accountCode || populatedAccount?.code || "",
        debitAmount: Number(line.debitAmount || 0),
        creditAmount: Number(line.creditAmount || 0),
      });
    });

    const invoiceIds = [...new Set(payments.map(p => String(p.invoiceId)).filter(id => id !== "undefined"))];
    const invoices = await Invoice.find({ _id: { $in: invoiceIds } }).lean();
    const invoiceMap = new Map(invoices.map(i => [String(i._id), i]));

    const brs = await BankReconciliationService.getBRSReport(companyId, bankLedgerId, asOnDate || endDate || null);

    const filteredBookLedgerTransactions = search
      ? bankLedgerTransactions.filter((entry) => {
          const reference = paymentMap.get(String(entry.journalId?._id))?.reference
            || entry.journalId?.referenceNumber
            || entry.journalId?.externalDocNo
            || entry.referenceNo
            || "";
          const description = `${entry.narration || ""} ${entry.journalId?.narration || ""} ${entry.counterpartyName || ""} ${entry.searchableText || ""}`;
          const q = search.toLowerCase();
          return reference.toLowerCase().includes(q) || description.toLowerCase().includes(q);
        })
      : bankLedgerTransactions;

    const bookEntries = filteredBookLedgerTransactions.map((entry) =>
      enrichBookEntry(entry, paymentMap, allocationsByLedger, invoiceMap, journalLinesByJournalId)
    );

    const totalMatchedBalance = round2(
      allBankForStats.reduce((sum, tx) => {
        const total = Math.abs(Number(tx.amount || 0));
        const allocSum = (allocationsByBank.get(String(tx._id)) || []).reduce(
          (s, a) => s + Math.abs(Number(a.allocatedAmount || 0)),
          0
        );
        const allocated = Math.min(total, Math.max(Math.abs(Number(tx.allocatedAmount || 0)), allocSum));
        if (allocated > 0) return sum + allocated;
        return tx.reconciliationStatus === "MATCHED" ? sum + total : sum;
      }, 0)
    );

    const totalUnmatchedBankBalance = round2(
      allBankForStats.reduce((sum, tx) => {
        const total = Math.abs(Number(tx.amount || 0));
        const allocSum = (allocationsByBank.get(String(tx._id)) || []).reduce(
          (s, a) => s + Math.abs(Number(a.allocatedAmount || 0)),
          0
        );
        const allocated = Math.min(total, Math.max(Math.abs(Number(tx.allocatedAmount || 0)), allocSum));
        return sum + Math.max(0, total - allocated);
      }, 0)
    );

    const totalUnmatchedBookBalance = round2(
      allLedgerForStats.reduce((sum, tx) => {
        const total = Math.abs(Number(tx.amount || 0));
        const allocSum = (allocationsByLedger.get(String(tx._id)) || []).reduce(
          (s, a) => s + Math.abs(Number(a.allocatedAmount || 0)),
          0
        );
        const allocated = Math.min(total, Math.max(Math.abs(Number(tx.allocatedAmount || 0)), allocSum));
        return sum + Math.max(0, total - allocated);
      }, 0)
    );

    const unmatchedBankCount = allBankForStats.filter((tx) => tx.reconciliationStatus !== "MATCHED").length;
    const unmatchedBookCount = allLedgerForStats.filter((tx) => tx.reconciliationStatus !== "MATCHED").length;

    new ApiResponse({
      statusCode: 200,
      data: {
        bankTransactions: bankTransactions.map(tx => enrichBankTransaction(tx, allocationsByBank, ledgerTxMap)),
        payments: bookEntries, // Keeping key as 'payments' to minimize frontend changes
        openInvoices,
        brs,
        summaryStats: {
          matchedBalance: totalMatchedBalance,
          unmatchedBalance: round2(totalUnmatchedBankBalance + totalUnmatchedBookBalance),
          unmatchedItems: unmatchedBankCount + unmatchedBookCount,
          matchedCount: allBankForStats.filter((tx) => tx.reconciliationStatus === "MATCHED").length,
          totalBankTransactions: allBankForStats.length,
          totalBookEntries: allLedgerForStats.length,
        },
        bankSummary: {
          total: allBankForStats.length,
          matched: allBankForStats.filter(tx => tx.reconciliationStatus === "MATCHED").length,
          unmatched: unmatchedBankCount,
        },
        paymentSummary: {
          total: allLedgerForStats.length,
          matched: allLedgerForStats.filter(p => p.reconciliationStatus === "MATCHED").length,
          unmatched: unmatchedBookCount,
        }
      },
      message: "Overview retrieved",
    }).send(res);

  } catch (error) {
    return handleControllerError(error, res);
  }
};

export const getMonthlyReconciliationReport = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { bankLedgerId, startDate, endDate } = req.query;

    if (!bankLedgerId) {
      throw new AppError("bankLedgerId is required", 400);
    }

    const Account = await getAccountModel();
    const BankTransaction = await getBankTransactionModel();
    const Allocation = await getBankReconciliationAllocationModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const Journal = await getJournalModel();

    const bankLedger = await Account.findOne({ _id: bankLedgerId, companyId }).lean();
    if (!bankLedger) {
      throw new AppError("Selected bank ledger was not found for this company", 404);
    }

    await BankReconciliationService.ensureBankLedgerTransactionsForAccount(companyId, bankLedgerId);

    const start = startDate ? parseImportDate(startDate) : null;
    const end = endDate ? parseImportDate(endDate) : null;
    if (startDate && !start) {
      throw new AppError("Invalid startDate", 400);
    }
    if (endDate && !end) {
      throw new AppError("Invalid endDate", 400);
    }
    if (end) {
      end.setHours(23, 59, 59, 999);
    }

    const dateFilter = {};
    if (start) dateFilter.$gte = start;
    if (end) dateFilter.$lte = end;
    const hasDateFilter = Object.keys(dateFilter).length > 0;

    const bankTransactionQuery = {
      companyId,
      bankLedgerId,
      ...(hasDateFilter ? { date: dateFilter } : {}),
    };

    const ledgerTransactionQuery = {
      companyId,
      bankLedgerId,
      ...(hasDateFilter ? { date: dateFilter } : {}),
    };

    const [bankTransactions, ledgerTransactions, allocations] = await Promise.all([
      BankTransaction.find(bankTransactionQuery).sort({ date: 1, createdAt: 1 }).lean(),
      BankLedgerTransaction.find(ledgerTransactionQuery)
        .populate({
          path: "journalId",
          select: "number voucherType date referenceNumber externalDocNo narration status approvalStatus",
        })
        .sort({ date: 1, createdAt: 1 })
        .lean(),
      Allocation.find({ companyId }).sort({ matchedAt: 1, createdAt: 1 }).lean(),
    ]);

    const bankTransactionIds = new Set(bankTransactions.map((item) => String(item._id)));
    const ledgerTransactionIds = new Set(ledgerTransactions.map((item) => String(item._id)));

    const filteredAllocations = allocations.filter((item) => {
      const bankMatch = item.bankTransactionId && bankTransactionIds.has(String(item.bankTransactionId));
      const ledgerMatch =
        item.bankLedgerTransactionId && ledgerTransactionIds.has(String(item.bankLedgerTransactionId));
      return bankMatch || ledgerMatch;
    });

    const journalIds = [
      ...new Set(
        ledgerTransactions
          .map((item) => item.journalId?._id || item.journalId)
          .filter(Boolean)
          .map((item) => String(item))
      ),
    ];
    const journals = journalIds.length
      ? await Journal.find({ _id: { $in: journalIds } })
          .select("number voucherType date referenceNumber externalDocNo narration status approvalStatus")
          .lean()
      : [];
    const journalMap = new Map(journals.map((item) => [String(item._id), item]));

    const allocationsByBankTransactionId = new Map();
    const allocationsByLedgerTransactionId = new Map();
    filteredAllocations.forEach((item) => {
      if (item.bankTransactionId) {
        const key = String(item.bankTransactionId);
        if (!allocationsByBankTransactionId.has(key)) allocationsByBankTransactionId.set(key, []);
        allocationsByBankTransactionId.get(key).push(item);
      }
      if (item.bankLedgerTransactionId) {
        const key = String(item.bankLedgerTransactionId);
        if (!allocationsByLedgerTransactionId.has(key)) allocationsByLedgerTransactionId.set(key, []);
        allocationsByLedgerTransactionId.get(key).push(item);
      }
    });

    const monthlyMap = new Map();
    const getBucket = (monthKey) => {
      if (!monthlyMap.has(monthKey)) {
        monthlyMap.set(monthKey, createMonthlySummaryBucket(monthKey));
      }
      return monthlyMap.get(monthKey);
    };

    const classifiedBankTransactions = bankTransactions.map((transaction) => {
      const allocationsForTransaction = allocationsByBankTransactionId.get(String(transaction._id)) || [];
      const allocatedAmount = getAllocatedAmount(allocationsForTransaction);
      const totalAmount = getAbsoluteAmount(transaction.amount);
      const unallocatedAmount = Math.max(0, totalAmount - allocatedAmount);
      const classification = getReconciliationStatus(totalAmount, allocatedAmount);
      const month = getMonthKey(transaction.date || transaction.transactionDate);

      const bucket = getBucket(month);
      bucket.bankTransactions.count += 1;
      bucket.bankTransactions.totalAmount += totalAmount;
      bucket.bankTransactions.allocatedAmount += allocatedAmount;
      bucket.bankTransactions.unallocatedAmount += unallocatedAmount;

      const statusKey = classification.toLowerCase();
      bucket.bankTransactions[statusKey].count += 1;
      bucket.bankTransactions[statusKey].amount += totalAmount;

      return {
        _id: String(transaction._id),
        date: transaction.date || transaction.transactionDate,
        valueDate: transaction.valueDate || null,
        month,
        referenceNo: transaction.referenceNo || transaction.reference || "",
        description: transaction.description || "",
        type: transaction.type || "",
        amount: totalAmount,
        allocatedAmount,
        unallocatedAmount,
        classification,
        ledgerId: transaction.bankLedgerId ? String(transaction.bankLedgerId) : null,
        allocationIds: allocationsForTransaction.map((item) => String(item._id)),
      };
    });

    const classifiedJournalEntries = ledgerTransactions.map((transaction) => {
      const allocationsForTransaction = allocationsByLedgerTransactionId.get(String(transaction._id)) || [];
      const allocatedAmount = getAllocatedAmount(allocationsForTransaction);
      const totalAmount = getAbsoluteAmount(transaction.amount);
      const unallocatedAmount = Math.max(0, totalAmount - allocatedAmount);
      const classification = getReconciliationStatus(totalAmount, allocatedAmount);
      const journal = transaction.journalId?._id
        ? transaction.journalId
        : journalMap.get(String(transaction.journalId)) || null;
      const month = getMonthKey(transaction.date || journal?.date);

      const bucket = getBucket(month);
      bucket.journalEntries.count += 1;
      bucket.journalEntries.totalAmount += totalAmount;
      bucket.journalEntries.allocatedAmount += allocatedAmount;
      bucket.journalEntries.unallocatedAmount += unallocatedAmount;

      const statusKey = classification.toLowerCase();
      bucket.journalEntries[statusKey].count += 1;
      bucket.journalEntries[statusKey].amount += totalAmount;

      return {
        _id: String(transaction._id),
        journalId: journal?._id ? String(journal._id) : transaction.journalId ? String(transaction.journalId) : null,
        journalLineId: transaction.journalLineId ? String(transaction.journalLineId) : null,
        date: transaction.date || journal?.date || null,
        month,
        journalNumber: journal?.number || "",
        voucherType: journal?.voucherType || "",
        referenceNo:
          transaction.referenceNo || journal?.referenceNumber || journal?.externalDocNo || "",
        narration: transaction.narration || journal?.narration || "",
        transactionType: transaction.transactionType || "",
        amount: totalAmount,
        allocatedAmount,
        unallocatedAmount,
        classification,
        allocationIds: allocationsForTransaction.map((item) => String(item._id)),
      };
    });

    const normalizedAllocations = filteredAllocations.map((item) => {
      const amount = getAbsoluteAmount(item.allocatedAmount);
      const linkedBankTransaction = item.bankTransactionId
        ? bankTransactions.find((tx) => String(tx._id) === String(item.bankTransactionId))
        : null;
      const linkedLedgerTransaction = item.bankLedgerTransactionId
        ? ledgerTransactions.find((tx) => String(tx._id) === String(item.bankLedgerTransactionId))
        : null;
      const month = getMonthKey(
        item.matchedAt ||
          linkedBankTransaction?.date ||
          linkedBankTransaction?.transactionDate ||
          linkedLedgerTransaction?.date
      );

      const bucket = getBucket(month);
      bucket.allocations.count += 1;
      bucket.allocations.totalAmount += amount;

      return {
        _id: String(item._id),
        month,
        matchedAt: item.matchedAt || item.createdAt || null,
        bankTransactionId: item.bankTransactionId ? String(item.bankTransactionId) : null,
        bankLedgerTransactionId: item.bankLedgerTransactionId ? String(item.bankLedgerTransactionId) : null,
        journalId: item.journalId ? String(item.journalId) : null,
        paymentId: item.paymentId ? String(item.paymentId) : null,
        allocatedAmount: amount,
        matchType: item.matchType || "MANUAL",
        note: item.note || "",
        reasons: Array.isArray(item.reasons) ? item.reasons : [],
      };
    });

    const months = Array.from(monthlyMap.values()).sort((left, right) => left.month.localeCompare(right.month));

    const reportSummary = months.reduce(
      (summary, month) => {
        summary.bankTransactions.count += month.bankTransactions.count;
        summary.bankTransactions.totalAmount += month.bankTransactions.totalAmount;
        summary.bankTransactions.allocatedAmount += month.bankTransactions.allocatedAmount;
        summary.bankTransactions.unallocatedAmount += month.bankTransactions.unallocatedAmount;
        summary.bankTransactions.matched.count += month.bankTransactions.matched.count;
        summary.bankTransactions.matched.amount += month.bankTransactions.matched.amount;
        summary.bankTransactions.partial.count += month.bankTransactions.partial.count;
        summary.bankTransactions.partial.amount += month.bankTransactions.partial.amount;
        summary.bankTransactions.unmatched.count += month.bankTransactions.unmatched.count;
        summary.bankTransactions.unmatched.amount += month.bankTransactions.unmatched.amount;

        summary.journalEntries.count += month.journalEntries.count;
        summary.journalEntries.totalAmount += month.journalEntries.totalAmount;
        summary.journalEntries.allocatedAmount += month.journalEntries.allocatedAmount;
        summary.journalEntries.unallocatedAmount += month.journalEntries.unallocatedAmount;
        summary.journalEntries.matched.count += month.journalEntries.matched.count;
        summary.journalEntries.matched.amount += month.journalEntries.matched.amount;
        summary.journalEntries.partial.count += month.journalEntries.partial.count;
        summary.journalEntries.partial.amount += month.journalEntries.partial.amount;
        summary.journalEntries.unmatched.count += month.journalEntries.unmatched.count;
        summary.journalEntries.unmatched.amount += month.journalEntries.unmatched.amount;

        summary.allocations.count += month.allocations.count;
        summary.allocations.totalAmount += month.allocations.totalAmount;

        return summary;
      },
      {
        bankTransactions: {
          count: 0,
          totalAmount: 0,
          allocatedAmount: 0,
          unallocatedAmount: 0,
          matched: { count: 0, amount: 0 },
          partial: { count: 0, amount: 0 },
          unmatched: { count: 0, amount: 0 },
        },
        journalEntries: {
          count: 0,
          totalAmount: 0,
          allocatedAmount: 0,
          unallocatedAmount: 0,
          matched: { count: 0, amount: 0 },
          partial: { count: 0, amount: 0 },
          unmatched: { count: 0, amount: 0 },
        },
        allocations: {
          count: 0,
          totalAmount: 0,
        },
      }
    );

    const brs = await BankReconciliationService.getBRSReport(companyId, bankLedgerId, end ? end.toISOString() : null);

    new ApiResponse({
      statusCode: 200,
      data: {
        bankLedger: {
          _id: String(bankLedger._id),
          code: bankLedger.code,
          name: bankLedger.name,
          groupName: bankLedger.groupName,
        },
        filters: {
          companyId,
          bankLedgerId,
          startDate: start ? start.toISOString() : null,
          endDate: end ? end.toISOString() : null,
        },
        brs,
        summary: reportSummary,
        months,
        details: {
          bankTransactions: classifiedBankTransactions,
          journalEntries: classifiedJournalEntries,
          allocations: normalizedAllocations,
        },
      },
      message: "Monthly reconciliation report retrieved",
    }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};

const coerceBankValue = (value) => {
  if (value == null || value === "" || value === "-") return 0;
  if (typeof value === "number" && Number.isFinite(value)) return Math.abs(value);

  const text = String(value).trim();
  if (!text) return 0;

  const cleaned = text
    .replace(/[₹$€£,\s]/g, "")
    .replace(/[()]/g, "")
    .replace(/(?:CR|DR|CREDIT|DEBIT)$/i, "")
    .trim();

  if (!cleaned) return 0;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? Math.abs(parsed) : 0;
};

const normalizeBankDirection = (value) => {
  const direction = String(value || "").trim().toUpperCase();
  if (/(CREDIT|CR|DEPOSIT|RECEIPT|PAID IN)/.test(direction)) return "CREDIT";
  if (/(DEBIT|DR|WITHDRAWAL|PAYMENT|PAID OUT)/.test(direction)) return "DEBIT";
  return "";
};

const coerceSignedBalance = (value) => {
  if (value == null || value === "" || String(value).trim() === "-") return null;
  if (typeof value === "number") return Number.isFinite(value) ? round2(value) : null;

  const text = String(value).trim();
  if (!text) return null;

  const isNegative = text.startsWith("-") || /\(.*\)/.test(text) || /\b(?:DR|DEBIT)\b/i.test(text);
  const cleaned = text
    .replace(/[₹$€£,\s]/g, "")
    .replace(/[()]/g, "")
    .replace(/(?:CR|DR|CREDIT|DEBIT)$/i, "")
    .trim();

  if (!cleaned) return null;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) return null;
  return isNegative && parsed > 0 ? round2(-parsed) : round2(parsed);
};

export const importBankTransactions = async (req, res, next) => {
  try {
    const { companyId, transactions, importBatchId: clientBatchId } = req.body;
    const BankTransaction = await getBankTransactionModel();

    if (!companyId) {
      throw new AppError("companyId is required", 400);
    }

    if (!Array.isArray(transactions) || transactions.length === 0) {
      throw new AppError("At least one bank transaction is required for import", 400);
    }

    const importBatchId = clientBatchId || `IMP-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const intraBatchOccurrence = new Map();

    const preparedDocs = transactions.map((t, index) => {
      const valueDate = parseImportDate(t.valueDate);
      const postedAt = parseImportDate(t.postedAt || t.txnPostedDate || t.transactionDate || t.date);
      const transactionDate = parseImportDate(t.transactionDate || t.date) || valueDate || postedAt;

      const debitAmount = coerceBankValue(t.debitAmount ?? t.debit ?? t.withdrawal ?? t.withdrawals ?? t.drAmount);
      const creditAmount = coerceBankValue(t.creditAmount ?? t.credit ?? t.deposit ?? t.deposits ?? t.crAmount);
      const singleAmount = coerceBankValue(t.amount ?? t.transactionAmount ?? t.netAmount);
      const directionOverride = normalizeBankDirection(t.direction ?? t.type ?? t.transactionType ?? t.crDr ?? t.amountDirection);
      let direction = directionOverride || (creditAmount > 0 ? "CREDIT" : debitAmount > 0 ? "DEBIT" : "");
      let amount = singleAmount || (direction === "CREDIT" ? creditAmount : debitAmount) || 0;

      if (!direction && singleAmount && debitAmount === 0 && creditAmount === 0) {
        direction = String(t.amount ?? "").includes("-") ? "DEBIT" : "CREDIT";
        amount = singleAmount;
      }

      if (direction === "CREDIT") {
        amount = singleAmount || creditAmount || 0;
      } else if (direction === "DEBIT") {
        amount = singleAmount || debitAmount || 0;
      }

      amount = round2(amount);

      const rawDesc = String(t.description || t.particulars || "").trim();
      const normalizedNarration = BankReconciliationService.normalizeNarration(rawDesc);

      // Prefer Transaction ID / UTR / valid Instrument No (ignoring "-" placeholders)
      const primaryRef = sanitizeReference(t.transactionId || t.utr || t.referenceNumber || t.reference || t.UTR);
      const secondaryRef = sanitizeReference(t.chequeNo || t.instrumentNo);
      const reference = (primaryRef || secondaryRef).toUpperCase();

      if (!transactionDate) {
        throw new AppError(`Invalid transaction date at import row ${index + 1}`, 400);
      }
      if (!amount || Number.isNaN(amount)) {
        throw new AppError(`Invalid amount at import row ${index + 1}`, 400);
      }
      if (debitAmount > 0 && creditAmount > 0) {
        throw new AppError(`Both debit and credit are filled at import row ${index + 1}`, 400);
      }

      const closingBalance = coerceSignedBalance(t.closingBalance ?? t.balance);
      const dateKey = transactionDate.toISOString().slice(0, 10);
      const baseFingerprint = `${companyId}|${t.bankLedgerId || ""}|${dateKey}|${direction}|${amount.toFixed(2)}|${reference}|${rawDesc.toUpperCase()}`;
      const occ = (intraBatchOccurrence.get(baseFingerprint) || 0) + 1;
      intraBatchOccurrence.set(baseFingerprint, occ);
      const dedupeHash = crypto
        .createHash("sha256")
        .update(`${baseFingerprint}#${occ}`)
        .digest("hex");

      return {
        companyId,
        date: transactionDate,
        transactionDate,
        valueDate: valueDate || transactionDate,
        postedAt: postedAt || transactionDate,
        statementOrder: Number.isFinite(Number(t.statementOrder)) ? Number(t.statementOrder) : transactions.length - index,
        dedupeHash,
        amount,
        debitAmount: debitAmount || (direction === "DEBIT" ? amount : 0),
        creditAmount: creditAmount || (direction === "CREDIT" ? amount : 0),
        direction,
        type: direction || "CREDIT",
        referenceNo: reference,
        normalizedReference: reference.replace(/[^A-Z0-9]/g, ""),
        reference,
        description: rawDesc,
        bankLedgerId: t.bankLedgerId,
        balance: closingBalance,
        closingBalance,
        fileName: t.fileName || "",
        importBatchId,
        originalRowData: t.originalRowData || null,
        normalizedNarration: normalizedNarration.normalizedNarration,
        narrationTokens: normalizedNarration.narrationTokens,
        extractedReferences: [
          ...new Set([
            ...normalizedNarration.extractedReferences,
            reference,
            secondaryRef ? secondaryRef.toUpperCase() : "",
          ].filter(Boolean)),
        ],
        allocatedAmount: 0,
        reconciliationStatus: "UNMATCHED",
        isReconciled: false,
        createdBy: req.user?.id,
        updatedBy: req.user?.id,
      };
    });

    // Duplicate guard: skip rows already imported in DB (e.g. overlapping statement uploads)
    const hashes = preparedDocs.map((d) => d.dedupeHash);
    const existingRows = await BankTransaction.find({
      companyId,
      dedupeHash: { $in: hashes },
    })
      .select("dedupeHash")
      .lean();
    const existingHashSet = new Set(existingRows.map((r) => r.dedupeHash));
    const docsToInsert = preparedDocs.filter((d) => !existingHashSet.has(d.dedupeHash));
    const skippedDuplicates = preparedDocs.length - docsToInsert.length;

    const inserted = docsToInsert.length ? await BankTransaction.insertMany(docsToInsert) : [];
    const bankLedgerIds = [...new Set(inserted.map((item) => String(item.bankLedgerId)).filter(Boolean))];
    let autoMatchResult = { allocations: [], potentialMatches: [] };
    for (const ledgerId of bankLedgerIds) {
      const resPass = await BankReconciliationService.autoReconcileBankLedger(companyId, ledgerId);
      autoMatchResult.allocations.push(...(resPass?.allocations || []));
      autoMatchResult.potentialMatches.push(...(resPass?.potentialMatches || []));
    }

    new ApiResponse({
      statusCode: 201,
      data: {
        count: inserted.length,
        importedCount: inserted.length,
        skippedDuplicates,
        importBatchId,
        autoMatchedCount: autoMatchResult.allocations.length,
        bankLedgerIds,
      },
      message:
        skippedDuplicates > 0
          ? `Imported ${inserted.length} transaction(s), skipped ${skippedDuplicates} duplicate(s)`
          : `Bank statement uploaded successfully (${inserted.length} rows)`,
    }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};

export const autoReconcileBankTransactions = async (req, res, next) => {
  try {
    const { companyId } = req.params;
    const { bankLedgerId } = req.query;
    const BankLedgerTransaction = await getBankLedgerTransactionModel();

    const targetLedgerIds = bankLedgerId
      ? [bankLedgerId]
      : [
          ...new Set(
            (
              await BankLedgerTransaction.find({ companyId }, { bankLedgerId: 1 }).lean()
            ).map((item) => String(item.bankLedgerId)).filter(Boolean)
          ),
        ];

    const exactMatches = [];
    const potentialMatches = [];
    for (const ledgerId of targetLedgerIds) {
      const result = await BankReconciliationService.autoReconcileBankLedger(companyId, ledgerId);
      const allocations = Array.isArray(result) ? result : result?.allocations || [];
      const suggestions = Array.isArray(result?.potentialMatches) ? result.potentialMatches : [];

      exactMatches.push(...allocations.map((item) => ({
        bankTransactionId: item.bankTransactionId,
        bankLedgerTransactionId: item.bankLedgerTransactionId,
        allocatedAmount: item.allocatedAmount,
      })));
      potentialMatches.push(...suggestions);
    }

    const exactMatchCount = exactMatches.length;
    const potentialMatchCount = potentialMatches.length;
    const noMatches = exactMatchCount === 0 && potentialMatchCount === 0;
    
    new ApiResponse({
      statusCode: 200,
      data: {
        exactMatches,
        potentialMatches,
        noMatches,
        summary: {
          processedLedgerCount: targetLedgerIds.length,
          exactMatchCount,
          potentialMatchCount,
        },
      },
      message: noMatches
        ? bankLedgerId
          ? "No matching transactions found for the selected account"
          : "No matching transactions found during auto reconciliation"
        : bankLedgerId
          ? "Auto reconciliation completed for selected account"
          : "Auto reconciliation completed for all accounts",
    }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};

export const manualReconcileBankTransaction = async (req, res) => {
  try {
    const { companyId, bankTransactionId, matches = [], note = "" } = req.body;
    const Allocation = await getBankReconciliationAllocationModel();
    const BankTransaction = await getBankTransactionModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const Payment = await getPaymentModel();
    const bankTx = await BankTransaction.findOne({ _id: bankTransactionId, companyId }).lean();

    if (!bankTx) {
      throw new AppError("Bank transaction not found", 404);
    }

    if (!Array.isArray(matches) || matches.length === 0) {
      throw new AppError("At least one book entry match is required", 400);
    }

    const existingBankAllocs = await Allocation.find({ bankTransactionId }).lean();
    let remainingBankAmount = round2(
      Math.max(
        0,
        Math.abs(Number(bankTx.amount || 0)) -
          existingBankAllocs.reduce((sum, a) => sum + Number(a.allocatedAmount || 0), 0)
      )
    );

    const validatedMatches = [];
    for (const m of matches) {
      const bankLedgerTransactionId = m.paymentId || m.bankLedgerTransactionId;
      const allocAmount = round2(Number(m.allocatedAmount || 0));
      if (!bankLedgerTransactionId || allocAmount <= 0) {
        throw new AppError("Each match requires a valid book entry and positive allocation amount", 400);
      }

      const ledgerTx = await BankLedgerTransaction.findOne({ _id: bankLedgerTransactionId, companyId }).lean();
      if (!ledgerTx) {
        throw new AppError("Selected book entry was not found", 404);
      }

      if (String(ledgerTx.bankLedgerId) !== String(bankTx.bankLedgerId)) {
        throw new AppError("Book entry belongs to a different bank ledger than the bank transaction", 400);
      }

      if (!BankReconciliationService.areTransactionDirectionsCompatible(bankTx, ledgerTx)) {
        throw new AppError(
          `Direction mismatch: statement ${BankReconciliationService.normalizeTransactionType(bankTx.type) || "UNKNOWN"} cannot reconcile with book ${BankReconciliationService.normalizeTransactionType(ledgerTx.transactionType) || "UNKNOWN"}`,
          400
        );
      }

      const existingLedgerAllocs = await Allocation.find({ bankLedgerTransactionId }).lean();
      const remainingLedgerAmount = round2(
        Math.max(
          0,
          Math.abs(Number(ledgerTx.amount || 0)) -
            existingLedgerAllocs.reduce((sum, a) => sum + Number(a.allocatedAmount || 0), 0)
        )
      );

      if (allocAmount > remainingLedgerAmount + 0.01) {
        throw new AppError(
          `Allocation (${allocAmount}) exceeds unreconciled amount (${remainingLedgerAmount}) on book entry`,
          400
        );
      }
      if (allocAmount > remainingBankAmount + 0.01) {
        throw new AppError(
          `Total allocation exceeds available amount (${remainingBankAmount}) on bank transaction`,
          400
        );
      }

      remainingBankAmount = round2(remainingBankAmount - allocAmount);
      validatedMatches.push({ ledgerTx, allocAmount });
    }

    for (const { ledgerTx, allocAmount } of validatedMatches) {
      const payment = await Payment.findOne({ companyId, journalId: ledgerTx.journalId }).lean();

      await Allocation.create({
        companyId,
        bankTransactionId,
        journalId: ledgerTx.journalId,
        paymentId: payment?._id || null,
        bankLedgerTransactionId: ledgerTx._id,
        allocatedAmount: allocAmount,
        matchType: "MANUAL",
        note,
        matchedBy: req.user?.id,
      });
      await BankReconciliationService.syncAllocationStatus(bankTransactionId, ledgerTx._id);
    }

    new ApiResponse({
      statusCode: 200,
      data: null,
      message: "Manually matched successfully",
    }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};

export const unlinkReconciliation = async (req, res, next) => {
  try {
    const { companyId, allocationId, paymentId, bankTransactionId } = req.body;
    const Allocation = await getBankReconciliationAllocationModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();

    let alloc = null;
    if (allocationId) {
      alloc = await Allocation.findOne({ _id: allocationId, companyId }).lean();
    } else if (bankTransactionId && paymentId) {
      alloc = await Allocation.findOne({
        companyId,
        bankTransactionId,
        $or: [{ bankLedgerTransactionId: paymentId }, { _id: mongoose.Types.ObjectId.isValid(paymentId) ? paymentId : null }],
      }).lean();
    }

    if (!alloc) {
      const ledgerTx = paymentId ? await BankLedgerTransaction.findById(paymentId).lean() : null;
      if (!ledgerTx) throw new AppError("Reconciliation allocation not found", 404);
      await Allocation.deleteOne({
        companyId,
        bankTransactionId,
        bankLedgerTransactionId: ledgerTx._id,
      });
      await BankReconciliationService.syncAllocationStatus(bankTransactionId, ledgerTx._id);
    } else {
      await Allocation.deleteOne({ _id: alloc._id, companyId });
      await BankReconciliationService.syncAllocationStatus(
        alloc.bankTransactionId,
        alloc.bankLedgerTransactionId
      );
    }

    new ApiResponse({
      statusCode: 200,
      message: "Unlinked successfully",
    }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};

export const deleteBankTransaction = async (req, res) => {
  try {
    const { companyId, bankTransactionId } = req.params;
    const BankTransaction = await getBankTransactionModel();
    const Allocation = await getBankReconciliationAllocationModel();

    const bankTx = await BankTransaction.findOne({ _id: bankTransactionId, companyId }).lean();
    if (!bankTx) {
      throw new AppError("Bank statement transaction not found", 404);
    }

    const activeAllocCount = await Allocation.countDocuments({ companyId, bankTransactionId });
    if (activeAllocCount > 0 || bankTx.reconciliationStatus !== "UNMATCHED") {
      throw new AppError("Cannot delete a reconciled bank transaction. Unlink its allocations first.", 400);
    }

    await BankTransaction.deleteOne({ _id: bankTransactionId, companyId });

    new ApiResponse({
      statusCode: 200,
      data: { deletedId: bankTransactionId },
      message: "Bank statement row deleted",
    }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};

export const deleteImportBatch = async (req, res) => {
  try {
    const { companyId, importBatchId } = req.params;
    const BankTransaction = await getBankTransactionModel();

    const unmatchedFilter = { companyId, importBatchId, reconciliationStatus: "UNMATCHED", isReconciled: false };
    const matchedCount = await BankTransaction.countDocuments({
      companyId,
      importBatchId,
      reconciliationStatus: { $ne: "UNMATCHED" },
    });

    const result = await BankTransaction.deleteMany(unmatchedFilter);

    new ApiResponse({
      statusCode: 200,
      data: {
        deletedCount: result.deletedCount || 0,
        skippedReconciledCount: matchedCount,
      },
      message:
        matchedCount > 0
          ? `Deleted ${result.deletedCount || 0} unmatched row(s); kept ${matchedCount} reconciled row(s)`
          : `Rolled back ${result.deletedCount || 0} imported row(s)`,
    }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};

export const createPaymentFromBankTransaction = async (req, res, next) => {
  try {
    const { companyId, bankTransactionId, invoiceId, bankLedgerId, paymentData } = req.body;
    const Payment = await getPaymentModel();
    const Allocation = await getBankReconciliationAllocationModel();
    const BankTransaction = await getBankTransactionModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();

    if (!companyId || !bankTransactionId || !invoiceId || !bankLedgerId) {
      throw new AppError("companyId, bankTransactionId, invoiceId and bankLedgerId are required", 400);
    }

    const bankTransaction = await BankTransaction.findOne({
      _id: bankTransactionId,
      companyId,
      bankLedgerId,
    }).lean();
    if (!bankTransaction) {
      throw new AppError("Selected bank transaction not found for the chosen bank ledger", 404);
    }

    if (BankReconciliationService.normalizeTransactionType(bankTransaction.type || bankTransaction.direction) !== "CREDIT") {
      throw new AppError(
        "Invoice receipts can only be recorded against Bank CREDIT (deposit) rows. Use 'Quick Journal Entry' for withdrawals/expenses.",
        400
      );
    }

    const result = await recordPaymentForInvoice({
      invoiceId,
      companyId,
      bankLedgerId,
      clientId: paymentData?.clientId || null,
      amountPaid: Number(paymentData?.amountPaid || 0),
      tdsAmount: Number(paymentData?.tdsAmount || 0),
      tdsRate: Number(paymentData?.tdsRate || 0),
      tdsSection: paymentData?.tdsSection || "",
      paymentMode: paymentData?.paymentMode || "BANK_TRANSFER",
      paymentDate: paymentData?.paymentDate || bankTransaction.transactionDate || bankTransaction.date,
      reference: paymentData?.reference || bankTransaction.reference || bankTransaction.referenceNo || "",
      notes: paymentData?.notes || bankTransaction.description || "",
      userId: req.user?.id || req.user?._id?.toString(),
      reqUser: req.user || {},
    });

    await BankReconciliationService.ensureBankLedgerTransactionsForAccount(companyId, bankLedgerId);

    const createdLedgerTransactions = await BankLedgerTransaction.find({
      companyId,
      bankLedgerId,
      journalId: result.journal?._id,
    })
      .sort({ createdAt: 1 })
      .lean();

    const compatibleLedgerTransactions = createdLedgerTransactions.filter((ledgerTx) =>
      BankReconciliationService.areTransactionDirectionsCompatible(bankTransaction, ledgerTx)
    );

    if (!compatibleLedgerTransactions.length) {
      throw new AppError(
        `Direction mismatch: statement ${BankReconciliationService.normalizeTransactionType(bankTransaction.type) || "UNKNOWN"} does not match the generated book entry direction`,
        400
      );
    }

    const existingBankAllocations = await Allocation.find({ bankTransactionId }).lean();
    const alreadyAllocatedToBank = existingBankAllocations.reduce(
      (sum, item) => sum + Number(item.allocatedAmount || 0),
      0
    );
    let remainingBankAmount = Math.max(0, round2(Number(bankTransaction.amount || 0) - alreadyAllocatedToBank));

    for (const ledgerTx of compatibleLedgerTransactions) {
      if (remainingBankAmount <= 0) break;

      const existingLedgerAllocations = await Allocation.find({
        bankLedgerTransactionId: ledgerTx._id,
      }).lean();
      const alreadyAllocatedToLedger = existingLedgerAllocations.reduce(
        (sum, item) => sum + Number(item.allocatedAmount || 0),
        0
      );
      const remainingLedgerAmount = Math.max(0, round2(Number(ledgerTx.amount || 0) - alreadyAllocatedToLedger));
      const allocationAmount = round2(Math.min(remainingBankAmount, remainingLedgerAmount));

      if (allocationAmount <= 0) continue;

      await Allocation.create({
        companyId,
        bankTransactionId,
        journalId: ledgerTx.journalId,
        paymentId: result.payment?._id || null,
        bankLedgerTransactionId: ledgerTx._id,
        allocatedAmount: allocationAmount,
        matchType: "MANUAL",
        note: "Created from bank reconciliation missing payment flow",
        matchedBy: req.user?.id,
      });

      await BankReconciliationService.syncAllocationStatus(bankTransactionId, ledgerTx._id);
      remainingBankAmount = round2(remainingBankAmount - allocationAmount);
    }

    const payment = await Payment.findById(result.payment?._id).populate("journalId").lean();

    new ApiResponse({
      statusCode: 201,
      data: {
        payment,
        journal: result.journal,
        invoice: result.invoice,
      },
      message: "Payment created and linked",
    }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};

/**
 * Create & immediately reconcile a missing book journal entry (e.g. Bank Charges,
 * Interest Earned, Expense Payment, Vendor Payout, or Contra Transfer) from a bank statement row.
 */
export const createEntryFromBankTransaction = async (req, res) => {
  try {
    const {
      companyId,
      bankTransactionId,
      bankLedgerId,
      offsetAccountId,
      amount,
      date,
      voucherType,
      reference,
      narration,
      partyName,
    } = req.body;

    if (!companyId || !bankTransactionId || !bankLedgerId || !offsetAccountId) {
      throw new AppError(
        "companyId, bankTransactionId, bankLedgerId, and offsetAccountId are required",
        400
      );
    }

    if (String(bankLedgerId) === String(offsetAccountId)) {
      throw new AppError("Counterparty/offset account must differ from the bank ledger", 400);
    }

    const Account = await getAccountModel();
    const BankTransaction = await getBankTransactionModel();
    const Journal = await getJournalModel();
    const JournalLine = await getJournalLineModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const Allocation = await getBankReconciliationAllocationModel();

    const bankTx = await BankTransaction.findOne({
      _id: bankTransactionId,
      companyId,
      bankLedgerId,
    }).lean();
    if (!bankTx) {
      throw new AppError("Selected bank transaction not found for the chosen bank ledger", 404);
    }

    const [bankAccount, offsetAccount] = await Promise.all([
      Account.findOne({ _id: bankLedgerId, companyId }).lean(),
      Account.findOne({ _id: offsetAccountId, companyId }).lean(),
    ]);
    if (!bankAccount) throw new AppError("Bank account not found", 404);
    if (!offsetAccount) throw new AppError("Offset ledger account not found", 404);

    const existingAllocs = await Allocation.find({ bankTransactionId }).lean();
    const alreadyAllocated = existingAllocs.reduce((sum, item) => sum + Number(item.allocatedAmount || 0), 0);
    const availableBankAmount = round2(Math.max(0, Math.abs(Number(bankTx.amount || 0)) - alreadyAllocated));

    const entryAmount = round2(Number(amount || availableBankAmount));
    if (!entryAmount || entryAmount <= 0) {
      throw new AppError("Entry amount must be greater than zero", 400);
    }
    if (entryAmount > availableBankAmount + 0.01) {
      throw new AppError(
        `Entry amount (${entryAmount}) exceeds available bank transaction balance (${availableBankAmount})`,
        400
      );
    }

    const bankDir = BankReconciliationService.normalizeTransactionType(bankTx.type || bankTx.direction);
    const isOffsetCashOrBank = /bank|cash/i.test(offsetAccount.groupName || "");
    const resolvedVoucherType =
      voucherType && ["PAYMENT", "RECEIPT", "CONTRA", "JOURNAL"].includes(voucherType.toUpperCase())
        ? voucherType.toUpperCase()
        : isOffsetCashOrBank
          ? "CONTRA"
          : bankDir === "CREDIT"
            ? "RECEIPT"
            : "PAYMENT";

    const entryDate = parseImportDate(date) || bankTx.date || bankTx.transactionDate || new Date();
    const entryRef = sanitizeReference(reference || bankTx.referenceNo || bankTx.reference);
    const entryNarration =
      String(narration || "").trim() ||
      bankTx.description ||
      `${resolvedVoucherType} recorded from bank statement`;

    const journalNumber = `BRS-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    const userId = req.user?.id || req.user?._id?.toString() || "System";

    // Bank statement CREDIT = Money IN -> Dr Bank, Cr Offset
    // Bank statement DEBIT = Money OUT -> Dr Offset, Cr Bank
    const bankLine = {
      accountId: bankAccount._id,
      accountCode: bankAccount.code,
      accountName: bankAccount.name,
      companyId,
      debitAmount: bankDir === "CREDIT" ? entryAmount : 0,
      creditAmount: bankDir === "DEBIT" ? entryAmount : 0,
      description: entryNarration,
      bankReference: entryRef,
      paymentReference: entryRef,
      counterpartyName: partyName || offsetAccount.partyName || offsetAccount.name,
      lineNumber: 1,
    };

    const offsetLine = {
      accountId: offsetAccount._id,
      accountCode: offsetAccount.code,
      accountName: offsetAccount.name,
      companyId,
      debitAmount: bankDir === "DEBIT" ? entryAmount : 0,
      creditAmount: bankDir === "CREDIT" ? entryAmount : 0,
      description: entryNarration,
      bankReference: entryRef,
      paymentReference: entryRef,
      counterpartyName: partyName || offsetAccount.partyName || offsetAccount.name,
      linkedToClientId: offsetAccount.linkedClientId || null,
      linkedToVendorId: offsetAccount.linkedVendorId || null,
      lineNumber: 2,
    };

    const createdJournal = await Journal.create({
      number: journalNumber,
      voucherType: resolvedVoucherType,
      date: entryDate,
      referenceNumber: entryRef,
      bankReference: entryRef,
      paymentReference: entryRef,
      narration: entryNarration,
      counterpartyName: partyName || offsetAccount.partyName || offsetAccount.name,
      partyName: partyName || offsetAccount.partyName || offsetAccount.name,
      companyId,
      sourceType: "ADJUSTMENT",
      totalDebit: entryAmount,
      totalCredit: entryAmount,
      status: "Posted",
      approvalStatus: "Approved",
      approvedBy: userId,
      approvalDate: new Date(),
      createdBy: userId,
    });

    await JournalLine.insertMany([
      { ...bankLine, journalId: createdJournal._id },
      { ...offsetLine, journalId: createdJournal._id },
    ]);

    await BankReconciliationService.ensureBankLedgerTransactionsForAccount(companyId, bankLedgerId);

    const ledgerTx = await BankLedgerTransaction.findOne({
      companyId,
      bankLedgerId,
      journalId: createdJournal._id,
    }).lean();

    if (ledgerTx) {
      await Allocation.create({
        companyId,
        bankTransactionId,
        journalId: createdJournal._id,
        bankLedgerTransactionId: ledgerTx._id,
        allocatedAmount: entryAmount,
        matchType: "MANUAL",
        note: `Quick entry recorded & reconciled (${offsetAccount.name})`,
        matchedBy: userId,
      });
      await BankReconciliationService.syncAllocationStatus(bankTransactionId, ledgerTx._id);
    }

    await createAuditLog({
      companyId,
      entityType: "Journal",
      entityId: String(createdJournal._id),
      action: "CREATE_FROM_BRS",
      userId,
      changes: {
        bankTransactionId,
        offsetAccountId,
        amount: entryAmount,
        voucherType: resolvedVoucherType,
      },
      description: `Created ${resolvedVoucherType} journal ${journalNumber} directly from bank reconciliation`,
    });

    new ApiResponse({
      statusCode: 201,
      data: {
        journal: createdJournal,
        bankLedgerTransactionId: ledgerTx?._id || null,
      },
      message: `${resolvedVoucherType} entry created and reconciled`,
    }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};

export const getBankReconciliationStatement = async (req, res, next) => {
  try {
    const { companyId } = req.params;
    const { bankLedgerId, asOnDate } = req.query;
    const brs = await BankReconciliationService.getBRSReport(companyId, bankLedgerId, asOnDate || null);
    new ApiResponse({ statusCode: 200, data: brs }).send(res);
  } catch (error) {
    return handleControllerError(error, res);
  }
};
