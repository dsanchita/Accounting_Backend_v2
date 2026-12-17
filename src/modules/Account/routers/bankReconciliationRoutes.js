import express from "express";
import { protect } from "../../../middlewares/authMiddleware.js";
import {
  autoReconcileBankTransactions,
  createEntryFromBankTransaction,
  createPaymentFromBankTransaction,
  deleteBankTransaction,
  deleteImportBatch,
  getBankReconciliationStatement,
  getMonthlyReconciliationReport,
  getReconciliationOverview,
  importBankTransactions,
  manualReconcileBankTransaction,
  unlinkReconciliation,
} from "../controllers/bankReconciliationController.js";

const router = express.Router();

router.use(protect);

router.get("/overview/:companyId", getReconciliationOverview);
router.get("/report/monthly/:companyId", getMonthlyReconciliationReport);
router.get("/brs/:companyId", getBankReconciliationStatement);
router.post("/bank/import", importBankTransactions);
router.delete("/bank/:companyId/:bankTransactionId", deleteBankTransaction);
router.delete("/bank/batch/:companyId/:importBatchId", deleteImportBatch);
router.post("/reconcile/auto/:companyId", autoReconcileBankTransactions);
router.post("/reconcile/manual", manualReconcileBankTransaction);
router.post("/reconcile/unlink", unlinkReconciliation);
router.post("/reconcile/create-payment", createPaymentFromBankTransaction);
router.post("/reconcile/create-entry", createEntryFromBankTransaction);

export default router;
