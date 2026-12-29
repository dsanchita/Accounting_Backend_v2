import PizZip from "pizzip";
import Docxtemplater from "docxtemplater";
import libre from "libreoffice-convert";
import mammoth from "mammoth";
import PDFDocument from "pdfkit";
import fsSync from "fs";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const resolveTemplatesDir = () => {
  const repoRelative = path.resolve(__dirname, "../../Templates");
  if (fsSync.existsSync(repoRelative)) return repoRelative;
  return path.join(process.cwd(), "Templates");
};

const TEMPLATES_DIR = resolveTemplatesDir();
const logoBufferCache = new Map();

/**
 * Format date to DD/MM/YYYY
 */
export const formatDate = (date) => {
  if (!date) return "";
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return "";
  const day = String(d.getDate()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
};

const pdfSafeText = (value = "") =>
  String(value ?? "")
    .replace(/₹/g, "Rs. ")
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, " ")
    .trim();

const formatCurrencyCode = (currency = "INR") => {
  const code = String(currency || "INR").trim().toUpperCase();
  if (["RS", "₹", "RUPEE", "RUPEES"].includes(code)) return "INR";
  return code || "INR";
};

const hasLibreOfficeBinary = () => {
  if (process.env.FORCE_PURE_JS_PDF === "true") return false;
  const candidates = [
    process.env.LIBREOFFICE_PATH,
    process.env.SOFFICE_PATH,
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    "/usr/bin/soffice",
    "/usr/bin/libreoffice",
    "/usr/local/bin/soffice",
    "/usr/local/bin/libreoffice",
  ].filter(Boolean);

  if (candidates.some((p) => fsSync.existsSync(p))) return true;

  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    if (
      fsSync.existsSync(path.join(dir, "soffice")) ||
      fsSync.existsSync(path.join(dir, "libreoffice"))
    ) {
      return true;
    }
  }
  return false;
};

const extractTemplateLogoBuffer = async (templateName) => {
  if (!templateName) return null;
  if (logoBufferCache.has(templateName)) {
    return logoBufferCache.get(templateName);
  }
  try {
    const templatePath = path.join(TEMPLATES_DIR, templateName);
    const content = await fs.readFile(templatePath, "binary");
    const zip = new PizZip(content);
    const entry = zip.files["word/media/image1.jpeg"] || zip.files["word/media/image1.jpg"];
    const buf = entry ? entry.asNodeBuffer() : null;
    logoBufferCache.set(templateName, buf);
    return buf;
  } catch {
    logoBufferCache.set(templateName, null);
    return null;
  }
};

const buildPdfBuffer = (renderFn) =>
  new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: "A4", margin: 36, bufferPages: true });
      const chunks = [];
      doc.on("data", (chunk) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      renderFn(doc);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });

const resolveCompanyProfile = (company = null) => {
  const reg = company?.registeredAddress || {};
  const addressParts = [reg.line1, reg.city, reg.state, reg.country, reg.pincode].filter(Boolean);
  const bank = company?.bankDetails || {};
  return {
    name: pdfSafeText(company?.name || "Nexucon Consultancy Services Private Limited"),
    address: pdfSafeText(
      addressParts.length > 0
        ? addressParts.join(", ")
        : "Methopara, 60/N/3, Madhyamgram, North Twenty Four Parganas, West Bengal, 700132"
    ),
    pan: pdfSafeText(company?.taxDetails?.pan || "AAICN7264L"),
    gstin: pdfSafeText(company?.taxDetails?.gstin || "19AAICN7264L1ZR"),
    bankName: pdfSafeText(bank.bankName || "ICICI Bank"),
    accountName: pdfSafeText(bank.accountHolderName || "NEXUCON CONSULTANCY SERVICES PRIVATE"),
    accountNumber: pdfSafeText(bank.accountNumber || "128005500629"),
    branchName: pdfSafeText(company?.branchName || "Baranagar"),
    ifsc: pdfSafeText(bank.ifsc || "ICIC0001280"),
    authorizedSignatory: pdfSafeText(company?.authorizedSignatory || "Authorized Signatory"),
  };
};

/**
 * Pure-JS A4 vector PDF renderer (works locally and on any deployed server without LibreOffice).
 */
