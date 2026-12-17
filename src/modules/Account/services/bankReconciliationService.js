import { getBankTransactionModel } from "../models/BankTransaction.js";
import { getBankReconciliationAllocationModel } from "../models/BankReconciliationAllocation.js";
import { getPaymentModel } from "../models/Payment.js";
import { getJournalModel } from "../models/Journal.js";
import { getAccountModel } from "../models/Account.js";
import { getJournalLineModel } from "../models/JournalLine.js";
import { getBankLedgerTransactionModel } from "../models/BankLedgerTransaction.js";
import { getHrmsIntegrationConfigModel } from "../models/HrmsIntegrationConfig.js";

const BANK_KEYWORD_PATTERN = /\b(bank|sbi|hdfc|icici|axis|kotak|pnb|canara|bob|boi|union bank|indusind|idfc|yes bank)\b/i;

/**
 * Checks whether an account ledger represents a bank ledger by group name, account name,
 * or explicit inclusion in HRMS integration settlement bankAccountIds.
 */
export const isBankAccountObject = (account, configuredBankIds = []) => {
  if (!account) return false;
  const accountId = account._id ? String(account._id) : "";
  if (accountId && Array.isArray(configuredBankIds) && configuredBankIds.map(String).includes(accountId)) {
    return true;
  }
  const groupName = String(account.groupName || "");
  const accountName = String(account.name || "");
  return BANK_KEYWORD_PATTERN.test(groupName) || BANK_KEYWORD_PATTERN.test(accountName);
};

/**
 * Normalizes text for strict alphanumeric comparison
 */
const normalize = (text) => String(text || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");

const round2 = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

const PLACEHOLDER_REFS = new Set(["", "-", "--", "NA", "N/A", "NIL", "NONE", "NULL", "0", "0000"]);

const IGNORE_NARRATION_TOKENS = new Set([
  "mmt", "upi", "neft", "rtgs", "imps", "ach", "ecs", "nach", "trf", "trtr", "cr", "dr",
  "bank", "txn", "transfer", "payment", "received", "deposit", "withdrawal", "transactio",
  "transaction", "hdfc", "icici", "sbi", "axis", "kotak", "idfc", "yes", "inr", "the",
  "for", "from", "and", "to", "by", "of", "ref", "no", "id",
]);

/**
 * Parses dates from Excel serials, Indian DD/MM/YYYY [HH:mm:ss AM/PM], DD-MM-YYYY, or ISO formats
 * without swapping Day and Month.
 */
export const parseBankDate = (value) => {
  if (value == null || value === "") return null;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    // Excel epoch Dec 30 1899
    if (value > 20000 && value < 100000) {
      return new Date(Math.round((value - 25569) * 86400 * 1000));
    }
    const asDate = new Date(value);
    return Number.isNaN(asDate.getTime()) ? null : asDate;
  }

  const text = String(value).trim();
  if (!text) return null;

  // 1. Check DD/MM/YYYY or DD-MM-YYYY (with optional time hh:mm[:ss] [AM|PM]) BEFORE JS Date()
  const dmyMatch = text.match(
    /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i
  );
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    let year = Number(dmyMatch[3]);
    if (year < 100) year += 2000;

    let hour = Number(dmyMatch[4] || 0);
    const minute = Number(dmyMatch[5] || 0);
    const second = Number(dmyMatch[6] || 0);
    const meridiem = (dmyMatch[7] || "").toUpperCase();
    if (meridiem === "PM" && hour < 12) hour += 12;
    if (meridiem === "AM" && hour === 12) hour = 0;

    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const parsed = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
      if (
        !Number.isNaN(parsed.getTime()) &&
        parsed.getUTCFullYear() === year &&
        parsed.getUTCMonth() === month - 1 &&
        parsed.getUTCDate() === day
      ) {
        return parsed;
      }
    }
  }

  // 2. Check YYYY-MM-DD[T...] ISO date
  const isoMatch = text.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})(?:[T\s](.*))?$/);
  if (isoMatch) {
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime()) && parsed.getFullYear() > 1970) {
      return parsed;
    }
  }

  // 3. Fallback (e.g. "06 Apr 2026")
  const fallback = new Date(text);
  if (!Number.isNaN(fallback.getTime()) && fallback.getFullYear() > 1970) {
    return fallback;
  }

  return null;
};

