import { getAccountModel } from "../../Account/models/Account.js";
import { getJournalModel } from "../../Account/models/Journal.js";
import { getJournalLineModel } from "../../Account/models/JournalLine.js";
import { getInvoiceModel } from "../../Invoice/models/Invoice.js";
import { getPurchaseOrderModel } from "../../Invoice/models/PurchaseOrder.js";
import { getClientModel } from "../models/Client.js";
import { getVendorModel } from "../models/Vendor.js";

const round2 = (value) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

export const normalizePartyName = (value = "") =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

export const getPoOpenAmount = (po = {}) => {
  if (String(po?.status || "").toUpperCase() === "CLOSED") return 0;
  return Math.max(
    0,
    round2(Number(po?.totalAmount || 0) - Number(po?.totalInvoicedAmount || 0))
  );
};

const isVisibleApprovedPO = (po = {}) =>
  !["Pending", "Rejected"].includes(String(po?.approvalStatus || ""));

const isActiveInvoice = (invoice = {}) => {
  const status = String(invoice?.status || "").toUpperCase();
  const approval = String(invoice?.approvalStatus || "");
  return (
    approval !== "Rejected" &&
    !["CANCELLED", "CANCELED", "VOID", "REVERSED"].includes(status) &&
    invoice?.isDeleted !== true
  );
};

const buildLedgerStatsByAccountId = (accounts = [], journalLines = []) => {
  const linesByAccountId = new Map();
  for (const line of journalLines) {
    const key = String(line.accountId || "");
    if (!key) continue;
    if (!linesByAccountId.has(key)) linesByAccountId.set(key, []);
    linesByAccountId.get(key).push(line);
  }

  const statsMap = new Map();
  for (const acc of accounts) {
    const accId = String(acc._id);
    const lines = linesByAccountId.get(accId) || [];
    const opening = Number(acc.openingBalance || 0);
    const openingDebit = acc.openingType === "credit" ? 0 : opening;
    const openingCredit = acc.openingType === "credit" ? opening : 0;

    let debit = openingDebit;
    let credit = openingCredit;
    for (const line of lines) {
      debit += Number(line.debitAmount || 0);
      credit += Number(line.creditAmount || 0);
    }
    statsMap.set(accId, {
      account: acc,
      totalDebit: round2(debit),
      totalCredit: round2(credit),
    });
  }
  return statsMap;
};

/**
 * Pure aggregator computing Client financial summary from invoices, receivable POs, and AR ledgers.
 */
