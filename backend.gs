/**
 * AMBOI IN DESIGN — Google Apps Script backend
 *
 * Deploy as a Web App under the AMBOI Google account:
 * - Execute as: Me
 * - Who has access: Anyone
 *
 * On each valid enquiry this script:
 * 1. Generates an order number: AID-YYYYMMDD-####
 * 2. Saves uploaded artwork to Drive folder "AMBOI IN DESIGN Artwork",
 *    named by order number + original extension
 * 3. Appends the enquiry to Google Sheet "AMBOI IN DESIGN Enquiries"
 * 4. Emails wow.amboi@gmail.com with the enquiry, Drive artwork link,
 *    artwork download link (if supplied), and Sheet link
 * 5. Returns JSON to the website
 */

var CONFIG = {
  enquiryEmail: 'wow.amboi@gmail.com',
  driveFolderName: 'AMBOI IN DESIGN Artwork',
  spreadsheetName: 'AMBOI IN DESIGN Enquiries',
  sheetName: 'Enquiries',
  timeZone: 'Asia/Singapore',
  maxArtworkBytes: 20 * 1024 * 1024,
  minFillMs: 3000,
  maxEnquiriesPerEmailPerHour: 5,
  maxEnquiriesGlobalPerHour: 60
};

var PRODUCTS = ['T-Shirt', 'Polo Tee', 'Lanyard', 'Hoodie', 'Jersey', 'Cap', 'Tote Bag', 'Other'];
var PLACEMENTS = ['Front', 'Back', 'Front & Back', 'Left Chest', 'Sleeve', 'All-Over'];
var ALLOWED_EXTENSIONS = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  ai: 'application/pdf',
  psd: 'image/vnd.adobe.photoshop',
  eps: 'application/postscript'
};

function doGet() {
  return jsonResponse_({
    ok: true,
    service: 'AMBOI IN DESIGN enquiry backend',
    message: 'POST JSON enquiries to this web app URL.'
  });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;

  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error('Missing request body.');
    }

    var data = JSON.parse(e.postData.contents);
    validateEnquiry_(data);
    enforceRateLimit_(data.email);

    // Serialize order-number generation, Drive/Sheet writes, and email.
    lock.waitLock(30000);
    locked = true;

    var orderNumber = nextOrderNumber_();
    var artworkFile = null;
    var artworkDriveUrl = '';

    if (data.artwork) {
      artworkFile = saveArtwork_(orderNumber, data.artwork);
      artworkDriveUrl = artworkFile.getUrl();
    }

    var sheetUrl = appendEnquiryToSheet_(orderNumber, data, artworkDriveUrl);
    sendEnquiryEmail_(orderNumber, data, artworkDriveUrl, sheetUrl);

    return jsonResponse_({
      ok: true,
      orderNumber: orderNumber,
      message: 'Enquiry received. Quotation within 2-3 working days.'
    });
  } catch (error) {
    return jsonResponse_({
      ok: false,
      error: safeErrorMessage_(error)
    });
  } finally {
    if (locked) lock.releaseLock();
  }
}

