import test from "node:test";
import assert from "node:assert/strict";
import {
  parseBankDate,
  hasPartyNameMatch,
  calculateScore,
  areTransactionDirectionsCompatible,
  normalizeNarration,
  findBatchSplitMatches,
  isBankAccountObject,
} from "../src/modules/Account/services/bankReconciliationService.js";

test("parseBankDate parses Indian DD/MM/YYYY and DD/MM/YYYY HH:mm:ss AM/PM without swapping day/month", () => {
  const april6 = parseBankDate("06/04/2026");
  assert.ok(april6 instanceof Date);
  assert.equal(april6.getUTCFullYear(), 2026);
  assert.equal(april6.getUTCMonth(), 3); // April (0-indexed)
  assert.equal(april6.getUTCDate(), 6);

  const april6WithTime = parseBankDate("06/04/2026 01:44:43 PM ");
  assert.equal(april6WithTime.getUTCMonth(), 3);
  assert.equal(april6WithTime.getUTCDate(), 6);
  assert.equal(april6WithTime.getUTCHours(), 13);
  assert.equal(april6WithTime.getUTCMinutes(), 44);

  const june11 = parseBankDate("11/06/2026 02:29:33 AM");
  assert.equal(june11.getUTCMonth(), 5); // June (0-indexed)
  assert.equal(june11.getUTCDate(), 11);
  assert.equal(june11.getUTCHours(), 2);
});

test("hasPartyNameMatch matches ICICI truncated IMPS names to full employee/party names", () => {
  assert.equal(
    hasPartyNameMatch("MMT/IMPS/609613373668/MarSal26/JAYANTABAR/IBKL0000400", ["Jayanta Barik"]).matched,
    true
  );
  assert.equal(
    hasPartyNameMatch("MMT/IMPS/609613363278/MarSal26/SANCHITADA/SBIN0004784", ["Sanchita Das"]).matched,
    true
  );
  assert.equal(
    hasPartyNameMatch("MMT/IMPS/609711312105/MarSal26/AVISHEKCHA/UJVN0003332", ["Avishek Chakraborty"]).matched,
    true
  );
  assert.equal(
    hasPartyNameMatch("MMT/IMPS/6100468933345e435/IMPS transactio/PRONOY KUM/HDFC Bank", ["Pronoy Kumar"]).matched,
    true
  );
  assert.equal(
    hasPartyNameMatch("MMT/IMPS/609613373668/MarSal26/JAYANTABAR/IBKL0000400", ["Anasuya Jana"]).matched,
    false
  );
});

test("areTransactionDirectionsCompatible enforces opposite Bank vs Book directions", () => {
  assert.equal(
    areTransactionDirectionsCompatible({ type: "CREDIT" }, { transactionType: "DEBIT" }),
    true
  );
  assert.equal(
    areTransactionDirectionsCompatible({ type: "DEBIT" }, { transactionType: "CREDIT" }),
    true
  );
  assert.equal(
    areTransactionDirectionsCompatible({ type: "CREDIT" }, { transactionType: "CREDIT" }),
    false
  );
  assert.equal(
    areTransactionDirectionsCompatible({ type: "DEBIT" }, { transactionType: "DEBIT" }),
    false
  );
});

test("calculateScore auto-matches IMPS salary payout with truncated employee name & exact amount/date", () => {
  const bankTx = {
    date: parseBankDate("06/04/2026"),
    valueDate: parseBankDate("06/04/2026"),
    amount: 10000,
    type: "DR",
    referenceNo: "S59625643",
    description: "MMT/IMPS/609613373668/MarSal26/JAYANTABAR/IBKL0000400",
    allocatedAmount: 0,
  };

  const ledgerTx = {
    date: new Date("2026-04-06T00:00:00Z"),
    amount: 10000,
    transactionType: "CREDIT",
    referenceNo: "PAY-20260406-ABC",
    narration: "Salary disbursement MarSal26",
    counterpartyName: "Jayanta Barik",
    reconciliationKeywords: ["Jayanta Barik", "MarSal26"],
    searchableText: "salary disbursement marsal26 jayanta barik",
    allocatedAmount: 0,
  };

  const evalRes = calculateScore(bankTx, ledgerTx);
  assert.equal(evalRes.status, "AUTO_MATCHED");
  assert.ok(evalRes.score >= 80, `Expected score >= 80, got ${evalRes.score}`);
});