export const computeClientFinancialMetrics = ({
  client,
  invoices = [],
  purchaseOrders = [],
  ledgerStats = [],
  now = new Date(),
}) => {
  const nowMs = new Date(now).getTime();
  const activeInvs = invoices.filter(isActiveInvoice);
  const visiblePOs = purchaseOrders.filter(isVisibleApprovedPO);

  let invGross = 0;
  let invTaxable = 0;
  let invPaid = 0;
  let invTds = 0;
  let invRemaining = 0;
  let invOverdue = 0;
  let paidInvoiceCount = 0;
  let openInvoiceCount = 0;

  for (const inv of activeInvs) {
    const gross = Number(inv.invoiceAmount || 0);
    const taxable = Number(inv.totalTaxableValue ?? gross);
    const paid = Number(inv.paidAmount || 0);
    const tds = Number(inv.tdsAmount || 0);
    const remaining =
      inv.remainingAmount !== undefined && inv.remainingAmount !== null
        ? Math.max(0, Number(inv.remainingAmount || 0))
        : Math.max(0, gross - paid - tds);

    invGross += gross;
    invTaxable += taxable;
    invPaid += paid;
    invTds += tds;
    invRemaining += remaining;

    if (remaining <= 0.009) {
      paidInvoiceCount += 1;
    } else {
      openInvoiceCount += 1;
      const dueTs = inv.dueDate ? new Date(inv.dueDate).getTime() : NaN;
      if (Number.isFinite(dueTs) && dueTs < nowMs) {
        invOverdue += remaining;
      }
    }
  }

  let ledgerDebit = 0;
  let ledgerCredit = 0;
  for (const stat of ledgerStats) {
    ledgerDebit += Number(stat.totalDebit || 0);
    ledgerCredit += Number(stat.totalCredit || 0);
  }
  const ledgerBalance = round2(ledgerDebit - ledgerCredit);

  const hasInvoices = activeInvs.length > 0;
  const totalEarnings = round2(hasInvoices ? invGross : ledgerDebit);
  const netRevenueExclTax = round2(hasInvoices ? invTaxable : ledgerDebit);
  const totalPayment = round2(hasInvoices ? invPaid : ledgerCredit);
  const tdsAmount = round2(hasInvoices ? invTds : 0);
  const pendingPayment = round2(
    hasInvoices ? invRemaining : Math.max(0, ledgerDebit - ledgerCredit)
  );
  const overdueAmount = round2(hasInvoices ? invOverdue : 0);

  let poTotalValue = 0;
  let poInvoicedValue = 0;
  let poRemainingValue = 0;
  let poPaidValue = 0;
  let openPoCount = 0;

  for (const po of visiblePOs) {
    const total = Number(po.totalAmount || 0);
    const invoiced = Number(po.totalInvoicedAmount || 0);
    const open = getPoOpenAmount(po);
    poTotalValue += total;
    poInvoicedValue += invoiced;
    poRemainingValue += open;
    poPaidValue += Number(po.totalPaidAmount || 0);
    if (open > 0) openPoCount += 1;
  }

  return {
    partyId: String(client._id),
    partyType: "client",
    name: client.clientName || "",
    currency: client.currency || "INR",
    currencySymbol: client.currencySymbol || "₹",
    totalEarnings,
    netRevenueExclTax,
    totalPayment,
    tdsAmount,
    pendingPayment,
    overdueAmount,
    invoiceCount: activeInvs.length,
    paidInvoiceCount,
    openInvoiceCount,
    poCount: visiblePOs.length,
    openPoCount,
    poTotalValue: round2(poTotalValue),
    poInvoicedValue: round2(poInvoicedValue),
    poRemainingValue: round2(poRemainingValue),
    poPaidValue: round2(poPaidValue),
    ledgerBalance,
  };
};

/**
 * Pure aggregator computing Vendor financial summary from payable POs, linked bills, and AP ledgers.
 */
