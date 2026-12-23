const crypto = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const PDFDocument = require('pdfkit');
const { SignPdf } = require('@signpdf/signpdf');
const { P12Signer } = require('@signpdf/signer-p12');
const { pdfkitAddPlaceholder } = require('@signpdf/placeholder-pdfkit');
const { AppError } = require('../../errors/AppError');
const { classifyRiskScore, RISK_THRESHOLDS } = require('../../compliance/kycDecision.service');

const PDF_LIMIT = 1000;
const BATCH_SIZE = 500;
const EXPORT_FORMATS = ['csv', 'jsonl', 'pdf', 'manifest'];
const fields = [
  'id', 'type', 'amount', 'asset', 'rail', 'status', 'destination',
  'recipientPhoneNumber', 'txHash', 'phoneNumber', 'createdAt',
  'userId', 'assetIssuer', 'fiatAmount', 'fiatCurrency', 'routeType', 'corridor',
  'riskScore', 'riskTier', 'quoteId', 'providerTransactionId', 'updatedAt',
];

const reportFilters = (query) => {
  const filters = [];
  if (query.corridor) {
    const corridor = String(query.corridor).trim();
    if (/^[a-z]{2}-[a-z]{2}$/i.test(corridor)) {
      filters.push({ metadata: { path: ['corridor'], equals: corridor.toUpperCase() } });
    } else if (['domestic', 'cross_border', 'unknown'].includes(corridor)) {
      filters.push({ routeType: corridor });
    } else {
      throw AppError.validation('Corridor must be a route type or country pair such as NG-GH.');
    }
  }

  const amountRange = {};
  for (const [param, operator] of [['minAmount', 'gte'], ['maxAmount', 'lte']]) {
    if (query[param] === undefined || query[param] === '') continue;
    if (typeof query[param] !== 'string' || !/^\d{1,30}(\.\d{1,18})?$/.test(query[param])) {
      throw AppError.validation(`${param} must be a nonnegative decimal amount.`);
    }
    amountRange[operator] = query[param];
  }
  if (Object.keys(amountRange).length) filters.push({ regulatoryAmount: amountRange });

  if (query.riskTier) {
    const { LOW_MAX, MEDIUM_MAX, HIGH_MAX, CRITICAL_MIN } = RISK_THRESHOLDS;
    const ranges = {
      low: { lte: LOW_MAX },
      medium: { gt: LOW_MAX, lte: MEDIUM_MAX },
      high: { gt: MEDIUM_MAX, lte: HIGH_MAX },
      critical: { gte: CRITICAL_MIN },
    };
    if (!Object.hasOwn(ranges, query.riskTier)) throw AppError.validation('Invalid transaction risk tier.');
    for (const [operator, value] of Object.entries(ranges[query.riskTier])) {
      filters.push({ metadata: { path: ['riskScore'], [operator]: value } });
    }
  }
  return filters.length ? { AND: filters } : {};
};

const reportRecord = (transaction) => ({
  ...transaction,
  phoneNumber: transaction.user?.phoneNumber,
  corridor: transaction.metadata?.corridor,
  riskScore: transaction.metadata?.riskScore,
  riskTier: typeof transaction.metadata?.riskScore === 'number' ? classifyRiskScore(transaction.metadata.riskScore) : '',
  createdAt: transaction.createdAt.toISOString(),
  updatedAt: transaction.updatedAt.toISOString(),
});

