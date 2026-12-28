import AppError from "../../../utils/AppError.js";
import { getInvoiceModel } from "../models/Invoice.js";
import { getPurchaseOrderModel } from "../models/PurchaseOrder.js";
import {
  buildTaxMeta,
  normalizeLineItemTax,
  round2,
} from "../utils/taxNormalization.js";

// Helper: Recalculate totalAmount for items if missing (data stored before fix)
const recalculateItemTotals = (po) => {
  if (!Array.isArray(po.items)) return po;

  // ── Derive gstSplit from PO-level tax data ─────────────────────────────
  // The repo doesn't have access to company/vendor state codes, but we can
  // infer the split from the saved taxSummary or legacy CGST/SGST/IGST totals.
  let gstSplit;
  if (Array.isArray(po.taxSummary) && po.taxSummary.length > 0) {
    const types = po.taxSummary.map((e) =>
      String(e?.taxType || e?.label || "").trim().toUpperCase()
    );
    if (types.includes("CGST") || types.includes("SGST")) gstSplit = "INTRA";
    else if (types.includes("IGST")) gstSplit = "INTER";
  }
  if (!gstSplit) {
    const hasCgstSgst = (po.totalCGSTAmount || 0) > 0 || (po.totalSGSTAmount || 0) > 0;
    const hasIgst = (po.totalIGSTAmount || 0) > 0;
    if (hasCgstSgst && !hasIgst) gstSplit = "INTRA";
    else if (hasIgst && !hasCgstSgst) gstSplit = "INTER";
  }

  let recalculated = false;
  const items = po.items.map((item, index) => {
    // ── Assign stable itemId if missing ─────────────────────────
    if (!item.itemId && !item._id) {
       item.itemId = `po-item-${index}`;
       recalculated = true;
    }

    // ── Recalculate totals ──────────────────────────────────────
    const normalizedTax = normalizeLineItemTax(item, {
      taxType: po.taxType,
      taxLabel: po.taxLabel,
      gstSplit,
    });
    const computedTotalAmount =
      Number(item.totalAmount || 0) ||
      round2(Number(item.taxableValue || 0) + Number(normalizedTax.taxAmount || 0));

    if (item.taxType !== normalizedTax.taxType ||
        item.taxLabel !== normalizedTax.taxLabel ||
        Number(item.taxRate ?? item.gstRate ?? 0) !== normalizedTax.taxRate ||
        Number(item.taxAmount ?? item.gstAmount ?? 0) !== normalizedTax.taxAmount ||
        Number(item.combinedTaxRate || 0) !== normalizedTax.combinedTaxRate ||
        JSON.stringify(item.taxBreakdown || []) !== JSON.stringify(normalizedTax.taxBreakdown || [])) {
      Object.assign(item, normalizedTax);
      recalculated = true;
    }

    if ((item.totalAmount === 0 || !item.totalAmount) && (item.taxableValue || normalizedTax.taxAmount)) {
      item.totalAmount = computedTotalAmount;
      recalculated = true;
    }
    return item;
  });

  // Recalculate PO-level totals if items were recalculated
  if (recalculated) {
    const totalTaxableValue = items.reduce((sum, item) => sum + Number(item.taxableValue || 0), 0);
    const totalAmount = items.reduce((sum, item) => sum + Number(item.totalAmount || 0), 0);
    const taxMeta = buildTaxMeta({
      taxType: po.taxType,
      taxLabel: po.taxLabel,
      taxSummary: po.taxSummary,
      totalTaxAmount: po.totalTaxAmount,
      items,
    });

    po.items = items;
    po.totalTaxableValue = round2(totalTaxableValue);
    po.taxType = taxMeta.taxType;
    po.taxLabel = taxMeta.taxLabel;
    po.taxSummary = taxMeta.taxSummary;
    po.totalTaxAmount = taxMeta.totalTaxAmount;
    po.totalGSTAmount = taxMeta.totalGSTAmount;
    po.totalCGSTAmount = taxMeta.totalCGSTAmount;
    po.totalSGSTAmount = taxMeta.totalSGSTAmount;
    po.totalIGSTAmount = taxMeta.totalIGSTAmount;
    po.totalAmount = round2(totalAmount);
  }

  return po;
};