export const computeVendorFinancialMetrics = ({
  vendor,
  invoices = [],
  purchaseOrders = [],
  ledgerStats = [],
  now = new Date(),
}) => {
  const nowMs = new Date(now).getTime();
  const activeInvs = invoices.filter(isActiveInvoice);
  const visiblePOs = purchaseOrders.filter(isVisibleApprovedPO);

  let poTotalValue = 0;
  let poInvoicedValue = 0;
  let poRemainingValue = 0;
  let poPaidValue = 0;
  let openPoCount = 0;

  for (const po of visiblePOs) {
    const total = Number(po.totalAmount || 0);
    const invoiced = Number(po.totalInvoicedAmount || 0);
    const open = getPoOpenAmount(po);
    poTotalValue += total;
    poInvoicedValue += invoiced;
    poRemainingValue += open;
    poPaidValue += Number(po.totalPaidAmount || 0);
    if (open > 0) openPoCount += 1;
  }

  let invGross = 0;
  let invPaid = 0;
  let invRemaining = 0;
  let invOverdue = 0;

  for (const inv of activeInvs) {
    const gross = Number(inv.invoiceAmount || 0);
    const paid = Number(inv.paidAmount || 0);
    const tds = Number(inv.tdsAmount || 0);
    const remaining =
      inv.remainingAmount !== undefined && inv.remainingAmount !== null
        ? Math.max(0, Number(inv.remainingAmount || 0))
        : Math.max(0, gross - paid - tds);
    invGross += gross;
    invPaid += paid;
    invRemaining += remaining;
    if (remaining > 0.009) {
      const dueTs = inv.dueDate ? new Date(inv.dueDate).getTime() : NaN;
      if (Number.isFinite(dueTs) && dueTs < nowMs) invOverdue += remaining;
    }
  }

  let ledgerCredit = 0;
  let ledgerDebit = 0;
  for (const stat of ledgerStats) {
    ledgerCredit += Number(stat.totalCredit || 0);
    ledgerDebit += Number(stat.totalDebit || 0);
  }
  const ledgerBalance = round2(ledgerCredit - ledgerDebit);

  // Avoid double-counting: take max across Accounting AP ledger credits and invoiced/billed PO totals.
  const bookedFromPO = Math.max(invGross, poInvoicedValue, poPaidValue);
  const paidFromPO = Math.max(invPaid, poPaidValue);
  const totalExpense = round2(Math.max(ledgerCredit, bookedFromPO));
  const totalPayment = round2(Math.max(ledgerDebit, paidFromPO));

  const pendingFromLedger = Math.max(0, round2(ledgerCredit - ledgerDebit));
  const pendingFromInvoices = Math.max(0, round2(bookedFromPO - paidFromPO));
  const pendingPayment =
    ledgerCredit > 0 || ledgerDebit > 0
      ? pendingFromLedger
      : Math.max(invRemaining, pendingFromInvoices);

  return {
    partyId: String(vendor._id),
    partyType: "vendor",
    name: vendor.vendorName || "",
    currency: vendor.currency || "INR",
    currencySymbol: vendor.currencySymbol || "₹",
    totalExpense,
    totalPayment,
    pendingPayment: round2(pendingPayment),
    overdueAmount: round2(invOverdue),
    invoiceCount: activeInvs.length,
    poCount: visiblePOs.length,
    openPoCount,
    poTotalValue: round2(poTotalValue),
    poInvoicedValue: round2(poInvoicedValue),
    poRemainingValue: round2(poRemainingValue),
    poPaidValue: round2(poPaidValue),
    ledgerBalance,
  };
};

const loadCompanyFinancialInputs = async (companyId) => {
  const [Client, Vendor, PurchaseOrder, Invoice, Account, Journal, JournalLine] =
    await Promise.all([
      getClientModel(),
      getVendorModel(),
      getPurchaseOrderModel(),
      getInvoiceModel(),
      getAccountModel(),
      getJournalModel(),
      getJournalLineModel(),
    ]);

  const companyIdStr = String(companyId);
  const [clients, vendors, purchaseOrders, invoices, accounts, postedJournals] =
    await Promise.all([
      Client.find({}).lean(),
      Vendor.find({}).lean(),
      PurchaseOrder.find({ companyId }).lean(),
      Invoice.find({ companyId }).lean(),
      Account.find({ companyId: companyIdStr, isActive: true }).lean(),
      Journal.find({
        companyId: companyIdStr,
        isDeleted: { $ne: true },
        status: { $in: ["Posted", "Approved"] },
      })
        .select("_id")
        .lean(),
    ]);

  const journalIds = postedJournals.map((j) => j._id);
  const journalLines = journalIds.length
    ? await JournalLine.find({
        companyId: companyIdStr,
        journalId: { $in: journalIds },
      }).lean()
    : [];

  const ledgerStatsByAccountId = buildLedgerStatsByAccountId(
    accounts,
    journalLines
  );

  return {
    clients,
    vendors,
    purchaseOrders,
    invoices,
    accounts,
    ledgerStatsByAccountId,
  };
};