test("calculateScore NEVER auto-matches when amounts differ even if reference and date match", () => {
  const bankTx = {
    date: parseBankDate("10/04/2026"),
    amount: 925000,
    type: "CREDIT",
    referenceNo: "S1686499",
    description: "MMT/IMPS/6100468933345e435/IMPS transactio/PRONOY KUM/HDFC Bank",
    allocatedAmount: 0,
  };

  const ledgerTx = {
    date: parseBankDate("10/04/2026"),
    amount: 900000, // different amount!
    transactionType: "DEBIT",
    referenceNo: "S1686499",
    narration: "Receipt from Pronoy Kumar",
    counterpartyName: "Pronoy Kumar",
    reconciliationKeywords: ["Pronoy Kumar", "S1686499"],
    allocatedAmount: 0,
  };

  const evalRes = calculateScore(bankTx, ledgerTx);
  assert.notEqual(evalRes.status, "AUTO_MATCHED");
  assert.ok(evalRes.score <= 70, `Expected capped score <= 70, got ${evalRes.score}`);
  assert.ok(evalRes.failures.some((f) => f.includes("Amount mismatch")));
});

test("calculateScore detects PARTIAL batch candidate when bulk book payout splits into individual bank IMPS rows", () => {
  const bankTx = {
    date: parseBankDate("06/04/2026"),
    amount: 10000,
    type: "DEBIT",
    referenceNo: "S59625643",
    description: "MMT/IMPS/609613373668/MarSal26/JAYANTABAR/IBKL0000400",
    allocatedAmount: 0,
  };

  const bulkLedgerTx = {
    date: parseBankDate("06/04/2026"),
    amount: 30000, // Batch of 3 employees @ 10000 each
    transactionType: "CREDIT",
    referenceNo: "PAY-MAR-2026",
    narration: "HRMS salary disbursement (3 employees)",
    reconciliationKeywords: ["Jayanta Barik", "Sanchita Das", "Avishek Chakraborty"],
    searchableText: "hrms salary disbursement jayanta barik sanchita das avishek chakraborty",
    allocatedAmount: 0,
  };

  const evalRes = calculateScore(bankTx, bulkLedgerTx);
  assert.equal(evalRes.status, "SUGGESTED");
  assert.equal(evalRes.matchType, "PARTIAL");
  assert.ok(evalRes.reasons.some((r) => r.includes("Party match")));
});

test("normalizeNarration strips noisy bank tokens while keeping utr/ref and party tokens", () => {
  const res = normalizeNarration("MMT/IMPS/609613373668/MarSal26/JAYANTABAR/IBKL0000400");
  assert.ok(res.extractedReferences.includes("609613373668"));
  assert.ok(res.extractedReferences.includes("ibkl0000400"));
  assert.ok(res.narrationTokens.includes("jayantabar"));
  assert.ok(!res.narrationTokens.includes("imps"));
  assert.ok(!res.narrationTokens.includes("mmt"));
});