export const normalizeNarration = (text = "") => {
  const cleaned = String(text || "")
    .toLowerCase()
    .replace(/[\/\-_.,:;()]+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const rawTokens = cleaned
    .split(" ")
    .map((token) => token.trim())
    .filter(Boolean);

  const tokens = rawTokens.filter((token) => !IGNORE_NARRATION_TOKENS.has(token) && token.length >= 2);
  const extractedReferences = rawTokens.filter((token) => /\d/.test(token) && token.length >= 4);

  return {
    normalizedNarration: tokens.join(" "),
    narrationTokens: [...new Set(tokens)],
    extractedReferences: [...new Set(extractedReferences)],
  };
};

const buildSearchableText = (...parts) =>
  normalizeNarration(parts.filter(Boolean).join(" ")).normalizedNarration;

const cleanReference = (val) => {
  const trimmed = String(val || "").trim();
  if (PLACEHOLDER_REFS.has(trimmed.toUpperCase())) return "";
  return trimmed;
};

const tokenSimilarity = (leftTokens = [], rightText = "") => {
  const rightTokens = new Set(normalizeNarration(rightText).narrationTokens);
  if (!leftTokens.length || !rightTokens.size) return { ratio: 0, sharedTokens: [] };
  const matched = leftTokens.filter((token) => rightTokens.has(token));
  return {
    ratio: matched.length / Math.max(leftTokens.length, rightTokens.size),
    sharedTokens: [...new Set(matched)],
  };
};

/**
 * Matches full or bank-truncated counterparty/employee names (e.g., JAYANTABAR <-> Jayanta Barik).
 */
export const hasPartyNameMatch = (bankText = "", partyCandidates = []) => {
  const bankNorm = normalizeNarration(bankText);
  const bankCompactTokens = bankNorm.narrationTokens.map((t) => t.replace(/[^a-z0-9]/g, ""));
  const bankJoined = bankNorm.narrationTokens.join("");

  for (const candidate of partyCandidates) {
    const cleanCandidate = String(candidate || "").trim();
    if (!cleanCandidate || cleanCandidate.length < 3) continue;

    const candLower = cleanCandidate.toLowerCase();
    const candCompact = candLower.replace(/[^a-z0-9]/g, "");
    const candWords = candLower.split(/\s+/).filter((w) => w.length >= 3);

    if (candCompact.length >= 5 && bankJoined.includes(candCompact)) {
      return { matched: true, matchedName: cleanCandidate };
    }

    // Check bank-truncated tokens like "jayantabar" (10 chars) against "jayantabarik"
    // Require full token prefix match (no chopping) so employees sharing a first name don't collide.
    for (const token of bankCompactTokens) {
      if (token.length >= 6 && candCompact.length >= 6) {
        if (candCompact.startsWith(token) || token.startsWith(candCompact)) {
          return { matched: true, matchedName: cleanCandidate };
        }
      }
    }

    // Multi-word partial match (e.g., "PRONOY KUM" vs "Pronoy Kumar")
    if (candWords.length >= 2) {
      const firstMatch = bankCompactTokens.some((t) => t === candWords[0]);
      const secondPrefix = candWords[1].slice(0, 3);
      const secondMatch = bankCompactTokens.some(
        (t) => t.startsWith(secondPrefix) || candWords[1].startsWith(t)
      );
      if (firstMatch && secondMatch) {
        return { matched: true, matchedName: cleanCandidate };
      }
    }
  }

  return { matched: false, matchedName: null };
};

const hasStrongTextMatch = (left, right) => {
  const a = normalize(left);
  const b = normalize(right);

  if (!a || !b) return false;
  if (a === b) return true;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length > b.length ? a : b;
  return shorter.length >= 6 && longer.includes(shorter);
};

const getAbsoluteAmount = (value) => Math.abs(Number(value || 0));

const getRemainingAmount = (totalAmount, allocatedAmount) =>
  Math.max(0, round2(getAbsoluteAmount(totalAmount) - getAbsoluteAmount(allocatedAmount)));

const formatAmount = (value) => Number(value || 0).toFixed(2);

export const normalizeTransactionType = (value) => {
  const normalized = String(value || "").trim().toUpperCase();
  if (["CR", "CREDIT", "DEPOSIT", "RECEIPT", "PAID IN"].includes(normalized)) return "CREDIT";
  if (["DR", "DEBIT", "WITHDRAWAL", "PAYMENT", "PAID OUT"].includes(normalized)) return "DEBIT";
  return normalized || null;
};

export const areTransactionDirectionsCompatible = (bankTx, ledgerTx) => {
  const bankType = normalizeTransactionType(bankTx?.type || bankTx?.direction);
  const ledgerType = normalizeTransactionType(ledgerTx?.transactionType);

  if (!bankType || !ledgerType) return false;

  // Bank statement direction is opposite to book bank-ledger direction:
  // statement CREDIT (money in bank) -> book DEBIT (asset debit)
  // statement DEBIT (money out of bank) -> book CREDIT (asset credit)
  return (
    (bankType === "CREDIT" && ledgerType === "DEBIT") ||
    (bankType === "DEBIT" && ledgerType === "CREDIT")
  );
};

const logReconciliation = (stage, payload = {}) => {
  const shouldLog =
    process.env.RECONCILIATION_DEBUG === "true" ||
    process.env.NODE_ENV !== "production";

  if (!shouldLog) return;
  console.log(`[BRS][${stage}]`, payload);
};

/**
 * Pure scoring engine comparing one bank statement transaction against one book bank ledger entry.
 */
export const calculateScore = (bankTx, ledgerTx) => {
  const bankRef = normalize(cleanReference(bankTx.referenceNo || bankTx.reference));
  const ledgerRef = normalize(
    cleanReference(
      ledgerTx.referenceNo ||
        ledgerTx.bankReference ||
        ledgerTx.paymentReference ||
        ledgerTx.instrumentNo
    )
  );

  const bankTotalAmount = getAbsoluteAmount(bankTx.amount);
  const ledgerTotalAmount = getAbsoluteAmount(ledgerTx.amount);
  const bankRemaining = getRemainingAmount(bankTotalAmount, bankTx.allocatedAmount);
  const ledgerRemaining = getRemainingAmount(ledgerTotalAmount, ledgerTx.allocatedAmount);

  const directionsCompatible = areTransactionDirectionsCompatible(bankTx, ledgerTx);

  const bankDate = parseBankDate(bankTx.valueDate || bankTx.date || bankTx.transactionDate) || new Date(bankTx.date || bankTx.transactionDate);
  const ledgerDate = parseBankDate(ledgerTx.date) || new Date(ledgerTx.date);
  const dateDiffDays =
    !Number.isNaN(bankDate?.getTime()) && !Number.isNaN(ledgerDate?.getTime())
      ? Math.abs(bankDate.getTime() - ledgerDate.getTime()) / (1000 * 60 * 60 * 24)
      : 999;

  const reasons = [];
  const failures = [];
  let score = 0;

  if (!directionsCompatible) {
    failures.push(
      `Direction mismatch: bank=${normalizeTransactionType(bankTx.type || bankTx.direction) || "UNKNOWN"} book=${normalizeTransactionType(ledgerTx.transactionType) || "UNKNOWN"}`
    );
    return {
      score: 0,
      status: "UNMATCHED",
      matchType: null,
      reasons,
      failures,
      sharedTokens: [],
      facts: {
        bankRef,
        ledgerRef,
        bankAmount: formatAmount(bankRemaining || bankTotalAmount),
        ledgerAmount: formatAmount(ledgerRemaining || ledgerTotalAmount),
        dateDiffDays: Number.isFinite(dateDiffDays) ? dateDiffDays.toFixed(0) : "N/A",
        bankDescription: bankTx.description || "",
        ledgerNarration: ledgerTx.narration || "",
        bankType: normalizeTransactionType(bankTx.type || bankTx.direction),
        ledgerType: normalizeTransactionType(ledgerTx.transactionType),
      },
    };
  }

  const exactRemainingMatch =
    bankRemaining > 0 && ledgerRemaining > 0 && Math.abs(bankRemaining - ledgerRemaining) < 0.01;
  const exactTotalMatch = Math.abs(bankTotalAmount - ledgerTotalAmount) < 0.01;
  const amountMatches = exactRemainingMatch || exactTotalMatch;

  const sameDate = dateDiffDays < 1.01;
  const nearDate = dateDiffDays <= 3.01;
  const weekDate = dateDiffDays <= 7.01;

  const bankNarrationInfo = normalizeNarration(`${bankTx.description || ""} ${bankTx.referenceNo || bankTx.reference || ""}`);
  const bankReferences = [
    bankRef,
    ...(bankTx.extractedReferences || []).map((item) => normalize(cleanReference(item))),
    ...bankNarrationInfo.extractedReferences.map((item) => normalize(item)),
  ].filter((item) => item && item.length >= 4);

  const ledgerNarrationText = `${ledgerTx.narration || ""} ${ledgerTx.searchableText || ""}`;
  const ledgerNarrationInfo = normalizeNarration(ledgerTx.narration || ledgerTx.searchableText || "");
  const isStrongExtractedRef = (token = "") => {
    const clean = normalize(token);
    const digitCount = (clean.match(/\d/g) || []).length;
    return digitCount >= 6 || /^INV[A-Z0-9]*\d+/.test(clean) || (bankRef && clean === bankRef);
  };

  const ledgerReferences = [
    ledgerRef,
    normalize(cleanReference(ledgerTx.bankReference)),
    normalize(cleanReference(ledgerTx.paymentReference)),
    normalize(cleanReference(ledgerTx.instrumentNo)),
    ...(ledgerTx.reconciliationKeywords || []).map((item) => normalize(cleanReference(item))),
    ...ledgerNarrationInfo.extractedReferences.filter(isStrongExtractedRef).map((item) => normalize(item)),
  ].filter((item) => item && item.length >= 4);

  const referenceMatches =
    bankReferences.length > 0 &&
    ledgerReferences.length > 0 &&
    bankReferences.some((left) =>
      ledgerReferences.some(
        (right) =>
          left === right ||
          (left.length >= 6 && right.includes(left)) ||
          (right.length >= 6 && left.includes(right))
      )
    );

  const narrationEval = tokenSimilarity(
    bankTx.narrationTokens?.length ? bankTx.narrationTokens : bankNarrationInfo.narrationTokens,
    ledgerTx.narration || ledgerNarrationText
  );

  // Also derive adjacent word-pairs from narration when counterpartyName isn't explicitly set (e.g. Manual/Excel journals)
  const GENERIC_NARRATION_WORDS = new Set([
    ...IGNORE_NARRATION_TOKENS,
    "salary", "salaries", "paid", "client", "vendor", "office", "expense", "expenses",
    "audit", "fees", "fee", "cheque", "check", "issued", "presented", "expected",
    "short", "utr", "invoice", "bill", "voucher", "account", "journal", "charges",
  ]);
  const narrationWords = String(ledgerTx.narration || "")
    .replace(/[^a-zA-Z\s]/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !GENERIC_NARRATION_WORDS.has(w.toLowerCase()));
  const narrationWordPairs = [];
  for (let i = 0; i < narrationWords.length - 1; i++) {
    narrationWordPairs.push(`${narrationWords[i]} ${narrationWords[i + 1]}`);
  }

  const partyCandidates = [
    ledgerTx.counterpartyName,
    ...(Array.isArray(ledgerTx.reconciliationKeywords) ? ledgerTx.reconciliationKeywords : []),
    ...narrationWordPairs,
  ].filter(Boolean);
  const partyEval = hasPartyNameMatch(`${bankTx.description || ""} ${bankTx.reference || ""}`, partyCandidates);

  const invBankMatches = (`${bankTx.description || ""} ${bankTx.reference || ""}`.match(/INV[A-Z0-9-]*\d+/gi) || []).map(normalize);
  const invBookMatches = (`${ledgerTx.searchableText || ""} ${ledgerTx.referenceNo || ""} ${ledgerTx.paymentReference || ""}`.match(/INV[A-Z0-9-]*\d+/gi) || []).map(normalize);
  const invoiceMatches = invBankMatches.length > 0 && invBankMatches.some((inv) => invBookMatches.includes(inv));

  if (amountMatches) {
    score += 45;
    reasons.push("Exact amount match");
  }

  if (referenceMatches) {
    score += 35;
    reasons.push("Exact reference/UTR match");
  }

  if (sameDate) {
    score += 20;
    reasons.push("Same date");
  } else if (nearDate) {
    score += 15;
    reasons.push(`Date within ${Math.ceil(dateDiffDays)} day(s)`);
  } else if (weekDate) {
    score += 8;
    reasons.push(`Date within ${Math.ceil(dateDiffDays)} days`);
  }

  if (partyEval.matched) {
    score += 20;
    reasons.push(`Party match (${partyEval.matchedName})`);
  }

  if (narrationEval.ratio >= 0.2) {
    score += Math.min(15, Math.max(8, Math.round(25 * narrationEval.ratio)));
    reasons.push("Narration similarity");
  }

  if (invoiceMatches) {
    score += 15;
    reasons.push("Invoice number match");
  }

  // Strict accounting safety guard: NEVER allow auto-match (>= 80) when amounts differ.
  if (!amountMatches) {
    score = Math.min(score, 70);
    failures.push(
      `Amount mismatch: bank=${formatAmount(bankRemaining || bankTotalAmount)} book=${formatAmount(ledgerRemaining || ledgerTotalAmount)}`
    );
  } else {
    score = Math.min(100, score);
  }

  if (!referenceMatches) {
    failures.push(`Reference mismatch: bank=${bankRef || "EMPTY"} book=${ledgerRef || "EMPTY"}`);
  }
  if (dateDiffDays > 7) {
    failures.push(`Date gap too high: ${Math.round(dateDiffDays)} day(s)`);
  }
  if (!partyEval.matched && narrationEval.ratio < 0.2 && !hasStrongTextMatch(bankTx.description, ledgerTx.narration)) {
    failures.push("Narration/party is not a strong match");
  }

  // Distinguish batch splitting (e.g., multiple bank debits matching one bulk book payout)
  const isPartialCandidate =
    !amountMatches &&
    bankRemaining > 0 &&
    ledgerRemaining > 0 &&
    bankRemaining < ledgerRemaining &&
    (partyEval.matched || referenceMatches || narrationEval.ratio >= 0.2 || dateDiffDays <= 3);

  const matchType =
    score >= 80 && amountMatches
      ? "EXACT"
      : isPartialCandidate && score >= 40
        ? "PARTIAL"
        : score >= 55
          ? "POTENTIAL"
          : null;

  return {
    score,
    status: score >= 80 && amountMatches ? "AUTO_MATCHED" : matchType ? "SUGGESTED" : "UNMATCHED",
    matchType,
    reasons,
    failures,
    sharedTokens: narrationEval.sharedTokens,
    facts: {
      bankRef,
      ledgerRef,
      bankAmount: formatAmount(bankRemaining || bankTotalAmount),
      ledgerAmount: formatAmount(ledgerRemaining || ledgerTotalAmount),
      dateDiffDays: Number.isFinite(dateDiffDays) ? dateDiffDays.toFixed(0) : "N/A",
      bankDescription: bankTx.description || "",
      ledgerNarration: ledgerTx.narration || "",
      bankType: normalizeTransactionType(bankTx.type || bankTx.direction),
      ledgerType: normalizeTransactionType(ledgerTx.transactionType),
    },
  };
};

const getStatusFromAmounts = (totalAmount, allocatedAmount) => {
  const total = round2(getAbsoluteAmount(totalAmount));
  const allocated = Math.min(total, round2(getAbsoluteAmount(allocatedAmount)));

  if (allocated <= 0.001) return "UNMATCHED";
  if (allocated >= total - 0.009) return "MATCHED";
  return "PARTIAL";
};

/**
 * Pure helper to match a bulk settlement book entry (e.g. 50-employee HRMS salary batch)
 * against individual bank statement IMPS/NEFT rows for each employee.
 */
export const findBatchSplitMatches = (
  ledgerTx,
  siblingLines = [],
  candidateBankTxs = [],
  alreadyMatchedLabels = new Set()
) => {
  const identifiedLines = (siblingLines || [])
    .filter((line) => String(line._id) !== String(ledgerTx.journalLineId))
    .map((line) => {
      const amount = round2(Math.abs(Number(line.debitAmount || 0) - Number(line.creditAmount || 0)));
      const personName = line.employeeName || line.counterpartyName || "";
      const refHint = cleanReference(line.paymentId || line.paymentReference || "");
      return { line, amount, personName, refHint };
    })
    .filter((item) => item.amount > 0 && (item.personName || item.refHint));

  if (identifiedLines.length < 2) return [];

  let remainingLedger = getRemainingAmount(ledgerTx.amount, ledgerTx.allocatedAmount);
  const usedBankIds = new Set();
  const ledgerDate = parseBankDate(ledgerTx.date) || new Date(ledgerTx.date);
  const matches = [];

  for (const item of identifiedLines) {
    if (remainingLedger < item.amount - 0.009) break;
    const labelKey = `${item.personName.toUpperCase()}|${item.amount.toFixed(2)}`;
    if (alreadyMatchedLabels.has(labelKey)) continue;

    const matchingCandidates = candidateBankTxs.filter((bankTx) => {
      if (usedBankIds.has(String(bankTx._id))) return false;
      if (!areTransactionDirectionsCompatible(bankTx, ledgerTx)) return false;

      const bankRemaining = getRemainingAmount(bankTx.amount, bankTx.allocatedAmount);
      if (Math.abs(bankRemaining - item.amount) >= 0.01) return false;

      const bankDate = parseBankDate(bankTx.valueDate || bankTx.date || bankTx.transactionDate) || new Date(bankTx.date);
      const diffDays =
        !Number.isNaN(bankDate?.getTime()) && !Number.isNaN(ledgerDate?.getTime())
          ? Math.abs(bankDate.getTime() - ledgerDate.getTime()) / (1000 * 60 * 60 * 24)
          : 999;
      if (diffDays > 7.01) return false;

      const bankText = `${bankTx.description || ""} ${bankTx.referenceNo || bankTx.reference || ""}`;
      const nameMatched = item.personName
        ? hasPartyNameMatch(bankText, [item.personName]).matched
        : false;
      const refMatched =
        item.refHint.length >= 4 && normalize(bankText).includes(normalize(item.refHint));

      return nameMatched || refMatched;
    });

    if (matchingCandidates.length === 1) {
      const matchedBank = matchingCandidates[0];
      usedBankIds.add(String(matchedBank._id));
      remainingLedger = round2(remainingLedger - item.amount);
      matches.push({
        bankTx: matchedBank,
        line: item.line,
        amount: item.amount,
        personName: item.personName || item.refHint,
      });
    }
  }

  return matches;
};

export const BankReconciliationService = {
  areTransactionDirectionsCompatible,
  isBankAccountObject,
  normalizeTransactionType,
  normalizeNarration,
  buildSearchableText,
  parseBankDate,
  hasPartyNameMatch,
  calculateScore,
  findBatchSplitMatches,

  async syncPaymentStatusForJournal(companyId, journalId) {
    if (!journalId) return;
    const Payment = await getPaymentModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const payment = await Payment.findOne({ companyId, journalId }).lean();
    if (!payment) return;

    const linkedLedgerTransactions = await BankLedgerTransaction.find({ companyId, journalId }).lean();
    const isFullyReconciled =
      linkedLedgerTransactions.length > 0 &&
      linkedLedgerTransactions.every((item) => item.reconciliationStatus === "MATCHED");
    const isPartiallyReconciled = linkedLedgerTransactions.some(
      (item) => item.reconciliationStatus !== "UNMATCHED"
    );

    const reconciledAmount = linkedLedgerTransactions.reduce(
      (sum, item) => sum + Number(item.allocatedAmount || 0),
      0
    );

    await Payment.findByIdAndUpdate(payment._id, {
      reconciledAmount: round2(reconciledAmount),
      reconciliationStatus: isFullyReconciled
        ? "FULLY_RECONCILED"
        : isPartiallyReconciled
          ? "PARTIALLY_RECONCILED"
          : "NOT_RECONCILED",
      isReconciled: isFullyReconciled,
    });
  },

  async syncAllocationStatus(bankTransactionId, bankLedgerTransactionId) {
    const BankTransaction = await getBankTransactionModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const Allocation = await getBankReconciliationAllocationModel();
    const JournalLine = await getJournalLineModel();

    if (bankTransactionId) {
      const bankTx = await BankTransaction.findById(bankTransactionId).lean();
      if (bankTx) {
        const allocatedAmount = round2(
          (await Allocation.find({ bankTransactionId }).lean()).reduce(
            (sum, item) => sum + Number(item.allocatedAmount || 0),
            0
          )
        );
        const reconciliationStatus = getStatusFromAmounts(bankTx.amount, allocatedAmount);

        await BankTransaction.findByIdAndUpdate(bankTransactionId, {
          allocatedAmount,
          reconciliationStatus,
          isReconciled: reconciliationStatus === "MATCHED",
          ...(reconciliationStatus === "MATCHED" ? { matchSuggestions: [] } : {}),
        });
      }
    }

    if (bankLedgerTransactionId) {
      const ledgerTx = await BankLedgerTransaction.findById(bankLedgerTransactionId).lean();
      if (ledgerTx) {
        const allocatedAmount = round2(
          (await Allocation.find({ bankLedgerTransactionId }).lean()).reduce(
            (sum, item) => sum + Number(item.allocatedAmount || 0),
            0
          )
        );
        const reconciliationStatus = getStatusFromAmounts(ledgerTx.amount, allocatedAmount);

        await BankLedgerTransaction.findByIdAndUpdate(bankLedgerTransactionId, {
          allocatedAmount,
          reconciliationStatus,
          isReconciled: reconciliationStatus === "MATCHED",
        });

        if (ledgerTx.journalLineId) {
          await JournalLine.findByIdAndUpdate(ledgerTx.journalLineId, {
            isReconciled: reconciliationStatus === "MATCHED",
          });
        }

        if (ledgerTx.journalId) {
          await this.syncPaymentStatusForJournal(ledgerTx.companyId, ledgerTx.journalId);
        }
      }
    }
  },

  async cleanupJournalReconciliation(companyId, journalId) {
    if (!journalId) return;
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const Allocation = await getBankReconciliationAllocationModel();

    const ledgerTxs = await BankLedgerTransaction.find({ companyId, journalId }).lean();
    if (!ledgerTxs.length) return;

    const ledgerTxIds = ledgerTxs.map((item) => item._id);
    const allocations = await Allocation.find({
      companyId,
      $or: [
        { bankLedgerTransactionId: { $in: ledgerTxIds } },
        { journalId },
      ],
    }).lean();

    const affectedBankIds = [
      ...new Set(allocations.map((item) => String(item.bankTransactionId)).filter(Boolean)),
    ];

    await Allocation.deleteMany({
      companyId,
      $or: [
        { bankLedgerTransactionId: { $in: ledgerTxIds } },
        { journalId },
      ],
    });
    await BankLedgerTransaction.deleteMany({ companyId, journalId });

    for (const bankTxId of affectedBankIds) {
      await this.syncAllocationStatus(bankTxId, null);
    }
  },

  async ensureBankLedgerTransactionsForJournal(journal, lines, companyId) {
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const JournalLine = await getJournalLineModel();
    const results = [];

    // Fetch all sibling lines of this journal so we can enrich bank lines with counterparty & employee names
    const allJournalLines = await JournalLine.find({ journalId: journal._id }).lean();
    const siblingEmployeeNames = [...new Set(allJournalLines.map((l) => l.employeeName).filter(Boolean))];
    const siblingEmployeeCodes = [...new Set(allJournalLines.map((l) => l.employeeCode).filter(Boolean))];
    const siblingPaymentIds = [...new Set(allJournalLines.map((l) => l.paymentId).filter(Boolean))];
    const siblingCounterparties = [...new Set(allJournalLines.map((l) => l.counterpartyName).filter(Boolean))];
    const siblingDescriptions = [...new Set(allJournalLines.map((l) => l.description).filter(Boolean))];
    const siblingAccountNames = [...new Set(allJournalLines.map((l) => l.accountName).filter(Boolean))];

    for (const line of lines) {
      const isBank = await this.isBankLedger(line.accountId, companyId);
      if (!isBank) continue;

      const debitAmount = Number(line.debitAmount || 0);
      const creditAmount = Number(line.creditAmount || 0);
      const amount = round2(getAbsoluteAmount(debitAmount - creditAmount));
      if (!amount) continue;

      const inferredCounterparty =
        journal.counterpartyName ||
        line.counterpartyName ||
        journal.partyName ||
        siblingEmployeeNames[0] ||
        siblingCounterparties[0] ||
        "";

      const keywords = [
        ...(journal.reconciliationKeywords || []),
        ...(line.reconciliationKeywords || []),
        journal.referenceNumber,
        journal.externalDocNo,
        journal.bankReference,
        journal.paymentReference,
        journal.instrumentNo,
        journal.partyName,
        line.description,
        line.accountName,
        ...siblingEmployeeNames,
        ...siblingEmployeeCodes,
        ...siblingPaymentIds,
        ...siblingCounterparties,
      ].filter(Boolean);

      const searchableText = buildSearchableText(
        journal.searchableText,
        line.searchableText,
        journal.number,
        journal.referenceNumber,
        journal.externalDocNo,
        journal.bankReference,
        journal.paymentReference,
        journal.instrumentNo,
        journal.narration,
        journal.partyName,
        line.description,
        line.accountName,
        ...siblingEmployeeNames,
        ...siblingPaymentIds,
        ...siblingDescriptions,
        ...siblingAccountNames
      );

      const existing = await BankLedgerTransaction.findOne({
        companyId,
        journalId: journal._id,
        journalLineId: line._id,
      }).lean();

      if (existing) {
        // Keep metadata synced if journal header or sibling lines have richer details
        const needsMetadataUpdate =
          existing.searchableText !== searchableText ||
          existing.counterpartyName !== inferredCounterparty ||
          existing.narration !== (line.description || journal.narration || "");
        if (needsMetadataUpdate) {
          const updated = await BankLedgerTransaction.findByIdAndUpdate(
            existing._id,
            {
              $set: {
                date: journal.date,
                referenceNo: journal.referenceNumber || journal.externalDocNo || journal.number || "",
                narration: line.description || journal.narration || "",
                bankReference: journal.bankReference || line.bankReference || "",
                paymentReference: journal.paymentReference || line.paymentReference || journal.referenceNumber || "",
                instrumentNo: journal.instrumentNo || line.instrumentNo || "",
                counterpartyName: inferredCounterparty,
                reconciliationKeywords: [...new Set(keywords)],
                searchableText,
              },
            },
            { new: true }
          ).lean();
          results.push(updated || existing);
        } else {
          results.push(existing);
        }
        continue;
      }

      const ledgerTx = await BankLedgerTransaction.create({
        companyId,
        date: journal.date,
        amount,
        transactionType: debitAmount > creditAmount ? "DEBIT" : "CREDIT",
        referenceNo: journal.referenceNumber || journal.externalDocNo || journal.number || "",
        narration: line.description || journal.narration || "",
        bankReference: journal.bankReference || line.bankReference || "",
        paymentReference: journal.paymentReference || line.paymentReference || journal.referenceNumber || "",
        instrumentNo: journal.instrumentNo || line.instrumentNo || "",
        transactionMode: journal.transactionMode || line.transactionMode || journal.voucherType || "",
        counterpartyName: inferredCounterparty,
        reconciliationKeywords: [...new Set(keywords)],
        searchableText,
        bankLedgerId: line.accountId,
        journalId: journal._id,
        journalLineId: line._id,
        createdBy: journal.createdBy || null,
      });

      results.push(ledgerTx.toObject ? ledgerTx.toObject() : ledgerTx);
    }

    return results;
  },

  /**
   * Automatically reconciles a book bank ledger transaction against imported statement rows.
   */
  async autoReconcile(ledgerTxId) {
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const BankTransaction = await getBankTransactionModel();
    const Allocation = await getBankReconciliationAllocationModel();
    const Payment = await getPaymentModel();

    const ledgerTx = await BankLedgerTransaction.findById(ledgerTxId).lean();
    if (!ledgerTx || ledgerTx.reconciliationStatus === "MATCHED" || ledgerTx.isReconciled) {
      logReconciliation("SKIP_LEDGER", {
        ledgerTxId,
        reason: !ledgerTx ? "Ledger transaction not found" : "Ledger transaction already reconciled",
      });
      return null;
    }

    const { companyId, bankLedgerId } = ledgerTx;
    logReconciliation("START_AUTO", {
      ledgerTxId: String(ledgerTx._id),
      bankLedgerId: String(bankLedgerId),
      amount: formatAmount(ledgerTx.amount),
      reference: ledgerTx.referenceNo || "",
      date: ledgerTx.date,
    });

    const candidates = await BankTransaction.find({
      companyId,
      bankLedgerId,
      reconciliationStatus: { $ne: "MATCHED" },
    }).lean();

    const evaluations = [];
    for (const bankTx of candidates) {
      const evaluation = calculateScore(bankTx, ledgerTx);
      evaluations.push({ bankTx, evaluation });
    }
    evaluations.sort((a, b) => b.evaluation.score - a.evaluation.score);

    const top = evaluations[0] || null;
    const second = evaluations[1] || null;

    if (!top) return null;

    const { bankTx: bestMatch, evaluation: bestEvaluation } = top;
    const highestScore = bestEvaluation.score;

    // Guard against ambiguous ties when two distinct bank rows look equally good at auto-match threshold
    const isAmbiguousTie =
      highestScore >= 80 &&
      second &&
      second.evaluation.score >= 80 &&
      highestScore - second.evaluation.score <= 5;

    if (highestScore >= 80 && !isAmbiguousTie) {
      const existingAllocations = await Allocation.find({ bankTransactionId: bestMatch._id }).lean();
      const alreadyAllocated = existingAllocations.reduce((sum, a) => sum + Number(a.allocatedAmount || 0), 0);
      const remainingBankAmount = getRemainingAmount(bestMatch.amount, alreadyAllocated);

      const ledgerAllocated = (
        await Allocation.find({ bankLedgerTransactionId: ledgerTxId }).lean()
      ).reduce((sum, a) => sum + Number(a.allocatedAmount || 0), 0);
      const remainingLedgerAmount = getRemainingAmount(ledgerTx.amount, ledgerAllocated);

      const allocationAmount = round2(Math.min(remainingLedgerAmount, remainingBankAmount));
      if (allocationAmount > 0) {
        const payment = await Payment.findOne({ companyId, journalId: ledgerTx.journalId }).lean();
        const allocation = await Allocation.create({
          companyId,
          bankTransactionId: bestMatch._id,
          bankLedgerTransactionId: ledgerTxId,
          journalId: ledgerTx.journalId,
          paymentId: payment?._id || null,
          allocatedAmount: allocationAmount,
          matchType: "AUTO",
          matchScore: highestScore,
          reasons: [
            `Auto matched with score ${highestScore}`,
            ...(bestEvaluation.reasons || []),
          ],
        });

        await this.syncAllocationStatus(bestMatch._id, ledgerTxId);
        // Remove this ledger entry from any other bank rows' suggestion lists
        await BankTransaction.updateMany(
          { companyId, bankLedgerId },
          { $pull: { matchSuggestions: { paymentId: String(ledgerTxId) } } }
        );

        logReconciliation("AUTO_MATCH_SUCCESS", {
          ledgerTxId: String(ledgerTx._id),
          bankTransactionId: String(bestMatch._id),
          allocationId: String(allocation._id),
          allocationAmount: formatAmount(allocationAmount),
        });

        return allocation;
      }
    }

    // Store rich diagnostics for any potential or partial candidates (score >= 45)
    for (const { bankTx, evaluation } of evaluations.slice(0, 3)) {
      if (evaluation.score < 45 || !evaluation.matchType) continue;
      const suggestions = Array.isArray(bankTx.matchSuggestions) ? bankTx.matchSuggestions : [];
      const nextSuggestions = [
        ...suggestions.filter((item) => String(item.paymentId) !== String(ledgerTxId)),
        {
          paymentId: String(ledgerTxId),
          score: evaluation.score,
          matchType: evaluation.matchType === "EXACT" ? "POTENTIAL" : evaluation.matchType,
          reference: ledgerTx.referenceNo || ledgerTx.paymentReference || "",
          amount: getRemainingAmount(ledgerTx.amount, ledgerTx.allocatedAmount),
          date: ledgerTx.date,
          narration: ledgerTx.narration || "",
          reasons: evaluation.reasons || [],
          failures: [
            ...(isAmbiguousTie ? ["Multiple candidates tied at auto-match threshold"] : []),
            ...(evaluation.failures || []),
          ],
          sharedTokens: evaluation.sharedTokens || [],
        },
      ]
        .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
        .slice(0, 5);

      await BankTransaction.findByIdAndUpdate(bankTx._id, {
        matchSuggestions: nextSuggestions,
      });
    }

    return null;
  },

  async autoReconcileBatchSplit(ledgerTxId) {
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const BankTransaction = await getBankTransactionModel();
    const JournalLine = await getJournalLineModel();
    const Allocation = await getBankReconciliationAllocationModel();
    const Payment = await getPaymentModel();

    const ledgerTx = await BankLedgerTransaction.findById(ledgerTxId).lean();
    if (!ledgerTx || ledgerTx.reconciliationStatus === "MATCHED" || ledgerTx.isReconciled) {
      return [];
    }

    const { companyId, bankLedgerId, journalId } = ledgerTx;
    const siblingLines = await JournalLine.find({ companyId, journalId }).lean();
    const candidates = await BankTransaction.find({
      companyId,
      bankLedgerId,
      reconciliationStatus: { $ne: "MATCHED" },
    }).lean();

    const existingAllocs = await Allocation.find({
      companyId,
      bankLedgerTransactionId: ledgerTx._id,
    }).lean();
    const alreadyMatchedLabels = new Set();
    for (const alloc of existingAllocs) {
      for (const reason of alloc.reasons || []) {
        const match = String(reason).match(/^Batch-split:\s*(.+?)\s*\(([\d.]+)\)$/i);
        if (match) {
          alreadyMatchedLabels.add(`${match[1].toUpperCase()}|${Number(match[2]).toFixed(2)}`);
        }
      }
    }

    const splitMatches = findBatchSplitMatches(
      ledgerTx,
      siblingLines,
      candidates,
      alreadyMatchedLabels
    );
    if (!splitMatches.length) return [];

    const payment = await Payment.findOne({ companyId, journalId }).lean();
    const createdAllocations = [];
    for (const item of splitMatches) {
      const allocation = await Allocation.create({
        companyId,
        bankTransactionId: item.bankTx._id,
        bankLedgerTransactionId: ledgerTx._id,
        journalId,
        paymentId: payment?._id || null,
        allocatedAmount: item.amount,
        matchType: "AUTO",
        matchScore: 90,
        reasons: [
          "Auto batch-split match",
          `Batch-split: ${item.personName} (${item.amount.toFixed(2)})`,
        ],
      });
      await this.syncAllocationStatus(item.bankTx._id, ledgerTx._id);
      createdAllocations.push(allocation);
    }

    if (createdAllocations.length > 0) {
      const refreshed = await BankLedgerTransaction.findById(ledgerTx._id).lean();
      if (refreshed?.reconciliationStatus === "MATCHED") {
        await BankTransaction.updateMany(
          { companyId, bankLedgerId },
          { $pull: { matchSuggestions: { paymentId: String(ledgerTx._id) } } }
        );
      }
    }

    return createdAllocations;
  },

  async processJournalForReconciliation(journal, lines, companyId) {
    const results = await this.ensureBankLedgerTransactionsForJournal(journal, lines, companyId);

    for (const ledgerTx of results) {
      const single = await this.autoReconcile(ledgerTx._id);
      if (!single) {
        await this.autoReconcileBatchSplit(ledgerTx._id);
      }
    }

    return results;
  },

  async ensureBankLedgerTransactionsForAccount(companyId, bankLedgerId) {
    const Journal = await getJournalModel();
    const JournalLine = await getJournalLineModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();

    const bankLines = await JournalLine.find({ companyId, accountId: bankLedgerId })
      .sort({ createdAt: 1 })
      .lean();

    const journalIds = [...new Set(bankLines.map((line) => String(line.journalId)).filter(Boolean))];
    const journals = journalIds.length
      ? await Journal.find({
          _id: { $in: journalIds },
          companyId,
          isDeleted: { $ne: true },
          status: { $in: ["Posted", "Approved"] },
        }).lean()
      : [];

    const activeJournalIds = new Set(journals.map((j) => String(j._id)));

    // Clean up stale BankLedgerTransaction records whose parent journal was deleted or rejected
    const allExistingLedgerTxs = await BankLedgerTransaction.find({ companyId, bankLedgerId }).lean();
    for (const tx of allExistingLedgerTxs) {
      if (!activeJournalIds.has(String(tx.journalId))) {
        await this.cleanupJournalReconciliation(companyId, tx.journalId);
      }
    }

    if (!bankLines.length) {
      return [];
    }

    const linesByJournalId = new Map();
    bankLines.forEach((line) => {
      const key = String(line.journalId);
      if (!linesByJournalId.has(key)) linesByJournalId.set(key, []);
      linesByJournalId.get(key).push(line);
    });

    const results = [];
    for (const journal of journals) {
      const lines = linesByJournalId.get(String(journal._id)) || [];
      if (!lines.length) continue;
      const ensured = await this.ensureBankLedgerTransactionsForJournal(journal, lines, companyId);
      results.push(...ensured);
    }

    return results;
  },

  async autoReconcileBankLedger(companyId, bankLedgerId) {
    const BankLedgerTransaction = await getBankLedgerTransactionModel();
    const BankTransaction = await getBankTransactionModel();

    await this.ensureBankLedgerTransactionsForAccount(companyId, bankLedgerId);

    // Clear stale suggestions on unmatched bank transactions before fresh pass
    await BankTransaction.updateMany(
      { companyId, bankLedgerId, reconciliationStatus: { $ne: "MATCHED" } },
      { $set: { matchSuggestions: [] } }
    );

    const ledgerTransactions = await BankLedgerTransaction.find({
      companyId,
      bankLedgerId,
      reconciliationStatus: { $ne: "MATCHED" },
    })
      .sort({ date: 1, createdAt: 1 })
      .lean();

    const allocations = [];
    const potentialMatches = [];
    // Pass 1: exact 1-to-1 matching
    for (const ledgerTx of ledgerTransactions) {
      const allocation = await this.autoReconcile(ledgerTx._id);
      if (allocation) allocations.push(allocation);
    }

    // Pass 2: batch-split matching for bulk HRMS salary/claim payouts & multi-party payments
    const remainingLedgers = await BankLedgerTransaction.find({
      companyId,
      bankLedgerId,
      reconciliationStatus: { $ne: "MATCHED" },
    })
      .sort({ date: 1, createdAt: 1 })
      .lean();
    for (const ledgerTx of remainingLedgers) {
      const splitAllocs = await this.autoReconcileBatchSplit(ledgerTx._id);
      if (splitAllocs.length) allocations.push(...splitAllocs);
    }

    const suggestedRows = await BankTransaction.find({
      companyId,
      bankLedgerId,
      reconciliationStatus: { $ne: "MATCHED" },
      "matchSuggestions.0": { $exists: true },
    }).lean();

    for (const row of suggestedRows) {
      for (const s of row.matchSuggestions || []) {
        potentialMatches.push({
          bankTransactionId: row._id,
          bankLedgerTransactionId: s.paymentId,
          score: s.score,
          matchType: s.matchType,
        });
      }
    }

    return { allocations, potentialMatches };
  },

  async isBankLedger(accountId, companyId) {
    const Account = await getAccountModel();
    const HrmsIntegrationConfig = await getHrmsIntegrationConfigModel();
    const [account, config] = await Promise.all([
      Account.findOne({ _id: accountId, companyId }).lean(),
      HrmsIntegrationConfig.findOne({ companyId, isActive: true })
        .select("bankAccountIds")
        .lean(),
    ]);
    if (!account) return false;

    return isBankAccountObject(account, config?.bankAccountIds || []);
  },

  /**
   * True Accounting Bank Reconciliation Statement (BRS) calculation.
   * Reconciles Book Balance -> Reconciled Bank Balance vs. Actual Bank Statement Closing Balance.
   */
  async getBRSReport(companyId, bankLedgerId, asOnDate = null) {
    if (!bankLedgerId) {
      return {
        openingBalance: 0,
        bookBalance: 0,
        unpresentedPayments: 0,
        uncreditedDeposits: 0,
        bankCreditsNotInBooks: 0,
        bankDebitsNotInBooks: 0,
        reconciledBankBalance: 0,
        statementClosingBalance: null,
        timingDifference: 0,
        unexplainedVariance: 0,
        notInBank: 0,
        notInBooks: 0,
        bankBalance: 0,
        difference: 0,
        counts: {
          unpresentedPayments: 0,
          uncreditedDeposits: 0,
          bankCreditsNotInBooks: 0,
          bankDebitsNotInBooks: 0,
        },
      };
    }

    const Account = await getAccountModel();
    const Journal = await getJournalModel();
    const JournalLine = await getJournalLineModel();
    const BankTransaction = await getBankTransactionModel();
    const BankLedgerTransaction = await getBankLedgerTransactionModel();

    const cutoff = asOnDate ? parseBankDate(asOnDate) : null;
    if (cutoff) {
      cutoff.setUTCHours(23, 59, 59, 999);
    }

    // 1. Account Opening Balance + Posted/Approved Journal Lines up to cutoff date
    const account = await Account.findOne({ _id: bankLedgerId, companyId }).lean();
    const rawOpening = Number(account?.openingBalance || 0);
    const openingType = String(account?.openingType || "debit").toLowerCase();
    const openingBalance = openingType === "credit" ? -Math.abs(rawOpening) : Math.abs(rawOpening);

    const journalQuery = {
      companyId,
      isDeleted: { $ne: true },
      status: { $in: ["Posted", "Approved"] },
      ...(cutoff ? { date: { $lte: cutoff } } : {}),
    };
    const validJournals = await Journal.find(journalQuery).select("_id").lean();
    const validJournalIds = validJournals.map((j) => j._id);

    const journalLines = validJournalIds.length
      ? await JournalLine.find({
          companyId,
          accountId: bankLedgerId,
          journalId: { $in: validJournalIds },
        }).lean()
      : [];

    const ledgerMovement = journalLines.reduce(
      (sum, line) => sum + Number(line.debitAmount || 0) - Number(line.creditAmount || 0),
      0
    );
    const bookBalance = round2(openingBalance + ledgerMovement);

    // 2. Unreconciled Book Entries (UNMATCHED or PARTIAL) up to cutoff
    const bookDateFilter = cutoff ? { date: { $lte: cutoff } } : {};
    const unreconciledBookTxs = await BankLedgerTransaction.find({
      companyId,
      bankLedgerId,
      reconciliationStatus: { $in: ["UNMATCHED", "PARTIAL"] },
      ...bookDateFilter,
    }).lean();

    let unpresentedPayments = 0; // Book CREDIT (payments recorded in books, not yet debited by bank) -> ADD
    let uncreditedDeposits = 0;  // Book DEBIT (receipts recorded in books, not yet credited by bank) -> LESS
    let unpresentedCount = 0;
    let uncreditedCount = 0;

    for (const tx of unreconciledBookTxs) {
      const rem = getRemainingAmount(tx.amount, tx.allocatedAmount);
      if (rem <= 0) continue;
      if (normalizeTransactionType(tx.transactionType) === "CREDIT") {
        unpresentedPayments += rem;
        unpresentedCount += 1;
      } else {
        uncreditedDeposits += rem;
        uncreditedCount += 1;
      }
    }

    // 3. Unreconciled Bank Statement Transactions (UNMATCHED or PARTIAL) up to cutoff
    const bankDateFilter = cutoff ? { date: { $lte: cutoff } } : {};
    const unreconciledBankTxs = await BankTransaction.find({
      companyId,
      bankLedgerId,
      reconciliationStatus: { $in: ["UNMATCHED", "PARTIAL"] },
      ...bankDateFilter,
    }).lean();

    let bankCreditsNotInBooks = 0; // Bank CREDIT (direct deposits/interest not yet in books) -> ADD
    let bankDebitsNotInBooks = 0;  // Bank DEBIT (bank charges/auto-debits not yet in books) -> LESS
    let bankCreditsCount = 0;
    let bankDebitsCount = 0;

    for (const tx of unreconciledBankTxs) {
      const rem = getRemainingAmount(tx.amount, tx.allocatedAmount);
      if (rem <= 0) continue;
      if (normalizeTransactionType(tx.type || tx.direction) === "CREDIT") {
        bankCreditsNotInBooks += rem;
        bankCreditsCount += 1;
      } else {
        bankDebitsNotInBooks += rem;
        bankDebitsCount += 1;
      }
    }

    unpresentedPayments = round2(unpresentedPayments);
    uncreditedDeposits = round2(uncreditedDeposits);
    bankCreditsNotInBooks = round2(bankCreditsNotInBooks);
    bankDebitsNotInBooks = round2(bankDebitsNotInBooks);

    // 4. Reconciled Bank Balance derived from Book Balance + Timing/Unrecorded Differences
    const reconciledBankBalance = round2(
      bookBalance +
        unpresentedPayments -
        uncreditedDeposits +
        bankCreditsNotInBooks -
        bankDebitsNotInBooks
    );

    // 5. Latest & Earliest Statement rows from uploaded Bank Statement
    const [latestStatementRow, earliestStatementRow] = await Promise.all([
      BankTransaction.findOne({
        companyId,
        bankLedgerId,
        ...bankDateFilter,
        $or: [{ closingBalance: { $ne: null } }, { balance: { $ne: null } }],
      })
        .sort({ date: -1, statementOrder: -1, postedAt: -1, createdAt: -1 })
        .lean(),
      BankTransaction.findOne({
        companyId,
        bankLedgerId,
        ...bankDateFilter,
        $or: [{ closingBalance: { $ne: null } }, { balance: { $ne: null } }],
      })
        .sort({ date: 1, statementOrder: 1, postedAt: 1, createdAt: 1 })
        .lean(),
    ]);

    const rawStatementClosing =
      latestStatementRow?.closingBalance ?? latestStatementRow?.balance ?? null;
    const statementClosingBalance =
      rawStatementClosing !== null && Number.isFinite(Number(rawStatementClosing))
        ? round2(Number(rawStatementClosing))
        : null;

    let impliedStatementOpeningBalance = null;
    if (earliestStatementRow) {
      const firstClosing = earliestStatementRow.closingBalance ?? earliestStatementRow.balance;
      if (firstClosing !== null && Number.isFinite(Number(firstClosing))) {
        const firstSigned =
          normalizeTransactionType(earliestStatementRow.type || earliestStatementRow.direction) === "CREDIT"
            ? Number(earliestStatementRow.amount || 0)
            : -Number(earliestStatementRow.amount || 0);
        impliedStatementOpeningBalance = round2(Number(firstClosing) - firstSigned);
      }
    }

    const openingBalanceGap =
      impliedStatementOpeningBalance !== null
        ? round2(impliedStatementOpeningBalance - openingBalance)
        : 0;

    const timingDifference = round2(reconciledBankBalance - bookBalance);
    const unexplainedVariance =
      statementClosingBalance !== null
        ? round2(statementClosingBalance - reconciledBankBalance)
        : 0;

    return {
      asOnDate: cutoff ? cutoff.toISOString() : null,
      openingBalance: round2(openingBalance),
      impliedStatementOpeningBalance,
      openingBalanceGap,
      bookBalance,
      unpresentedPayments,
      uncreditedDeposits,
      bankCreditsNotInBooks,
      bankDebitsNotInBooks,
      reconciledBankBalance,
      statementClosingBalance,
      timingDifference,
      unexplainedVariance,
      // Legacy aliases retained cleanly so existing cards/consumers stay consistent
      notInBank: round2(unpresentedPayments - uncreditedDeposits),
      notInBooks: round2(bankDebitsNotInBooks - bankCreditsNotInBooks),
      bankBalance: statementClosingBalance !== null ? statementClosingBalance : reconciledBankBalance,
      difference:
        statementClosingBalance !== null
          ? round2(statementClosingBalance - bookBalance)
          : timingDifference,
      counts: {
        unpresentedPayments: unpresentedCount,
        uncreditedDeposits: uncreditedCount,
        bankCreditsNotInBooks: bankCreditsCount,
        bankDebitsNotInBooks: bankDebitsCount,
      },
    };
  },
};
