import test from "node:test";
import assert from "node:assert/strict";
import {
  isInvoiceFullyPaid,
  isInvoiceActiveForPO,
  hasBlockingInvoicesForPoEdit,
  derivePurchaseOrderProgress,
} from "../src/modules/Invoice/repos/purchaseOrderRepo.js";
import { formatPurchaseOrderNumber } from "../src/modules/Invoice/controllers/purchaseOrderController.js";
import { computeInvoiceReversalBalances } from "../src/modules/Invoice/controllers/invoiceAccountingController.js";

test("isInvoiceFullyPaid handles paid + TDS settlement and status flags", () => {
  assert.equal(
    isInvoiceFullyPaid({ status: "PAID", paidAmount: 50000, remainingAmount: 0 }),
    true
  );
  assert.equal(
    isInvoiceFullyPaid({
      status: "POSTED",
      paidAmount: 45000,
      tdsAmount: 5000,
      remainingAmount: 0,
    }),
    true
  );
  assert.equal(
    isInvoiceFullyPaid({
      status: "PARTIALLY_PAID",
      paidAmount: 20000,
      tdsAmount: 0,
      remainingAmount: 30000,
    }),
    false
  );
  assert.equal(
    isInvoiceFullyPaid({
      status: "POSTED",
      paidAmount: 0,
      tdsAmount: 0,
      remainingAmount: 0,
    }),
    false
  );
});

test("derivePurchaseOrderProgress keeps PO open until full payment even when 100% invoiced", () => {
  const fullyInvoicedUnpaid = derivePurchaseOrderProgress({
    totalAmount: 100000,
    activeInvoices: [
      { invoiceAmount: 60000, paidAmount: 60000, tdsAmount: 0, remainingAmount: 0, status: "PAID" },
      { invoiceAmount: 40000, paidAmount: 0, tdsAmount: 0, remainingAmount: 40000, status: "POSTED" },
    ],
  });

  assert.equal(fullyInvoicedUnpaid.status, "FULLY_INVOICED");
  assert.equal(fullyInvoicedUnpaid.totalInvoicedAmount, 100000);
  assert.equal(fullyInvoicedUnpaid.totalPaidAmount, 60000);
  assert.equal(fullyInvoicedUnpaid.remainingInvoicableAmount, 0);
  assert.equal(fullyInvoicedUnpaid.invoiceCount, 2);
  assert.equal(fullyInvoicedUnpaid.paidInvoiceCount, 1);
  assert.equal(fullyInvoicedUnpaid.pendingInvoiceCount, 1);

  const partiallyPaid = derivePurchaseOrderProgress({
    totalAmount: 100000,
    activeInvoices: [
      { invoiceAmount: 50000, paidAmount: 20000, tdsAmount: 0, remainingAmount: 30000, status: "PARTIALLY_PAID" },
    ],
  });
  assert.equal(partiallyPaid.status, "PARTIALLY_INVOICED");
  assert.equal(partiallyPaid.remainingInvoicableAmount, 50000);
  assert.equal(partiallyPaid.pendingInvoiceCount, 1);

  const fullyInvoicedAndPaid = derivePurchaseOrderProgress({
    totalAmount: 100000,
    activeInvoices: [
      { invoiceAmount: 60000, paidAmount: 54000, tdsAmount: 6000, remainingAmount: 0, status: "PAID" },
      { invoiceAmount: 40000, paidAmount: 40000, tdsAmount: 0, remainingAmount: 0, status: "PAID" },
    ],
  });
  assert.equal(fullyInvoicedAndPaid.status, "CLOSED");
  assert.equal(fullyInvoicedAndPaid.totalPaidAmount, 94000);
  assert.equal(fullyInvoicedAndPaid.paidInvoiceCount, 2);
  assert.equal(fullyInvoicedAndPaid.pendingInvoiceCount, 0);
});

test("computeInvoiceReversalBalances restores remaining amount, TDS, netPayable, and partial/posted status", () => {
  // Multi-payment invoice: 50,000 total -> 20,000 cash + 30,000 UPI (with 2,000 TDS on UPI)
  // Reverse the 30,000 UPI payment -> 20,000 remains paid, 30,000 becomes pending again
  const afterUpiReversal = computeInvoiceReversalBalances({
    invoice: {
      invoiceAmount: 50000,
      paidAmount: 48000,
      tdsAmount: 2000,
      netPayable: 48000,
      remainingAmount: 0,
      status: "PAID",
    },
    payment: {
      amountPaid: 28000,
      originalAmount: 28000,
      tdsAmount: 2000,
    },
  });

  assert.equal(afterUpiReversal.newPaidAmount, 20000);
  assert.equal(afterUpiReversal.newTdsAmount, 0);
  assert.equal(afterUpiReversal.newNetPayable, 50000);
  assert.equal(afterUpiReversal.newRemaining, 30000);
  assert.equal(afterUpiReversal.newStatus, "PARTIALLY_PAID");
  assert.equal(afterUpiReversal.isFullyPaid, false);

  // Reverse remaining 20,000 payment -> back to POSTED with 50,000 remaining
  const afterFullReversal = computeInvoiceReversalBalances({
    invoice: {
      invoiceAmount: 50000,
      paidAmount: 20000,
      tdsAmount: 0,
      netPayable: 50000,
      remainingAmount: 30000,
      status: "PARTIALLY_PAID",
    },
    payment: {
      amountPaid: 20000,
      originalAmount: 20000,
      tdsAmount: 0,
    },
  });

  assert.equal(afterFullReversal.newPaidAmount, 0);
  assert.equal(afterFullReversal.newRemaining, 50000);
  assert.equal(afterFullReversal.newStatus, "POSTED");
  assert.equal(afterFullReversal.isFullyPaid, false);
});

test("formatPurchaseOrderNumber generates <CLIENT><7-digit numeric> format like TCS1234567", () => {
  assert.equal(formatPurchaseOrderNumber("TCS", 1234567), "TCS1234567");
  assert.equal(formatPurchaseOrderNumber("TCS", 1000001), "TCS1000001");
  assert.equal(formatPurchaseOrderNumber("Nexucon Pvt Ltd", 42), "NEXU0000042");
});

test("hasBlockingInvoicesForPoEdit locks PO editing until linked invoices are reversed/approved", () => {
  const activeInvoice = { invoiceNo: "INV-1", status: "POSTED", approvalStatus: "Approved", isReversed: false };
  const reversedInvoice = { invoiceNo: "INV-1", status: "REVERSED", approvalStatus: "Approved", isReversed: true };
  const rejectedInvoice = { invoiceNo: "INV-2", status: "PENDING_APPROVAL", approvalStatus: "Rejected", isReversed: false };

  assert.equal(isInvoiceActiveForPO(activeInvoice), true);
  assert.equal(hasBlockingInvoicesForPoEdit([activeInvoice]), true);

  assert.equal(isInvoiceActiveForPO(reversedInvoice), false);
  assert.equal(isInvoiceActiveForPO(rejectedInvoice), false);
  assert.equal(hasBlockingInvoicesForPoEdit([reversedInvoice, rejectedInvoice]), false);
});