test("findBatchSplitMatches auto-reconciles a 50-employee HRMS salary batch against 50 individual ICICI IMPS bank rows", () => {
  const firstNames = ["Jayanta", "Sanchita", "Avishek", "Anasuya", "Pronoy", "Rohan", "Priya", "Subham", "Neha", "Kiran"];
  const lastNames = ["Barik", "Das", "Chakraborty", "Jana", "Kumar"];
  const siblingLines = [];
  const candidateBankTxs = [];
  let totalAmount = 0;

  for (let i = 0; i < 50; i++) {
    const first = firstNames[i % firstNames.length];
    const last = `${lastNames[Math.floor(i / firstNames.length)]}${i + 1}`;
    const fullName = `${first} ${last}`;
    const truncated = fullName.replace(/\s+/g, "").toUpperCase().slice(0, 10);
    const salary = 10000 + (i % 5) * 500;
    totalAmount += salary;

    siblingLines.push({
      _id: `line-${i}`,
      employeeName: fullName,
      debitAmount: salary,
      creditAmount: 0,
      paymentId: `PMT-${1000 + i}`,
    });

    candidateBankTxs.push({
      _id: `bank-${i}`,
      date: parseBankDate("06/04/2026"),
      valueDate: parseBankDate("06/04/2026"),
      amount: salary,
      type: "DR",
      referenceNo: `S5962${1000 + i}`,
      description: `MMT/IMPS/${609613370000 + i}/MarSal26/${truncated}/IBKL0000400`,
      allocatedAmount: 0,
    });
  }

  // Reverse bank order to prove matching is order-independent
  candidateBankTxs.reverse();

  const bulkBankLedgerTx = {
    _id: "bank-ledger-batch-1",
    journalLineId: "line-bank",
    date: parseBankDate("06/04/2026"),
    amount: totalAmount,
    transactionType: "CREDIT",
    allocatedAmount: 0,
  };

  const matches = findBatchSplitMatches(bulkBankLedgerTx, siblingLines, candidateBankTxs);
  assert.equal(matches.length, 50);
  const matchedSum = matches.reduce((sum, m) => sum + m.amount, 0);
  assert.equal(matchedSum, totalAmount);
});

test("calculateScore auto-matches Excel-uploaded journal when UTR and counterparty name are inside narration", () => {
  const bankTx = {
    date: new Date("2026-04-25T00:00:00.000Z"),
    valueDate: new Date("2026-04-25T00:00:00.000Z"),
    amount: 15000,
    type: "DEBIT",
    referenceNo: "S59621025",
    description: "MMT/IMPS/609613371025/AprSal26/PRONOYKUMA/IBKL0000400",
    extractedReferences: ["609613371025", "aprsal26", "ibkl0000400", "S59621025"],
    narrationTokens: ["609613371025", "aprsal26", "pronoykuma", "ibkl0000400"],
    allocatedAmount: 0,
  };

  const ledgerTx = {
    date: new Date("2026-04-25T00:00:00.000Z"),
    amount: 15000,
    transactionType: "CREDIT",
    referenceNo: "EXCEL-09F566-1797491575420-025",
    narration: "AprSal26 salary paid to Pronoy Kumar UTR 609613371025",
    counterpartyName: "",
    reconciliationKeywords: ["Bank Account"],
    searchableText: "excel 09f566 1797491575420 025 aprsal26 salary paid pronoy kumar utr 609613371025 account office expenses account",
    allocatedAmount: 0,
  };

  const evalRes = calculateScore(bankTx, ledgerTx);
  assert.equal(evalRes.status, "AUTO_MATCHED");
  assert.equal(evalRes.score, 100);
  assert.ok(evalRes.reasons.includes("Exact reference/UTR match"));
  assert.ok(evalRes.reasons.some((r) => r.includes("Pronoy Kumar")));
});

test("isBankAccountObject recognizes Bank Accounts group, Bank-named Current Assets ledgers, and HRMS-configured IDs", () => {
  assert.equal(
    isBankAccountObject({ _id: "6ae352dd6dbbeb11ab7c045a", name: "Bank Account", groupName: "Bank Accounts" }),
    true
  );
  assert.equal(
    isBankAccountObject({ _id: "6ac8b958dcce48f61ce1a481", name: "Bank", groupName: "Current Assets" }),
    true
  );
  assert.equal(
    isBankAccountObject({ _id: "6ae123", name: "HDFC Corporate", groupName: "Current Assets" }),
    true
  );
  assert.equal(
    isBankAccountObject({ _id: "6ae999", name: "Treasury Clearing", groupName: "Current Assets" }, ["6ae999"]),
    true
  );
  assert.equal(
    isBankAccountObject({ _id: "6ae888", name: "Office Expenses", groupName: "Indirect Expenses" }),
    false
  );
});