export const createPurchaseOrderRepo = async (poData) => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    const po = await PurchaseOrder.create(poData);
    return po;
  } catch (error) {
    if (error.name === "ValidationError") {
      const messages = Object.values(error.errors).map((el) => el.message);
      throw new AppError(messages.join(", "), 400, "createPurchaseOrderRepo");
    }
    if (error.code === 11000) {
      throw new AppError("Purchase Order number already exists", 400, "createPurchaseOrderRepo");
    }
    throw new AppError(error.message || "Failed to create PO", 500, "createPurchaseOrderRepo");
  }
};

export const getPurchaseOrderByIdRepo = async (id) => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    let po = await PurchaseOrder.findById(id).lean();

    if (!po) {
      throw new AppError("Purchase Order not found", 404, "getPurchaseOrderByIdRepo");
    }
    
    // Recalculate missing totals for old data
    po = recalculateItemTotals(po);
    
    if (po) po.client = po.vendor;
    return po;
  } catch (error) {
    if (error.statusCode === 404) throw error;
    throw new AppError(error.message || "Error retrieving PO", 500, "getPurchaseOrderByIdRepo");
  }
};

export const getPurchaseOrdersRepo = async (filter = {}, options = {}) => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    const Invoice = await getInvoiceModel();
    const { sort = { poDate: -1 }, limit = 0, skip = 0 } = options;

    let pos = await PurchaseOrder.find(filter)
      .sort(sort)
      .limit(limit)
      .skip(skip)
      .lean();

    const poIds = pos.map((po) => po._id).filter(Boolean);
    const linkedInvoices = poIds.length
      ? await Invoice.find({
          linkedPO: { $in: poIds },
          isDeleted: { $ne: true },
          approvalStatus: { $ne: "Rejected" },
        })
          .select(
            "_id linkedPO invoiceNo invoiceDate dueDate invoiceAmount paidAmount tdsAmount remainingAmount status approvalStatus isFullyPaid"
          )
          .sort({ invoiceDate: -1 })
          .lean()
      : [];

    const invoicesByPoId = new Map();
    for (const inv of linkedInvoices) {
      const invStatus = String(inv.status || "").toUpperCase();
      if (["CANCELLED", "CANCELED", "VOID", "REVERSED"].includes(invStatus)) continue;
      const key = String(inv.linkedPO || "");
      if (!key) continue;
      if (!invoicesByPoId.has(key)) invoicesByPoId.set(key, []);
      invoicesByPoId.get(key).push(inv);
    }

    // Recalculate missing totals and attach invoice progress counts for every PO
    pos = pos.map((po) => {
      po = recalculateItemTotals(po);
      po.client = po.vendor;
      const poInvs = (invoicesByPoId.get(String(po._id)) || []).filter(isInvoiceActiveForPO);
      const paidInvoiceCount = poInvs.filter(isInvoiceFullyPaid).length;
      const pendingInvoiceCount = poInvs.length - paidInvoiceCount;
      po.linkedInvoices = poInvs;
      po.invoiceCount = poInvs.length;
      po.paidInvoiceCount = paidInvoiceCount;
      po.pendingInvoiceCount = pendingInvoiceCount;
      po.hasActiveInvoices = poInvs.length > 0;
      po.isEditLocked = poInvs.length > 0;
      return po;
    });

    return pos;
  } catch (error) {
    throw new AppError(error.message || "Error retrieving POs", 500, "getPurchaseOrdersRepo");
  }
};

export const getPurchaseOrderByNumberRepo = async (poNumber, companyId) => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    let po = await PurchaseOrder.findOne({ poNumber, companyId }).lean();

    if (!po) {
      throw new AppError("Purchase Order not found with this number", 404, "getPurchaseOrderByNumberRepo");
    }
    
    // Recalculate missing totals for old data
    po = recalculateItemTotals(po);
    
    return po;
  } catch (error) {
    if (error.statusCode === 404) throw error;
    throw new AppError(error.message || "Error retrieving PO by number", 500, "getPurchaseOrderByNumberRepo");
  }
};

export const updatePurchaseOrderRepo = async (id, updateData) => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    const po = await PurchaseOrder.findByIdAndUpdate(id, updateData, { new: true });

    if (!po) {
      throw new AppError("Purchase Order not found", 404, "updatePurchaseOrderRepo");
    }
    if (po) po.client = po.vendor;
    return po;
  } catch (error) {
    if (error.statusCode === 404) throw error;
    if (error.name === "ValidationError") {
      const messages = Object.values(error.errors).map((el) => el.message);
      throw new AppError(messages.join(", "), 400, "updatePurchaseOrderRepo");
    }
    throw new AppError(error.message || "Failed to update PO", 500, "updatePurchaseOrderRepo");
  }
};