export const generateStructuredDocumentPdf = async ({
  docType = "invoice",
  templateName = "",
  data = {},
  rawDoc = {},
  company = null,
  withSignature = false,
} = {}) => {
  const isPO = docType === "purchase_order";
  const profile = resolveCompanyProfile(company);
  const logoBuffer = await extractTemplateLogoBuffer(
    templateName ||
      (isPO
        ? "PurchaseOrder-Template Without Signature.docx"
        : "Invoice-Template without signeture.docx")
  );

  const currency = formatCurrencyCode(data.Currency || rawDoc.currency || "INR");
  const docNumber = pdfSafeText(isPO ? data.PurchaseOrderNo || rawDoc.poNumber : data.InvoiceNo || rawDoc.invoiceNo);
  const docDate = pdfSafeText(isPO ? data.poDate : data.InvoiceDate);
  const dueDate = pdfSafeText(data.DueDate);
  const refValue = pdfSafeText(data.purchaseorderreference || rawDoc.poreferencevalue || rawDoc.poNumber || "");
  const refDate = pdfSafeText(data.referenceDate);
  const paymentMode = pdfSafeText(data.PaymentMode || rawDoc.paymentMode || rawDoc.paymentTerms || "");

  const items = Array.isArray(data.items) ? data.items : [];
  const totalTaxable = Number(rawDoc.totalTaxableValue ?? data.TotalTaxableValue ?? 0).toFixed(2);
  const cgst = Number(rawDoc.totalCGSTAmount ?? data.CGST ?? 0).toFixed(2);
  const sgst = Number(rawDoc.totalSGSTAmount ?? data.SGST ?? 0).toFixed(2);
  const igst = Number(rawDoc.totalIGSTAmount ?? data.IGST ?? 0).toFixed(2);
  const grandTotal = Number(data.AmountDue ?? rawDoc.amountDue ?? rawDoc.totalAmount ?? 0).toFixed(2);
  const valueInWords = pdfSafeText(data.ValueInFigure || rawDoc.valueInWords || "");

  return buildPdfBuffer((doc) => {
    const left = 36;
    const right = doc.page.width - 36;
    const fullW = right - left;
    const bottomLimit = doc.page.height - 48;

    const accentBg = isPO ? "#92400e" : "#1e3a8a";
    const accentLight = isPO ? "#fef3c7" : "#eff6ff";
    const accentBorder = isPO ? "#f59e0b" : "#93c5fd";

    // Header band
    let y = 32;
    let textLeft = left;
    if (logoBuffer) {
      try {
        doc.image(logoBuffer, left, y, { fit: [64, 48] });
        textLeft = left + 74;
      } catch {
        textLeft = left;
      }
    }

    doc.font("Helvetica-Bold").fontSize(13).fillColor("#0f172a").text(profile.name, textLeft, y, {
      width: 280,
    });
    const nameBottom = doc.y + 2;
    doc.font("Helvetica").fontSize(8).fillColor("#475569").text(profile.address, textLeft, nameBottom, {
      width: 280,
    });
    const addrBottom = doc.y + 2;
    doc
      .font("Helvetica-Bold")
      .fontSize(8)
      .fillColor("#334155")
      .text(`PAN: ${profile.pan}   |   GSTIN: ${profile.gstin}`, textLeft, addrBottom, { width: 280 });
    const leftHeaderBottom = Math.max(doc.y, y + 52);

    // Document title badge on top right
    const badgeW = 165;
    const badgeX = right - badgeW;
    doc.roundedRect(badgeX, y, badgeW, 24, 4).fill(accentBg);
    doc
      .font("Helvetica-Bold")
      .fontSize(11)
      .fillColor("#ffffff")
      .text(isPO ? "PURCHASE ORDER" : "TAX INVOICE", badgeX, y + 6, {
        width: badgeW,
        align: "center",
      });

    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#0f172a").text(docNumber || "-", badgeX, y + 30, {
      width: badgeW,
      align: "right",
    });
    doc.font("Helvetica").fontSize(8).fillColor("#475569").text(`Date: ${docDate || "-"}`, badgeX, y + 44, {
      width: badgeW,
      align: "right",
    });

    y = Math.max(leftHeaderBottom, y + 60) + 10;
    doc.moveTo(left, y).lineTo(right, y).strokeColor("#cbd5e1").lineWidth(0.8).stroke();
    y += 8;

    // Metadata strip
    const metaItems = [
      { label: isPO ? "PO Number" : "Invoice No", value: docNumber || "-" },
      { label: isPO ? "PO Date" : "Invoice Date", value: docDate || "-" },
      { label: "Due Date", value: dueDate || "-" },
      { label: isPO ? "Vendor / PO Ref" : "PO Reference", value: refValue || "-" },
      { label: "Currency", value: currency },
      { label: isPO ? "Payment Terms" : "Payment Mode", value: paymentMode || "-" },
    ];
    if (refDate) metaItems.push({ label: "Reference Date", value: refDate });

    const metaCols = 3;
    const metaColW = fullW / metaCols;
    const metaRows = Math.ceil(metaItems.length / metaCols);
    const metaBoxH = metaRows * 26 + 8;
    doc.roundedRect(left, y, fullW, metaBoxH, 4).fillAndStroke("#f8fafc", "#e2e8f0");

    metaItems.forEach((m, idx) => {
      const col = idx % metaCols;
      const row = Math.floor(idx / metaCols);
      const mx = left + col * metaColW + 8;
      const my = y + row * 26 + 6;
      doc.font("Helvetica-Bold").fontSize(7).fillColor("#64748b").text(m.label.toUpperCase(), mx, my, {
        width: metaColW - 14,
      });
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#0f172a").text(pdfSafeText(m.value), mx, my + 9, {
        width: metaColW - 14,
        ellipsis: true,
      });
    });

    y += metaBoxH + 10;

    // Party Boxes (Billed To & Shipped To)
    const boxGap = 12;
    const boxW = (fullW - boxGap) / 2;
    const renderPartyLines = (title, name, addr, stateCode, gstin) => [
      title,
      pdfSafeText(name || "-"),
      pdfSafeText(addr || "-"),
      `State Code: ${pdfSafeText(stateCode || "N/A")}   |   GSTIN: ${pdfSafeText(gstin || "N/A")}`,
    ];
    const billLines = renderPartyLines(
      isPO ? "VENDOR / PARTY DETAILS" : "DETAILS OF RECEIVER | BILLED TO",
      data.BillToClientName,
      data.BillToAddress,
      data.BillToStateCode,
      data.BillToGSTIN
    );
    const shipLines = renderPartyLines(
      isPO ? "DELIVER TO | SHIPPED TO" : "DETAILS OF CONSIGNEE | SHIPPED TO",
      data.ShipToClientName,
      data.ShipToAddress,
      data.ShipToStateCode,
      data.ShipToGSTIN
    );

    const calcPartyHeight = (lines) => {
      const addrH = doc.heightOfString(lines[2], { width: boxW - 16 });
      return Math.max(66, 40 + addrH);
    };
    const partyBoxH = Math.max(calcPartyHeight(billLines), calcPartyHeight(shipLines));

    [
      { x: left, lines: billLines },
      { x: left + boxW + boxGap, lines: shipLines },
    ].forEach(({ x, lines }) => {
      doc.roundedRect(x, y, boxW, partyBoxH, 4).fillAndStroke("#ffffff", "#cbd5e1");
      doc.rect(x, y, boxW, 18).fill(accentLight);
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(accentBg).text(lines[0], x + 8, y + 5, {
        width: boxW - 16,
      });
      doc.font("Helvetica-Bold").fontSize(9).fillColor("#0f172a").text(lines[1], x + 8, y + 23, {
        width: boxW - 16,
      });
      const afterNameY = doc.y + 2;
      doc.font("Helvetica").fontSize(7.8).fillColor("#475569").text(lines[2], x + 8, afterNameY, {
        width: boxW - 16,
      });
      doc
        .font("Helvetica-Bold")
        .fontSize(7.5)
        .fillColor("#334155")
        .text(lines[3], x + 8, y + partyBoxH - 14, { width: boxW - 16 });
    });

    y += partyBoxH + 12;

    // Items Table Header
    const cols = [
      { key: "index", label: "#", width: 24, align: "center" },
      { key: "description", label: "Description", width: 158, align: "left" },
      { key: "hsnSac", label: "HSN/SAC", width: 52, align: "center" },
      { key: "quantity", label: "Qty", width: 34, align: "right" },
      { key: "rate", label: "Rate", width: 56, align: "right" },
      { key: "taxableValue", label: "Taxable", width: 62, align: "right" },
      { key: "gstRate", label: "Tax %", width: 36, align: "right" },
      { key: "gstAmount", label: "Tax Amt", width: 48, align: "right" },
      { key: "total", label: "Total", width: 53.28, align: "right" },
    ];

    const drawTableHeader = (topY) => {
      doc.rect(left, topY, fullW, 20).fill(accentBg);
      let cx = left;
      cols.forEach((col) => {
        doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#ffffff").text(col.label, cx + 3, topY + 6, {
          width: col.width - 6,
          align: col.align,
        });
        cx += col.width;
      });
      return topY + 20;
    };

    y = drawTableHeader(y);

    if (items.length === 0) {
      doc.rect(left, y, fullW, 22).stroke("#e2e8f0");
      doc.font("Helvetica").fontSize(8.5).fillColor("#64748b").text("No line items", left + 8, y + 6);
      y += 22;
    } else {
      items.forEach((item, idx) => {
        const desc = pdfSafeText(item.description || "-");
        const descH = doc.heightOfString(desc, { width: cols[1].width - 6 });
        const rowH = Math.max(20, descH + 10);

        if (y + rowH > bottomLimit) {
          doc.addPage();
          y = drawTableHeader(36);
        }

        if (idx % 2 === 1) {
          doc.rect(left, y, fullW, rowH).fill("#f8fafc");
        }
        doc.rect(left, y, fullW, rowH).strokeColor("#e2e8f0").lineWidth(0.5).stroke();

        const rowVals = {
          index: String(item.index ?? idx + 1),
          description: desc,
          hsnSac: pdfSafeText(item.hsnSac || "-"),
          quantity: String(item.quantity ?? 0),
          rate: String(item.rate ?? "0.00"),
          taxableValue: String(item.taxableValue ?? "0.00"),
          gstRate: `${Number(item.gstRate ?? 0)}%`,
          gstAmount: String(item.gstAmount ?? "0.00"),
          total: String(item.total ?? "0.00"),
        };

        let cx = left;
        cols.forEach((col) => {
          doc
            .font(col.key === "total" ? "Helvetica-Bold" : "Helvetica")
            .fontSize(7.8)
            .fillColor("#0f172a")
            .text(rowVals[col.key], cx + 3, y + 5, {
              width: col.width - 6,
              align: col.align,
            });
          cx += col.width;
        });

        y += rowH;
      });
    }

    y += 12;
    if (y + 165 > bottomLimit) {
      doc.addPage();
      y = 36;
    }

    // Bottom Summary (Left: Words + Bank Details; Right: Totals)
    const leftSummaryW = 290;
    const rightSummaryX = left + leftSummaryW + 14;
    const rightSummaryW = right - rightSummaryX;
    let leftY = y;
    let rightY = y;

    if (valueInWords) {
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#64748b").text("AMOUNT IN WORDS", left, leftY);
      leftY += 10;
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#0f172a").text(valueInWords, left, leftY, {
        width: leftSummaryW,
      });
      leftY = doc.y + 10;
    }

    const bankBoxH = 74;
    doc.roundedRect(left, leftY, leftSummaryW, bankBoxH, 4).fillAndStroke("#f8fafc", "#cbd5e1");
    doc.font("Helvetica-Bold").fontSize(8).fillColor(accentBg).text("BANK DETAILS", left + 8, leftY + 7);
    doc
      .font("Helvetica")
      .fontSize(7.8)
      .fillColor("#334155")
      .text(`Bank Name: ${profile.bankName}`, left + 8, leftY + 20, { width: leftSummaryW - 16 })
      .text(`Account Name: ${profile.accountName}`, left + 8, leftY + 31, { width: leftSummaryW - 16 })
      .text(`Account No: ${profile.accountNumber}`, left + 8, leftY + 42, { width: leftSummaryW - 16 })
      .text(`Branch: ${profile.branchName}   |   IFSC: ${profile.ifsc}`, left + 8, leftY + 53, {
        width: leftSummaryW - 16,
      });
    leftY += bankBoxH + 8;

    const taxRows = [{ label: "Total Taxable Value", val: `${currency} ${totalTaxable}` }];
    if (Array.isArray(rawDoc.taxSummary) && rawDoc.taxSummary.length > 0 && Number(igst) === 0 && Number(cgst) === 0 && Number(sgst) === 0) {
      rawDoc.taxSummary.forEach((entry) => {
        taxRows.push({
          label: pdfSafeText(entry.label || entry.taxType || "Tax"),
          val: `${currency} ${Number(entry.amount || 0).toFixed(2)}`,
        });
      });
    } else {
      taxRows.push({ label: "CGST", val: `${currency} ${cgst}` });
      taxRows.push({ label: "SGST", val: `${currency} ${sgst}` });
      taxRows.push({ label: "IGST", val: `${currency} ${igst}` });
    }

    const totalsBoxH = taxRows.length * 16 + 34;
    doc.roundedRect(rightSummaryX, rightY, rightSummaryW, totalsBoxH, 4).fillAndStroke("#ffffff", "#cbd5e1");
    let ty = rightY + 8;
    taxRows.forEach((row) => {
      doc.font("Helvetica").fontSize(8).fillColor("#475569").text(row.label, rightSummaryX + 10, ty, {
        width: 110,
      });
      doc.font("Helvetica-Bold").fontSize(8).fillColor("#0f172a").text(row.val, rightSummaryX + 10, ty, {
        width: rightSummaryW - 20,
        align: "right",
      });
      ty += 16;
    });

    doc.rect(rightSummaryX, ty + 2, rightSummaryW, 24).fillAndStroke(accentLight, accentBorder);
    doc
      .font("Helvetica-Bold")
      .fontSize(9)
      .fillColor(accentBg)
      .text("Total Amount", rightSummaryX + 10, ty + 9, { width: 90 });
    doc
      .font("Helvetica-Bold")
      .fontSize(9.5)
      .fillColor(accentBg)
      .text(`${currency} ${grandTotal}`, rightSummaryX + 10, ty + 9, {
        width: rightSummaryW - 20,
        align: "right",
      });

    rightY += totalsBoxH + 12;

    const sigY = Math.max(leftY, rightY) + 10;
    const sigX = right - 210;
    doc
      .font("Helvetica-Bold")
      .fontSize(8)
      .fillColor("#334155")
      .text(`For ${profile.name}`, sigX, sigY, { width: 210, align: "right" });
    if (withSignature) {
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(accentBg)
        .text(profile.authorizedSignatory, sigX, sigY + 26, { width: 210, align: "right" });
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor("#64748b")
        .text("Authorized Signatory", sigX, sigY + 38, { width: 210, align: "right" });
    } else {
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor("#64748b")
        .text("Computer Generated Document (No Signature Required)", sigX, sigY + 28, {
          width: 210,
          align: "right",
        });
    }
  });
};