function validateEnquiry_(data) {
  if (!data || typeof data !== 'object') throw new Error('Invalid enquiry.');

  if (clean_(data.website, 200)) throw new Error('Submission blocked.');

  var elapsedMs = Number(data.elapsedMs || 0);
  if (!isFinite(elapsedMs) || elapsedMs < CONFIG.minFillMs) {
    throw new Error('Please take a moment to check your details, then submit again.');
  }

  data.product = clean_(data.product, 40);
  data.placement = clean_(data.placement, 40);
  data.fullName = clean_(data.fullName, 120);
  data.email = clean_(data.email, 200).toLowerCase();
  data.phone = clean_(data.phone, 40);
  data.sizes = clean_(data.sizes, 300);
  data.garmentColour = clean_(data.garmentColour, 120);
  data.neededBy = clean_(data.neededBy, 20);
  data.notes = String(data.notes || '').trim().slice(0, 2000);
  data.artworkLink = clean_(data.artworkLink, 1000);
  data.quantity = Number(data.quantity);
  data.consent = data.consent === true;
  data.marketingConsent = data.marketingConsent === true;
  if (!data.consent) throw new Error('Please tick the consent box so we can process your quotation enquiry.');

  if (PRODUCTS.indexOf(data.product) === -1) throw new Error('Please select a valid product.');
  if (PLACEMENTS.indexOf(data.placement) === -1) throw new Error('Please select a valid print placement.');
  if (data.fullName.length < 2) throw new Error('Please enter your full name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(data.email)) throw new Error('Please enter a valid email address.');
  if (data.phone && !/^\+?[0-9][0-9\s().-]{6,24}$/.test(data.phone)) {
    throw new Error('Please enter a valid phone / WhatsApp number.');
  }
  if (!isFinite(data.quantity) || Math.floor(data.quantity) !== data.quantity ||
      data.quantity < 1 || data.quantity > 100000) {
    throw new Error('Please enter a quantity between 1 and 100,000.');
  }
  if (data.neededBy && !/^\d{4}-\d{2}-\d{2}$/.test(data.neededBy)) {
    throw new Error('Please enter a valid date needed.');
  }
  if (data.artworkLink) validateDownloadLink_(data.artworkLink);
  if (data.artwork) validateArtwork_(data.artwork);
}

function validateDownloadLink_(link) {
  if (!/^https?:\/\/[^\s]+$/i.test(link)) {
    throw new Error('Artwork download link must start with http:// or https://.');
  }
  // Reject embedded credentials such as https://user:pass@example.com/file.
  if (/^https?:\/\/[^\/\s@]+@/i.test(link)) {
    throw new Error('Artwork download link must not contain embedded credentials.');
  }
}

function validateArtwork_(artwork) {
  if (!artwork || typeof artwork !== 'object') throw new Error('Invalid artwork upload.');

  artwork.fileName = clean_(artwork.fileName, 300);
  artwork.mimeType = clean_(artwork.mimeType, 120).toLowerCase();
  artwork.dataBase64 = String(artwork.dataBase64 || '').replace(/\s/g, '');

  var extension = fileExtension_(artwork.fileName);
  if (!ALLOWED_EXTENSIONS[extension]) {
    throw new Error('Artwork type not accepted. Upload PNG, JPG/JPEG, SVG, PDF, AI, PSD or EPS only.');
  }
  if (!artwork.dataBase64 || !/^[A-Za-z0-9+/=]+$/.test(artwork.dataBase64)) {
    throw new Error('Artwork upload could not be read.');
  }

  // Base64 expands data by about 4/3. Reject before decoding if clearly too large.
  var approximateBytes = Math.floor(artwork.dataBase64.length * 3 / 4);
  if (approximateBytes > CONFIG.maxArtworkBytes + 1024) {
    throw new Error('Artwork file is over the 20MB limit. Please send a download link instead.');
  }

  var bytes;
  try {
    bytes = Utilities.base64Decode(artwork.dataBase64);
  } catch (error) {
    throw new Error('Artwork upload could not be decoded.');
  }
  if (!bytes || bytes.length <= 0) throw new Error('The selected artwork file appears to be empty.');
  if (bytes.length > CONFIG.maxArtworkBytes) {
    throw new Error('Artwork file is over the 20MB limit. Please send a download link instead.');
  }

  validateArtworkSignature_(extension, bytes);
  artwork.extension = extension;
  artwork.bytes = bytes;
  artwork.size = bytes.length;
  artwork.storedMimeType = ALLOWED_EXTENSIONS[extension];
}


function sanitiseCell_(value) {
  if (typeof value !== 'string') return value;
  var text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  // Prevent spreadsheet formula injection when enquiry text is opened in Sheets/Excel.
  if (/^\s*[=+\-@\t\r]/.test(text)) return "'" + text;
  return text;
}
function sanitiseRow_(row) {
  return row.map(function (value) { return sanitiseCell_(value); });
}
function enforceRateLimit_(email) {
  var cache = CacheService.getScriptCache();
  var hour = Utilities.formatDate(new Date(), CONFIG.timeZone, 'yyyyMMddHH');
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(email || '').toLowerCase());
  var hash = digest.map(function (n) { var v = n < 0 ? n + 256 : n; return ('0' + v.toString(16)).slice(-2); }).join('').slice(0, 24);
  var emailKey = 'rl_email_' + hour + '_' + hash;
  var globalKey = 'rl_global_' + hour;
  var emailCount = Number(cache.get(emailKey) || '0');
  var globalCount = Number(cache.get(globalKey) || '0');
  if (emailCount >= CONFIG.maxEnquiriesPerEmailPerHour || globalCount >= CONFIG.maxEnquiriesGlobalPerHour) {
    throw new Error('Please wait a while before submitting another enquiry, or contact us by email or WhatsApp.');
  }
  cache.put(emailKey, String(emailCount + 1), 3600);
  cache.put(globalKey, String(globalCount + 1), 3600);
}
function bytesStartWith_(bytes, signature) {
  if (!bytes || bytes.length < signature.length) return false;
  for (var i = 0; i < signature.length; i++) {
    var v = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    if (v !== signature[i]) return false;
  }
  return true;
}
function bytesToAscii_(bytes, maxLength) {
  var out = '';
  var limit = Math.min(bytes.length, maxLength || 4096);
  for (var i = 0; i < limit; i++) {
    var v = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    out += String.fromCharCode(v);
  }
  return out;
}
function validateArtworkSignature_(extension, bytes) {
  var ok = false;
  if (extension === 'png') ok = bytesStartWith_(bytes, [0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A]);
  else if (extension === 'jpg' || extension === 'jpeg') ok = bytesStartWith_(bytes, [0xFF,0xD8,0xFF]);
  else if (extension === 'pdf' || extension === 'ai') {
    // Modern AI files are PDF-based; older AI/EPS handled below by PostScript header.
    var head = bytesToAscii_(bytes, 1024);
    ok = head.indexOf('%PDF-') !== -1 || head.indexOf('%!PS-Adobe') !== -1;
  } else if (extension === 'psd') ok = bytesStartWith_(bytes, [0x38,0x42,0x50,0x53]); // 8BPS
  else if (extension === 'eps') ok = bytesToAscii_(bytes, 1024).indexOf('%!PS') !== -1;
  else if (extension === 'svg') {
    var text = bytesToAscii_(bytes, 8192).replace(/^\uFEFF/, '').trim().toLowerCase();
    ok = (text.indexOf('<svg') !== -1 || (text.indexOf('<?xml') === 0 && text.indexOf('<svg') !== -1)) &&
      text.indexOf('<script') === -1 && text.indexOf('javascript:') === -1 && !/\son\w+\s*=/.test(text);
  }
  if (!ok) throw new Error('Artwork file content does not match its file type. Please upload a valid PNG, JPG/JPEG, SVG, PDF, AI, PSD or EPS file.');
}