const csvField = (value) => {
  const raw = String(value ?? '');
  const safe = /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

async function* transactionRows(delegate, where) {
  let last;
  while (true) {
    const page = await delegate.findMany({
      where: last ? { AND: [where, { OR: [
        { createdAt: { lt: last.createdAt } },
        { createdAt: last.createdAt, id: { lt: last.id } },
      ] }] } : where,
      include: { user: { select: { phoneNumber: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: BATCH_SIZE,
    });
    yield* page.map(reportRecord);
    if (page.length < BATCH_SIZE) return;
    last = page.at(-1);
  }
}

async function* csvReport(rows) {
  yield `${fields.join(',')}\r\n`;
  for await (const row of rows) yield `${fields.map((field) => csvField(row[field])).join(',')}\r\n`;
}

async function* jsonlReport(rows) {
  for await (const row of rows) yield `${JSON.stringify(row)}\n`;
}

const hashChunk = (hash, chunk) => {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  hash.update(buffer);
  return buffer.length;
};

const hashChunks = async (chunks) => {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of chunks) bytes += hashChunk(hash, chunk);
  const sha256 = hash.digest('hex');
  return { algorithm: 'SHA-256', sha256, checksum: sha256, bytes };
};

const countRows = (rows, state) => (async function* countedRows() {
  for await (const row of rows) {
    state.rows += 1;
    yield row;
  }
})();

const buildReportStream = (format, rows) => (format === 'jsonl' ? jsonlReport(rows) : csvReport(rows));

const computeExportManifest = async ({ format = 'csv', transactionDelegate, where = {}, generatedAt = new Date(), filters = {} }) => {
  const state = { rows: 0 };
  const rows = transactionRows(transactionDelegate, where);
  const stream = buildReportStream(format, countRows(rows, state));
  const hashed = await hashChunks(stream);
  return {
    algorithm: hashed.algorithm,
    sha256: hashed.sha256,
    checksum: hashed.sha256,
    bytes: hashed.bytes,
    rows: state.rows,
    format,
    generatedAt: generatedAt.toISOString(),
    filters,
  };
};

const sha256Manifest = async (input, options = {}) => {
  if (input && typeof input.findMany === 'function') {
    return computeExportManifest({
      format: options.format || 'csv',
      transactionDelegate: input,
      where: options.where || {},
      generatedAt: options.generatedAt || new Date(),
      filters: options.filters || {},
    });
  }
  if (input && typeof input[Symbol.asyncIterator] === 'function') {
    const hashed = await hashChunks(input);
    return {
      algorithm: hashed.algorithm,
      sha256: hashed.sha256,
      checksum: hashed.sha256,
      bytes: hashed.bytes,
      rows: options.rows ?? null,
      format: options.format || 'raw',
      generatedAt: (options.generatedAt || new Date()).toISOString(),
      filters: options.filters || {},
    };
  }
  const format = options.format || 'csv';
  const state = { rows: 0 };
  const rows = input ? countRows(input, state) : [];
  const stream = format === 'jsonl' ? jsonlReport(rows) : csvReport(rows);
  const hashed = await hashChunks(stream);
  return {
    algorithm: hashed.algorithm,
    sha256: hashed.sha256,
    checksum: hashed.sha256,
    bytes: hashed.bytes,
    rows: state.rows,
    format,
    generatedAt: (options.generatedAt || new Date()).toISOString(),
    filters: options.filters || {},
  };
};

const manifestReport = async function* (manifest) {
  yield `${JSON.stringify(manifest, null, 2)}\n`;
};

const checksummedStream = async function* (chunks, expectedSha256) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of chunks) {
    hashChunk(hash, chunk);
    yield chunk;
  }
  if (expectedSha256 && hash.digest('hex') !== expectedSha256) {
    throw AppError.internal('Export checksum verification failed.');
  }
};

const signedPdf = async (rows, signer, generatedAt, filters) => {
  const doc = new PDFDocument({ margin: 42, info: { Title: 'SendAm regulatory transaction report' } });
  const chunks = [];
  const buffer = new Promise((resolve, reject) => {
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.once('end', () => resolve(Buffer.concat(chunks)));
    doc.once('error', reject);
  });
  pdfkitAddPlaceholder({
    pdf: doc, reason: 'Regulatory transaction reporting',
    name: 'SendAm', contactInfo: '', location: '', signatureLength: 16384,
  });
  doc.fontSize(20).text('Regulatory transaction report');
  doc.moveDown().fontSize(10).text(`Generated ${generatedAt.toISOString()}`);
  doc.text(`Filters ${JSON.stringify(filters)}`).moveDown();
  doc.text(`${rows.length} transactions`).moveDown();
  for (const row of rows) {
    if (doc.y > 560) doc.addPage();
    doc.fontSize(11).text(`${row.id} | ${row.amount} ${row.asset} | ${row.status}`);
    doc.fontSize(8);
    for (const field of fields) if (row[field] != null && row[field] !== '') doc.text(`${field}  ${row[field]}`);
    doc.moveDown();
  }
  doc.end();
  return new SignPdf().sign(await buffer, signer);
};

const applyChecksumHeaders = (res, manifest) => {
  const manifestJson = JSON.stringify(manifest);
  for (const header of ['X-Checksum-SHA256', 'x-checksum-sha256', 'X-Content-SHA256', 'X-Export-SHA256']) {
    res.setHeader(header, manifest.sha256);
  }
  res.setHeader('X-Export-Rows', String(manifest.rows));
  res.setHeader('X-Export-Bytes', String(manifest.bytes));
  res.setHeader('X-Export-Manifest', manifestJson);
  if (typeof res.setHeader === 'function') res.setHeader('Trailer', 'X-Checksum-SHA256, X-Export-Manifest');
};

const applyTrailers = (res, manifest) => {
  if (typeof res.addTrailers === 'function') {
    res.addTrailers({
      'X-Checksum-SHA256': manifest.sha256,
      'X-Export-Manifest': JSON.stringify(manifest),
    });
  }
};

const auditExport = async ({ writeAuditLog, req, filters, format, manifest }) => {
  await writeAuditLog({
    actorType: 'administrator',
    actorId: req.admin.id,
    action: 'admin.transactions.export',
    entityType: 'Transaction',
    metadata: {
      filters,
      format,
      stepUp: true,
      stepUpRequired: true,
      adminEmail: req.admin.email ?? null,
      rowCount: manifest.rows,
      bytes: manifest.bytes,
      sha256: manifest.sha256,
      checksum: manifest.sha256,
      manifest,
    },
    req,
  });
};

const createComplianceExport = ({ prisma, writeAuditLog, transactionWhere }) => async (req, res, next) => {
  try {
    if (!req?.admin?.id) throw AppError.unauthorized('Administrator authentication required.');
    if (Array.isArray(req.admin.permissions)
      && !req.admin.permissions.includes('*')
      && !req.admin.permissions.includes('admin.read')
      && !req.admin.permissions.includes('compliance.read')) {
      throw AppError.forbidden('Administrator permission required.');
    }
    const { format = 'csv', targetFormat, ...filters } = req.query || {};
    if (!EXPORT_FORMATS.includes(format)) throw AppError.validation('Report format must be csv, jsonl, pdf, or manifest.');
    for (const field of ['from', 'to']) {
      if (filters[field] && (typeof filters[field] !== 'string' || Number.isNaN(Date.parse(filters[field])))) {
        throw AppError.validation(`Invalid ${field} date.`);
      }
    }
    const generatedAt = new Date();
    const where = { AND: [transactionWhere(filters), { createdAt: { lte: generatedAt } }] };

    if (format === 'pdf') {
      const certificate = process.env.COMPLIANCE_PDF_SIGNING_P12_PATH;
      if (!certificate) throw AppError.unavailable('PDF signing is unavailable.');
      const signer = new P12Signer(await readFile(certificate), {
        passphrase: process.env.COMPLIANCE_PDF_SIGNING_P12_PASSWORD || '',
      });
      const records = [];
      for await (const row of transactionRows(prisma.transaction, where)) {
        if (records.length >= PDF_LIMIT) throw AppError.validation(`Use CSV or narrow the filters to ${PDF_LIMIT} transactions for PDF.`);
        records.push(row);
      }
      const pdf = await signedPdf(records, signer, generatedAt, filters);
      const sha256 = crypto.createHash('sha256').update(pdf).digest('hex');
      const manifest = {
        algorithm: 'SHA-256',
        sha256,
        checksum: sha256,
        bytes: pdf.length,
        rows: records.length,
        format: 'pdf',
        generatedAt: generatedAt.toISOString(),
        filters,
      };
      await auditExport({ writeAuditLog, req, filters, format, manifest });
      applyChecksumHeaders(res, manifest);
      res.setHeader('Content-Disposition', 'attachment; filename="transactions-export.pdf"');
      res.type('application/pdf');
      return res.send(pdf);
    }

    const manifestFormat = format === 'manifest'
      ? (targetFormat === 'jsonl' ? 'jsonl' : 'csv')
      : format;
    const manifest = await computeExportManifest({
      format: manifestFormat,
      transactionDelegate: prisma.transaction,
      where,
      generatedAt,
      filters,
    });

    if (format === 'manifest') {
      await auditExport({ writeAuditLog, req, filters, format, manifest });
      applyChecksumHeaders(res, manifest);
      res.setHeader('Content-Disposition', 'attachment; filename="transactions-export.manifest.json"');
      res.type('application/json; charset=utf-8');
      await pipeline(Readable.from(manifestReport(manifest)), res);
      applyTrailers(res, manifest);
      return;
    }

    await auditExport({ writeAuditLog, req, filters, format, manifest });
    applyChecksumHeaders(res, manifest);
    res.setHeader('Content-Disposition', `attachment; filename="transactions-export.${format}"`);
    res.type(format === 'jsonl' ? 'application/x-ndjson; charset=utf-8' : 'text/csv; charset=utf-8');
    const rows = transactionRows(prisma.transaction, where);
    const report = buildReportStream(format, rows);
    await pipeline(Readable.from(checksummedStream(report, manifest.sha256)), res);
    applyTrailers(res, manifest);
  } catch (error) {
    if (!res.destroyed) return next(error);
  }
};

module.exports = {
  createComplianceExport,
  reportFilters,
  transactionRows,
  csvReport,
  jsonlReport,
  csvField,
  sha256Manifest,
  manifest: sha256Manifest,
  computeExportManifest,
  buildExportManifest: computeExportManifest,
  hashChunks,
  checksumStream: hashChunks,
  manifestReport,
  signedPdf,
  BATCH_SIZE,
  PDF_LIMIT,
  EXPORT_FORMATS,
};