const generatePlainTextPdf = async (wordBuffer) => {
  const { value } = await mammoth.extractRawText({ buffer: wordBuffer });
  const text = pdfSafeText(value || "Document content unavailable");
  return buildPdfBuffer((doc) => {
    doc.font("Helvetica").fontSize(10).fillColor("#0f172a").text(text, {
      align: "left",
      lineGap: 3,
    });
  });
};

/**
 * Generate Word document from template
 * @param {string} templateName - Name of the template file
 * @param {object} data - Data to fill in the template
 * @returns {Promise<Buffer>} - Word document buffer
 */
export const generateWordDocument = async (templateName, data) => {
  try {
    const templatePath = path.join(TEMPLATES_DIR, templateName);
    const content = await fs.readFile(templatePath, "binary");

    // Load DOCX as ZIP
    const zip = new PizZip(content);
    const doc = new Docxtemplater(zip, {
      paragraphLoop: true,
      linebreaks: true,
    });

    // Render template with data
    doc.render(data);

    // Generate buffer
    const buffer = doc.getZip().generate({
      type: "nodebuffer",
      compression: "DEFLATE",
    });

    return buffer;
  } catch (error) {
    console.error("Error generating Word document:", error);
    throw error;
  }
};

/**
 * Convert Word buffer to PDF, using LibreOffice when installed and falling back cleanly
 * to pure-JavaScript PDFKit generation so deployed environments without LibreOffice succeed.
 */