function nextOrderNumber_() {
  var today = Utilities.formatDate(new Date(), CONFIG.timeZone, 'yyyyMMdd');
  var properties = PropertiesService.getScriptProperties();
  var key = 'orderCounter_' + today;
  var next = Number(properties.getProperty(key) || '0') + 1;
  properties.setProperty(key, String(next));
  return 'AID-' + today + '-' + pad_(next, 4);
}

function saveArtwork_(orderNumber, artwork) {
  var folder = getOrCreateDriveFolder_(CONFIG.driveFolderName);
  var fileName = orderNumber + '.' + artwork.extension;
  var blob = Utilities.newBlob(artwork.bytes, artwork.storedMimeType, fileName);
  return folder.createFile(blob);
}

function getOrCreateDriveFolder_(name) {
  var folders = DriveApp.getFoldersByName(name);
  if (folders.hasNext()) return folders.next();
  return DriveApp.createFolder(name);
}

function appendEnquiryToSheet_(orderNumber, data, artworkDriveUrl) {
  var spreadsheet = getOrCreateSpreadsheet_(CONFIG.spreadsheetName);
  var sheet = spreadsheet.getSheetByName(CONFIG.sheetName);
  if (!sheet) sheet = spreadsheet.insertSheet(CONFIG.sheetName);

  var headers = [
    'Timestamp', 'Order number', 'Product', 'Print placement', 'Quantity',
    'Sizes', 'Garment colour', 'Date needed', 'Full name', 'Email',
    'Phone / WhatsApp', 'Artwork file', 'Artwork size bytes',
    'Drive artwork link', 'Artwork download link', 'Notes', 'Quotation consent', 'Marketing consent', 'Status'
  ];

  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  }

  sheet.appendRow(sanitiseRow_([
    new Date(),
    orderNumber,
    data.product,
    data.placement,
    data.quantity,
    data.sizes,
    data.garmentColour,
    data.neededBy,
    data.fullName,
    data.email,
    data.phone,
    data.artwork ? data.artwork.fileName : '',
    data.artwork ? data.artwork.size : '',
    artworkDriveUrl,
    data.artworkLink,
    data.notes,
    data.consent ? 'Yes' : 'No',
    data.marketingConsent ? 'Yes' : 'No',
    'New — quotation within 2-3 working days'
  ]));

  return spreadsheet.getUrl();
}