export const getClientFinancialSummaries = async (companyId, targetClientId = null) => {
  const {
    clients,
    purchaseOrders,
    invoices,
    accounts,
    ledgerStatsByAccountId,
  } = await loadCompanyFinancialInputs(companyId);

  const clientList = targetClientId
    ? clients.filter((c) => String(c._id) === String(targetClientId))
    : clients;

  const clientNameMap = new Map();
  for (const c of clients) {
    const norm = normalizePartyName(c.clientName);
    if (norm && !clientNameMap.has(norm)) clientNameMap.set(norm, String(c._id));
  }

  const poDirectionById = new Map(
    purchaseOrders.map((po) => [String(po._id), po.direction || "receivable"])
  );

  // Map AR ledger stats per clientId
  const ledgerStatsByClientId = new Map();
  const accountIdToClientId = new Map();
  for (const acc of accounts) {
    let cid = acc.linkedClientId ? String(acc.linkedClientId) : null;
    if (!cid) {
      const groupLower = `${acc.groupName || ""} ${acc.scheduleMapping?.scheduleLineItem || ""}`.toLowerCase();
      if (groupLower.includes("receivable")) {
        cid = clientNameMap.get(normalizePartyName(acc.partyName || acc.name)) || null;
      }
    }
    if (cid) {
      accountIdToClientId.set(String(acc._id), cid);
      if (!ledgerStatsByClientId.has(cid)) ledgerStatsByClientId.set(cid, []);
      const stat = ledgerStatsByAccountId.get(String(acc._id));
      if (stat) ledgerStatsByClientId.get(cid).push(stat);
    }
  }

  // Group receivable POs per clientId
  const posByClientId = new Map();
  for (const po of purchaseOrders) {
    if ((po.direction || "receivable") !== "receivable") continue;
    let cid = po.vendor?._id ? String(po.vendor._id) : null;
    if (!cid || !clients.some((c) => String(c._id) === cid)) {
      cid = clientNameMap.get(normalizePartyName(po.vendor?.name)) || cid;
    }
    if (!cid) continue;
    if (!posByClientId.has(cid)) posByClientId.set(cid, []);
    posByClientId.get(cid).push(po);
  }

  // Group customer invoices per clientId (exclude invoices linked to payable POs)
  const invsByClientId = new Map();
  for (const inv of invoices) {
    if (inv.linkedPO && poDirectionById.get(String(inv.linkedPO)) === "payable") {
      continue;
    }
    const directId = inv.billTo?._id || inv.billTo?.clientId;
    let cid = directId ? String(directId) : null;
    if (!cid || !clients.some((c) => String(c._id) === cid)) {
      cid =
        (inv.debtorAccountId && accountIdToClientId.get(String(inv.debtorAccountId))) ||
        clientNameMap.get(normalizePartyName(inv.billTo?.name)) ||
        null;
    }
    if (!cid) continue;
    if (!invsByClientId.has(cid)) invsByClientId.set(cid, []);
    invsByClientId.get(cid).push(inv);
  }

  const summariesById = {};
  const totals = {
    totalEarnings: 0,
    netRevenueExclTax: 0,
    totalPayment: 0,
    tdsAmount: 0,
    pendingPayment: 0,
    overdueAmount: 0,
    poTotalValue: 0,
    poRemainingValue: 0,
    invoiceCount: 0,
    poCount: 0,
  };

  for (const client of clientList) {
    const cid = String(client._id);
    const metrics = computeClientFinancialMetrics({
      client,
      invoices: invsByClientId.get(cid) || [],
      purchaseOrders: posByClientId.get(cid) || [],
      ledgerStats: ledgerStatsByClientId.get(cid) || [],
    });
    summariesById[cid] = metrics;

    if (client.isActive !== false) {
      totals.totalEarnings += metrics.totalEarnings;
      totals.netRevenueExclTax += metrics.netRevenueExclTax;
      totals.totalPayment += metrics.totalPayment;
      totals.tdsAmount += metrics.tdsAmount;
      totals.pendingPayment += metrics.pendingPayment;
      totals.overdueAmount += metrics.overdueAmount;
      totals.poTotalValue += metrics.poTotalValue;
      totals.poRemainingValue += metrics.poRemainingValue;
      totals.invoiceCount += metrics.invoiceCount;
      totals.poCount += metrics.poCount;
    }
  }

  for (const key of Object.keys(totals)) {
    if (!key.endsWith("Count")) totals[key] = round2(totals[key]);
  }

  return { summariesById, totals };
};