export const generatePdfFromWord = async (wordBuffer, options = null) => {
  if (wordBuffer && hasLibreOfficeBinary()) {
    try {
      const pdfBuffer = await new Promise((resolve, reject) => {
        libre.convert(wordBuffer, ".pdf", undefined, (err, done) => {
          if (err) reject(err);
          else resolve(done);
        });
      });
      if (pdfBuffer?.length) return pdfBuffer;
    } catch (error) {
      console.warn(
        "LibreOffice conversion failed, falling back to pure-JS PDFKit renderer:",
        error?.message || error
      );
    }
  }

  if (options && (options.data || options.rawDoc)) {
    return generateStructuredDocumentPdf(options);
  }

  if (wordBuffer) {
    return generatePlainTextPdf(wordBuffer);
  }

  throw new Error("PDF generation failed: no document data provided");
};

/**
 * Send document as download response
 * @param {Response} res - Express response object
 * @param {Buffer} buffer - Document buffer
 * @param {string} filename - Download filename
 * @param {string} contentType - Content type header
 */
export const sendDocumentResponse = (res, buffer, filename, contentType) => {
  const safeFilename = String(filename || "document")
    .replace(/[/\\?%*:|"<>]/g, "_")
    .trim();
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
  res.setHeader("Content-Length", buffer.length);
  res.send(buffer);
};