export const deletePurchaseOrderRepo = async (id) => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    const po = await PurchaseOrder.findByIdAndDelete(id);

    if (!po) {
      throw new AppError("Purchase Order not found", 404, "deletePurchaseOrderRepo");
    }
    return po;
  } catch (error) {
    if (error.statusCode === 404) throw error;
    throw new AppError(error.message || "Failed to delete PO", 500, "deletePurchaseOrderRepo");
  }
};

export const getPOsByStatusRepo = async (companyId, status, options = {}) => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    const { sort = { poDate: -1 }, limit = 0, skip = 0 } = options;

    const pos = await PurchaseOrder.find({ companyId, status })
      .sort(sort)
      .limit(limit)
      .skip(skip)
      .lean();

    return pos.map(po => ({ ...po, client: po.vendor }));
  } catch (error) {
    throw new AppError(error.message || "Error retrieving POs by status", 500, "getPOsByStatusRepo");
  }
};

export const getPOsWithInvoiceProgressRepo = async (companyId) => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    const stats = await PurchaseOrder.aggregate([
      { $match: { companyId } },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          totalAmount: { $sum: "$totalAmount" },
          totalInvoiced: { $sum: "$totalInvoicedAmount" },
          totalPaid: { $sum: "$totalPaidAmount" },
        },
      },
    ]);

    return stats;
  } catch (error) {
    throw new AppError(
      error.message || "Error retrieving PO statistics",
      500,
      "getPOsWithInvoiceProgressRepo"
    );
  }
};

export const updatePOInvoiceProgress = async (poId, invoiceAmount) => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    const po = await PurchaseOrder.findById(poId);

    if (!po) {
      throw new AppError("Purchase Order not found", 404, "updatePOInvoiceProgress");
    }

    po.totalInvoicedAmount = (po.totalInvoicedAmount || 0) + invoiceAmount;

    // Update status based on invoiced amount
    if (po.totalInvoicedAmount >= po.totalAmount) {
      po.status = "FULLY_INVOICED";
    } else if (po.totalInvoicedAmount > 0) {
      po.status = "PARTIALLY_INVOICED";
    }

    await po.save();
    return po;
  } catch (error) {
    if (error.statusCode === 404) throw error;
    throw new AppError(error.message || "Failed to update PO invoice progress", 500, "updatePOInvoiceProgress");
  }
};

const getInvoiceMilestoneAmount = (milestone = {}) => {
  const taxableAmount = Number(milestone.invoicedAmount ?? milestone.amount ?? milestone.taxableValue ?? 0);
  const taxAmount = Number(milestone.gstAmount ?? milestone.taxAmount ?? milestone.totalTaxAmount ?? 0);

  return round2(
    Number(
      milestone.total ??
        milestone.totalAmount ??
        milestone.invoiceAmount ??
        (taxableAmount + taxAmount)
    )
  );
};

export const isInvoiceActiveForPO = (invoice = {}) => {
  if (!invoice || invoice.isDeleted || invoice.isReversed) return false;
  if (String(invoice.approvalStatus || "").toLowerCase() === "rejected") return false;
  const status = String(invoice.status || "").toUpperCase();
  return !["CANCELLED", "CANCELED", "VOID", "REVERSED"].includes(status);
};

export const hasBlockingInvoicesForPoEdit = (invoices = []) =>
  Array.isArray(invoices) && invoices.some(isInvoiceActiveForPO);

export const isInvoiceFullyPaid = (invoice = {}) => {
  const status = String(invoice.status || "").toUpperCase();
  if (["PAID", "RECONCILED"].includes(status) || invoice.isFullyPaid) return true;
  const settled = Number(invoice.paidAmount || 0) + Number(invoice.tdsAmount || 0);
  return Number(invoice.remainingAmount || 0) <= 0.01 && settled > 0;
};

/**
 * Derive PO invoiced/paid progress and lifecycle status from active linked invoices.
 * A PO stays open until all active invoices are fully paid (never closes on invoicing alone).
 */
