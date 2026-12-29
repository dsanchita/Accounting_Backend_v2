import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import {
  generatePdfFromWord,
  generateStructuredDocumentPdf,
  generateWordDocument,
} from "../src/utils/documentGenerator.js";

test("generateStructuredDocumentPdf creates valid A4 PDF for Invoice without LibreOffice", async () => {
  const pdfBuffer = await generateStructuredDocumentPdf({
    docType: "invoice",
    templateName: "Invoice-Template With Signeture.docx",
    withSignature: true,
    data: {
      InvoiceNo: "INV-2026-0001",
      InvoiceDate: "29/12/2026",
      DueDate: "15/01/2027",
      purchaseorderreference: "TCS1000001",
      referenceDate: "27/12/2026",
      Currency: "INR",
      AmountDue: "14160.00",
      PaymentMode: "Bank Transfer",
      TotalTaxableValue: "12000.00",
      CGST: "1080.00",
      SGST: "1080.00",
      IGST: "0.00",
      ValueInFigure: "Fourteen Thousand One Hundred Sixty Rupees Only",
      BillToClientName: "TCS",
      BillToAddress: "Salt Lake Sector 5, Kolkata",
      BillToStateCode: "19",
      BillToGSTIN: "19AABCT1234A1Z5",
      ShipToClientName: "TCS",
      ShipToAddress: "Salt Lake Sector 5, Kolkata",
      ShipToStateCode: "19",
      ShipToGSTIN: "19AABCT1234A1Z5",
      items: [
        {
          index: 1,
          description: "Consulting Retainer",
          hsnSac: "998314",
          quantity: 1,
          rate: "12000.00",
          taxableValue: "12000.00",
          gstRate: 18,
          gstAmount: "2160.00",
          total: "14160.00",
        },
      ],
    },
  });

  assert.ok(Buffer.isBuffer(pdfBuffer));
  assert.equal(pdfBuffer.subarray(0, 5).toString("utf8"), "%PDF-");
  const loaded = await PDFDocument.load(pdfBuffer);
  assert.equal(loaded.getPageCount(), 1);
});

test("generatePdfFromWord falls back cleanly when LibreOffice is disabled/missing for PO", async () => {
  const prevForce = process.env.FORCE_PURE_JS_PDF;
  process.env.FORCE_PURE_JS_PDF = "true";
  try {
    const poData = {
      PurchaseOrderNo: "TCS1000001",
      poDate: "29/12/2026",
      DueDate: "31/01/2027",
      purchaseorderreference: "REF-TCS-01",
      referenceDate: "29/12/2026",
      Currency: "INR",
      AmountDue: "59000.00",
      PaymentMode: "milestone",
      TotalTaxableValue: "50000.00",
      CGST: "4500.00",
      SGST: "4500.00",
      IGST: "0.00",
      ValueInFigure: "Fifty Nine Thousand Rupees Only",
      BillToClientName: "TCS",
      BillToAddress: "Kolkata",
      BillToStateCode: "19",
      BillToGSTIN: "19AABCT1234A1Z5",
      ShipToClientName: "TCS",
      ShipToAddress: "Kolkata",
      ShipToStateCode: "19",
      ShipToGSTIN: "19AABCT1234A1Z5",
      items: Array.from({ length: 30 }, (_, idx) => ({
        index: idx + 1,
        description: `Line item deliverable #${idx + 1}`,
        hsnSac: "9983",
        quantity: 1,
        rate: "1666.67",
        taxableValue: "1666.67",
        gstRate: 18,
        gstAmount: "300.00",
        total: "1966.67",
      })),
    };

    const wordBuf = await generateWordDocument("PurchaseOrder-Template Without Signature.docx", poData);
    const pdfBuf = await generatePdfFromWord(wordBuf, {
      docType: "purchase_order",
      templateName: "PurchaseOrder-Template Without Signature.docx",
      data: poData,
      withSignature: false,
    });

    assert.equal(pdfBuf.subarray(0, 5).toString("utf8"), "%PDF-");
    const loaded = await PDFDocument.load(pdfBuf);
    assert.ok(loaded.getPageCount() >= 2, "Expected multi-page pagination for 30 items");
  } finally {
    if (prevForce === undefined) delete process.env.FORCE_PURE_JS_PDF;
    else process.env.FORCE_PURE_JS_PDF = prevForce;
  }
});
