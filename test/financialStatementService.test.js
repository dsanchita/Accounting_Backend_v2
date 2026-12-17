import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateBalanceSheetTotals,
  getSignedTrialBalanceAccountAmount,
} from "../src/modules/Account/services/financialStatementService.js";

test("getSignedTrialBalanceAccountAmount preserves contra-balance signs for Assets and Liabilities", () => {
  assert.equal(
    getSignedTrialBalanceAccountAmount({
      scheduleMainHead: "Assets",
      groupNature: "Asset",
      closingDebit: 45000,
      closingCredit: 0,
    }),
    45000
  );

  // Asset with credit balance (e.g., advance received from customer or bank overdraft) must be negative in Assets
  assert.equal(
    getSignedTrialBalanceAccountAmount({
      scheduleMainHead: "Assets",
      groupNature: "Asset",
      closingDebit: 0,
      closingCredit: 50000,
    }),
    -50000
  );

  assert.equal(
    getSignedTrialBalanceAccountAmount({
      scheduleMainHead: "Equity and Liabilities",
      groupNature: "Liability",
      closingDebit: 0,
      closingCredit: 95464,
    }),
    95464
  );

  // Liability with debit balance (e.g., advance paid to vendor) must be negative in Liabilities
  assert.equal(
    getSignedTrialBalanceAccountAmount({
      scheduleMainHead: "Equity and Liabilities",
      groupNature: "Liability",
      closingDebit: 12000,
      closingCredit: 0,
    }),
    -12000
  );
});

test("calculateBalanceSheetTotals balances when Asset has credit closing balance (customer advance)", () => {
  const assets = [
    { amount: getSignedTrialBalanceAccountAmount({ scheduleMainHead: "Assets", closingDebit: 45000, closingCredit: 0 }) },
    { amount: getSignedTrialBalanceAccountAmount({ scheduleMainHead: "Assets", closingDebit: 48371.9, closingCredit: 0 }) },
    { amount: getSignedTrialBalanceAccountAmount({ scheduleMainHead: "Assets", closingDebit: 0, closingCredit: 50000 }) },
  ];
  const liabilities = [
    { amount: getSignedTrialBalanceAccountAmount({ scheduleMainHead: "Equity and Liabilities", closingDebit: 0, closingCredit: 95464 }) },
  ];
  const equity = [{ amount: -52092.1 }];

  const totals = calculateBalanceSheetTotals(assets, liabilities, equity);
  assert.equal(totals.totalAssets, 43371.9);
  assert.equal(totals.totalEquityAndLiabilities, 43371.9);
  assert.equal(totals.difference, 0);
  assert.equal(totals.isBalanced, true);
});
