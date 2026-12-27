import test from "node:test";
import assert from "node:assert/strict";
import {
  computeClientFinancialMetrics,
  computeVendorFinancialMetrics,
  getPoOpenAmount,
} from "../src/modules/masterData/services/partyFinancialSummaryService.js";

test("getPoOpenAmount computes open value and forces 0 for CLOSED POs", () => {
  assert.equal(
    getPoOpenAmount({ totalAmount: 37112.9, totalInvoicedAmount: 1712.9, status: "PARTIALLY_INVOICED" }),
    35400
  );
  assert.equal(
    getPoOpenAmount({ totalAmount: 10000, totalInvoicedAmount: 4000, status: "CLOSED" }),
    0
  );
});

test("computeClientFinancialMetrics totals earnings, payments, pending, overdue, and client open POs", () => {
  const client = { _id: "c1", clientName: "TCS", currency: "INR", currencySymbol: "₹" };
  const invoices = [
    {
      invoiceAmount: 35400,
      totalTaxableValue: 30000,
      paidAmount: 0,
      tdsAmount: 0,
      remainingAmount: 35400,
      dueDate: "2026-10-01T00:00:00.000Z",
      status: "POSTED",
      approvalStatus: "Approved",
    },
    {
      invoiceAmount: 1712.9,
      totalTaxableValue: 1451.61,
      paidAmount: 1712.9,
      tdsAmount: 0,
      remainingAmount: 0,
      dueDate: "2026-11-15T00:00:00.000Z",
      status: "PAID",
      approvalStatus: "Approved",
    },
    {
      invoiceAmount: 9999,
      paidAmount: 0,
      remainingAmount: 9999,
      status: "POSTED",
      approvalStatus: "Rejected", // must be excluded
    },
  ];
  const purchaseOrders = [
    { totalAmount: 37112.9, totalInvoicedAmount: 1712.9, status: "PARTIALLY_INVOICED", approvalStatus: "Approved" },
    { totalAmount: 17700, totalInvoicedAmount: 5900, status: "PARTIALLY_INVOICED", approvalStatus: "Rejected" },
  ];

  const metrics = computeClientFinancialMetrics({
    client,
    invoices,
    purchaseOrders,
    now: new Date("2026-12-23T00:00:00.000Z"),
  });

  assert.equal(metrics.totalEarnings, 37112.9);
  assert.equal(metrics.netRevenueExclTax, 31451.61);
  assert.equal(metrics.totalPayment, 1712.9);
  assert.equal(metrics.pendingPayment, 35400);
  assert.equal(metrics.overdueAmount, 35400);
  assert.equal(metrics.poTotalValue, 37112.9);
  assert.equal(metrics.poRemainingValue, 35400);
  assert.equal(metrics.invoiceCount, 2);
  assert.equal(metrics.poCount, 1);
});

test("computeVendorFinancialMetrics combines AP ledger and payable POs without double counting", () => {
  const vendor = { _id: "v1", vendorName: "Acme Cloud", currency: "INR", currencySymbol: "₹" };
  const purchaseOrders = [
    { totalAmount: 100000, totalInvoicedAmount: 40000, totalPaidAmount: 25000, status: "PARTIALLY_INVOICED", approvalStatus: "Approved" },
  ];
  const ledgerStats = [{ totalCredit: 40000, totalDebit: 25000 }];

  const metrics = computeVendorFinancialMetrics({
    vendor,
    purchaseOrders,
    ledgerStats,
  });

  assert.equal(metrics.totalExpense, 40000);
  assert.equal(metrics.totalPayment, 25000);
  assert.equal(metrics.pendingPayment, 15000);
  assert.equal(metrics.poTotalValue, 100000);
  assert.equal(metrics.poRemainingValue, 60000);
});