function getOrCreateSpreadsheet_(name) {
  var files = DriveApp.getFilesByName(name);
  while (files.hasNext()) {
    var file = files.next();
    if (file.getMimeType() === MimeType.GOOGLE_SHEETS) {
      return SpreadsheetApp.openById(file.getId());
    }
  }
  return SpreadsheetApp.create(name);
}

function sendEnquiryEmail_(orderNumber, data, artworkDriveUrl, sheetUrl) {
  var subject = '[AMBOI IN DESIGN] ' + orderNumber + ' — ' + data.product + ' x ' + data.quantity;
  var lines = [
    'New AMBOI IN DESIGN quotation enquiry',
    '',
    'Order number: ' + orderNumber,
    'Product: ' + data.product,
    'Print placement: ' + data.placement,
    'Quantity: ' + data.quantity,
    'Sizes: ' + (data.sizes || '-'),
    'Garment colour: ' + (data.garmentColour || '-'),
    'Date needed: ' + (data.neededBy || '-'),
    '',
    'Customer: ' + data.fullName,
    'Email: ' + data.email,
    'Phone / WhatsApp: ' + (data.phone || '-'),
    '',
    'Uploaded artwork: ' + (data.artwork ? data.artwork.fileName + ' (' + formatBytes_(data.artwork.size) + ')' : 'None'),
    'Drive artwork link: ' + (artworkDriveUrl || '-'),
    'Artwork download link: ' + (data.artworkLink || '-'),
    '',
    'Notes:',
    data.notes || '-',
    '',
    'Enquiry sheet: ' + sheetUrl,
    '',
    'Quotation consent: Yes',
    'Marketing consent: ' + (data.marketingConsent ? 'Yes' : 'No'),
    'Quotation target: within 2-3 working days.'
  ];

  MailApp.sendEmail({
    to: CONFIG.enquiryEmail,
    replyTo: data.email,
    subject: subject,
    body: lines.join('\n'),
    name: 'AMBOI IN DESIGN Website'
  });
}

function clean_(value, maxLength) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

function fileExtension_(name) {
  var match = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  return match ? match[1] : '';
}

function pad_(number, width) {
  var text = String(number);
  while (text.length < width) text = '0' + text;
  return text;
}

function formatBytes_(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function safeErrorMessage_(error) {
  var message = error && error.message ? String(error.message) : 'Submission failed.';
  // Keep validation messages, but do not expose internal Google service details.
  var allowedStarts = [
    'Missing request', 'Invalid enquiry', 'Submission blocked', 'Please ',
    'Artwork ', 'The selected artwork'
  ];
  for (var i = 0; i < allowedStarts.length; i++) {
    if (message.indexOf(allowedStarts[i]) === 0) return message;
  }
  return 'Submission failed. Please email wow.amboi@gmail.com or WhatsApp us instead.';
}

function jsonResponse_(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}