export const getVendorFinancialSummaries = async (companyId, targetVendorId = null) => {
  const {
    vendors,
    purchaseOrders,
    invoices,
    accounts,
    ledgerStatsByAccountId,
  } = await loadCompanyFinancialInputs(companyId);

  const vendorList = targetVendorId
    ? vendors.filter((v) => String(v._id) === String(targetVendorId))
    : vendors;

  const vendorNameMap = new Map();
  for (const v of vendors) {
    const norm = normalizePartyName(v.vendorName);
    if (norm && !vendorNameMap.has(norm)) vendorNameMap.set(norm, String(v._id));
  }

  const ledgerStatsByVendorId = new Map();
  for (const acc of accounts) {
    let vid = acc.linkedVendorId ? String(acc.linkedVendorId) : null;
    if (!vid) {
      const groupLower = `${acc.groupName || ""} ${acc.scheduleMapping?.scheduleLineItem || ""}`.toLowerCase();
      if (groupLower.includes("payable")) {
        vid = vendorNameMap.get(normalizePartyName(acc.partyName || acc.name)) || null;
      }
    }
    if (vid) {
      if (!ledgerStatsByVendorId.has(vid)) ledgerStatsByVendorId.set(vid, []);
      const stat = ledgerStatsByAccountId.get(String(acc._id));
      if (stat) ledgerStatsByVendorId.get(vid).push(stat);
    }
  }

  const posByVendorId = new Map();
  const payablePoIdToVendorId = new Map();
  for (const po of purchaseOrders) {
    if (po.direction !== "payable") continue;
    let vid = po.vendor?._id ? String(po.vendor._id) : null;
    if (!vid || !vendors.some((v) => String(v._id) === vid)) {
      vid = vendorNameMap.get(normalizePartyName(po.vendor?.name)) || vid;
    }
    if (!vid) continue;
    payablePoIdToVendorId.set(String(po._id), vid);
    if (!posByVendorId.has(vid)) posByVendorId.set(vid, []);
    posByVendorId.get(vid).push(po);
  }

  const invsByVendorId = new Map();
  for (const inv of invoices) {
    if (!inv.linkedPO) continue;
    const vid = payablePoIdToVendorId.get(String(inv.linkedPO));
    if (!vid) continue;
    if (!invsByVendorId.has(vid)) invsByVendorId.set(vid, []);
    invsByVendorId.get(vid).push(inv);
  }

  const summariesById = {};
  const totals = {
    totalExpense: 0,
    totalPayment: 0,
    pendingPayment: 0,
    overdueAmount: 0,
    poTotalValue: 0,
    poRemainingValue: 0,
    invoiceCount: 0,
    poCount: 0,
  };

  for (const vendor of vendorList) {
    const vid = String(vendor._id);
    const metrics = computeVendorFinancialMetrics({
      vendor,
      invoices: invsByVendorId.get(vid) || [],
      purchaseOrders: posByVendorId.get(vid) || [],
      ledgerStats: ledgerStatsByVendorId.get(vid) || [],
    });
    summariesById[vid] = metrics;

    if (vendor.isActive !== false) {
      totals.totalExpense += metrics.totalExpense;
      totals.totalPayment += metrics.totalPayment;
      totals.pendingPayment += metrics.pendingPayment;
      totals.overdueAmount += metrics.overdueAmount;
      totals.poTotalValue += metrics.poTotalValue;
      totals.poRemainingValue += metrics.poRemainingValue;
      totals.invoiceCount += metrics.invoiceCount;
      totals.poCount += metrics.poCount;
    }
  }

  for (const key of Object.keys(totals)) {
    if (!key.endsWith("Count")) totals[key] = round2(totals[key]);
  }

  return { summariesById, totals };
};