export const derivePurchaseOrderProgress = ({ totalAmount = 0, activeInvoices = [] } = {}) => {
  const poTotal = Number(totalAmount || 0);
  const totalInvoicedAmount = round2(
    activeInvoices.reduce((sum, invoice) => sum + Number(invoice.invoiceAmount || 0), 0)
  );
  const totalPaidAmount = round2(
    activeInvoices.reduce((sum, invoice) => sum + Number(invoice.paidAmount || 0), 0)
  );
  const isFullyInvoiced = poTotal > 0 && totalInvoicedAmount >= poTotal - 0.01;
  const allInvoicesPaid =
    activeInvoices.length > 0 && activeInvoices.every(isInvoiceFullyPaid);
  const paidInvoiceCount = activeInvoices.filter(isInvoiceFullyPaid).length;
  const pendingInvoiceCount = activeInvoices.length - paidInvoiceCount;

  let status = "OPEN";
  if (isFullyInvoiced && allInvoicesPaid) {
    status = "CLOSED";
  } else if (isFullyInvoiced) {
    status = "FULLY_INVOICED";
  } else if (totalInvoicedAmount > 0) {
    status = "PARTIALLY_INVOICED";
  }

  return {
    totalInvoicedAmount,
    totalPaidAmount,
    remainingInvoicableAmount: Math.max(0, round2(poTotal - totalInvoicedAmount)),
    status,
    invoiceCount: activeInvoices.length,
    paidInvoiceCount,
    pendingInvoiceCount,
  };
};

export const syncPurchaseOrderFromInvoicesRepo = async (poId, userId = "system") => {
  try {
    const PurchaseOrder = await getPurchaseOrderModel();
    const Invoice = await getInvoiceModel();

    const po = await PurchaseOrder.findById(poId);
    if (!po) {
      throw new AppError("Purchase Order not found", 404, "syncPurchaseOrderFromInvoicesRepo");
    }

    const invoices = await Invoice.find({ linkedPO: poId }).lean();
    const activeInvoices = invoices.filter(isInvoiceActiveForPO);

    const invoiceIds = activeInvoices.map((invoice) => invoice._id);
    const {
      totalInvoicedAmount,
      totalPaidAmount,
      remainingInvoicableAmount,
      status,
    } = derivePurchaseOrderProgress({
      totalAmount: po.totalAmount,
      activeInvoices,
    });

    const milestones = Array.isArray(po.milestones)
      ? po.milestones.map((milestone, index) => {
          const milestoneId = String(milestone._id || milestone.milestoneId || "");
          const milestoneTitle = String(milestone.title || "").trim().toLowerCase();

          const invoicedAmount = round2(
            activeInvoices.reduce((sum, invoice) => {
              const invoiceMilestones = Array.isArray(invoice.milestones) ? invoice.milestones : [];
              const byIdOrTitle = invoiceMilestones.filter((entry) => {
                const entryId = String(entry.milestoneId || entry._id || "");
                const entryTitle = String(entry.title || entry.description || "").trim().toLowerCase();
                return (
                  (milestoneId && entryId && milestoneId === entryId) ||
                  (milestoneTitle && entryTitle && milestoneTitle === entryTitle)
                );
              });
              const matched = byIdOrTitle.length > 0
                ? byIdOrTitle
                : invoiceMilestones.filter((entry) => {
                    const entryIndex = Number(entry.milestoneIndex);
                    return Number.isFinite(entryIndex) && entryIndex === index;
                  });

              return sum + matched.reduce((mSum, entry) => mSum + getInvoiceMilestoneAmount(entry), 0);
            }, 0)
          );

          return {
            ...milestone.toObject(),
            invoicedAmount: Math.min(Number(milestone.amount || 0), invoicedAmount),
          };
        })
      : [];

    po.invoiceIds = invoiceIds;
    po.totalInvoicedAmount = totalInvoicedAmount;
    po.totalPaidAmount = totalPaidAmount;
    po.remainingInvoicableAmount = remainingInvoicableAmount;
    po.status = status;
    po.milestones = milestones;
    po.updatedBy = userId;

    await po.save();
    return po;
  } catch (error) {
    if (error.statusCode === 404) throw error;
    throw new AppError(error.message || "Failed to sync PO invoice progress", 500, "syncPurchaseOrderFromInvoicesRepo");
  }
};
