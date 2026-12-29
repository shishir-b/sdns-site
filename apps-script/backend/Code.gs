const APP_CONFIG = {
  sheetName: 'Registrations',
  cashAmountPaise: 20000,
  headers: [
    'Submitted at', 'Name', 'Mobile', 'Email', 'Education', 'Address',
    'District', 'Gender', 'Age', 'Blood Group', 'Marathon Category', 'Payment Mode',
    'Payment Status', 'Amount', 'Currency', 'Razorpay Order ID',
    'Razorpay Payment ID', 'Paid at'
  ],
  amountPaise: 10100,
  currency: 'INR'
};

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Shree Datta Group Marathon Registration');
}

function setup() {
  const properties = PropertiesService.getScriptProperties();
  const savedId = properties.getProperty('REGISTRATION_SPREADSHEET_ID');
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet()
    || (savedId ? SpreadsheetApp.openById(savedId) : SpreadsheetApp.create('Marathon Registrations'));

  let sheet = spreadsheet.getSheetByName(APP_CONFIG.sheetName);
  if (!sheet) sheet = spreadsheet.insertSheet(APP_CONFIG.sheetName);
  ensureHeaders_(sheet);

  properties.setProperty('REGISTRATION_SPREADSHEET_ID', spreadsheet.getId());
  Logger.log('Open registration sheet: ' + spreadsheet.getUrl());
}

function authorizeRazorpayConnection() {
  razorpayRequest_('get', '/orders?count=1', null, getRazorpayConfig_());
  Logger.log('Razorpay connection verified.');
}

function createPaymentOrder(form) {
  const registration = validateRegistration_(form);
  if (registration.paymentMode !== 'Online') {
    throw new Error('Choose online payment to continue to Razorpay.');
  }
  const config = getRazorpayConfig_();
  const sheet = getRegistrationSheet_();
  const receipt = 'marathon_' + Utilities.getUuid().replace(/-/g, '').slice(0, 30);
  const order = razorpayRequest_('post', '/orders', {
    amount: config.amount,
    currency: config.currency,
    receipt: receipt
  }, config);

  if (!order.id || order.amount !== config.amount || order.currency !== config.currency) {
    throw new Error('Razorpay returned an unexpected order.');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    appendRegistration_(sheet, {
      'Submitted at': new Date(),
      'Name': safeCell_(registration.name),
      'Mobile': safeCell_(registration.mobile),
      'Email': safeCell_(registration.email),
      'Education': safeCell_(registration.education),
      'Address': safeCell_(registration.address),
      'District': safeCell_(registration.district),
      'Gender': registration.gender,
      'Age': registration.age,
      'Blood Group': registration.bloodGroup,
      'Marathon Category': registration.category,
      'Payment Mode': registration.paymentMode,
      'Payment Status': 'Pending',
      'Amount': config.amount,
      'Currency': config.currency,
      'Razorpay Order ID': safeCell_(order.id),
      'Razorpay Payment ID': '',
      'Paid at': ''
    });
  } finally {
    lock.releaseLock();
  }

  return {
    keyId: config.keyId,
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    prefill: {
      name: registration.name,
      email: registration.email,
      contact: razorpayContact_(registration.mobile)
    }
  };
}

function submitCashRegistration(form) {
  const registration = validateRegistration_(form);
  if (registration.paymentMode !== 'Cash') {
    throw new Error('Choose cash payment to submit a cash registration.');
  }

  const amount = APP_CONFIG.cashAmountPaise;
  const sheet = getRegistrationSheet_();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    appendRegistration_(sheet, {
      'Submitted at': new Date(),
      'Name': safeCell_(registration.name),
      'Mobile': safeCell_(registration.mobile),
      'Email': safeCell_(registration.email),
      'Education': safeCell_(registration.education),
      'Address': safeCell_(registration.address),
      'District': safeCell_(registration.district),
      'Gender': registration.gender,
      'Age': registration.age,
      'Blood Group': registration.bloodGroup,
      'Marathon Category': registration.category,
      'Payment Mode': registration.paymentMode,
      'Payment Status': 'Cash Due',
      'Amount': amount,
      'Currency': APP_CONFIG.currency,
      'Razorpay Order ID': '',
      'Razorpay Payment ID': '',
      'Paid at': ''
    });
  } finally {
    lock.releaseLock();
  }
  return { success: true };
}

function confirmPayment(payment) {
  const orderId = cleanText_(payment && payment.orderId, 80);
  const paymentId = cleanText_(payment && payment.paymentId, 80);
  const signature = cleanText_(payment && payment.signature, 128).toLowerCase();
  if (!/^order_[A-Za-z0-9]+$/.test(orderId) ||
      !/^pay_[A-Za-z0-9]+$/.test(paymentId) ||
      !/^[a-f0-9]{64}$/.test(signature)) {
    throw new Error('Invalid Razorpay payment details.');
  }

  const config = getRazorpayConfig_();
  const expected = hmacSha256Hex_(orderId + '|' + paymentId, config.keySecret);
  if (!constantTimeEquals_(expected, signature)) {
    throw new Error('Payment signature verification failed.');
  }

  const sheet = getRegistrationSheet_();
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const record = findOrder_(sheet, orderId);
    if (!record) throw new Error('Payment order was not found.');

    const paymentIdColumn = record.headers.indexOf('Razorpay Payment ID');
    if (record.values[record.headers.indexOf('Payment Status')] === 'Paid') {
      if (record.values[paymentIdColumn] === paymentId) return { success: true };
      throw new Error('This order is already associated with another payment.');
    }

    const amount = Number(record.values[record.headers.indexOf('Amount')]);
    const currency = String(record.values[record.headers.indexOf('Currency')]);
    let result = fetchPayment_(paymentId, config);
    verifyPayment_(result, orderId, amount, currency);
    if (result.status === 'authorized') {
      razorpayRequest_('post', '/payments/' + paymentId + '/capture', { amount: amount }, config);
      result = fetchPayment_(paymentId, config);
      verifyPayment_(result, orderId, amount, currency);
    }
    if (result.status !== 'captured') {
      throw new Error('Payment is not captured yet. Retry verification shortly.');
    }

    setCell_(sheet, record.row, record.headers, 'Payment Status', 'Paid');
    setCell_(sheet, record.row, record.headers, 'Razorpay Payment ID', safeCell_(paymentId));
    setCell_(sheet, record.row, record.headers, 'Paid at', new Date());
  } finally {
    lock.releaseLock();
  }
  return { success: true };
}

function getRazorpayConfig_() {
  const properties = PropertiesService.getScriptProperties();
  const keyId = (properties.getProperty('RAZORPAY_KEY_ID') || '').trim();
  const keySecret = (properties.getProperty('RAZORPAY_KEY_SECRET') || '').trim();

  if (!keyId || !keySecret) throw new Error('Add Razorpay API keys in Script Properties.');
  return {
    keyId: keyId,
    keySecret: keySecret,
    amount: getRegistrationAmount_(),
    currency: APP_CONFIG.currency
  };
}

function getRegistrationAmount_() {
  const amountText = PropertiesService.getScriptProperties().getProperty('MARATHON_AMOUNT_PAISE')
    || APP_CONFIG.amountPaise;
  const amount = Number(amountText);
  if (!/^\d+$/.test(String(amountText)) || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Fee must be a positive whole number of paise.');
  }
  return amount;
}

function validateRegistration_(form) {
  if (!form || typeof form !== 'object') throw new Error('Complete the registration form.');
  const registration = {
    name: cleanText_(form.name, 120),
    email: cleanText_(form.email, 254),
    mobile: cleanText_(form.mobile, 30),
    education: cleanText_(form.education, 160),
    address: cleanText_(form.address, 500),
    district: cleanText_(form.district, 100),
    gender: cleanText_(form.gender, 20),
    age: cleanText_(form.age, 3),
    bloodGroup: cleanText_(form.bloodGroup, 20),
    category: cleanText_(form.category, 30),
    paymentMode: cleanText_(form.paymentMode, 20)
  };
  const digits = registration.mobile.replace(/\D/g, '').length;
  if (!registration.name) throw new Error('Name is required.');
  if (digits < 7 || digits > 15) throw new Error('Enter a valid mobile number.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(registration.email)) {
    throw new Error('Enter a valid email address.');
  }
  if (!registration.education) throw new Error('Education is required.');
  if (!registration.address) throw new Error('Address is required.');
  if (['Male', 'Female', 'Other'].indexOf(registration.gender) < 0) {
    throw new Error('Select a valid gender.');
  }
  if (!/^\d+$/.test(registration.age) || Number(registration.age) < 1 || Number(registration.age) > 120) {
    throw new Error('Enter a valid age between 1 and 120.');
  }
  if (registration.bloodGroup &&
      ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'Unknown'].indexOf(registration.bloodGroup) < 0) {
    throw new Error('Select a valid blood group.');
  }
  if (["Girl's 5km", 'Boys 7km'].indexOf(registration.category) < 0) {
    throw new Error('Select a valid marathon category.');
  }
  if (['Online', 'Cash'].indexOf(registration.paymentMode) < 0) {
    throw new Error('Select a valid payment mode.');
  }
  registration.age = Number(registration.age);
  return registration;
}

function razorpayContact_(mobile) {
  const digits = mobile.replace(/\D/g, '');
  if (digits.length === 10) return '+91' + digits;
  if (digits.length === 11 && digits.charAt(0) === '0') return '+91' + digits.slice(1);
  if (digits.length === 12 && digits.indexOf('91') === 0) return '+' + digits;
  return '+' + digits;
}

function getRegistrationSheet_() {
  const id = PropertiesService.getScriptProperties().getProperty('REGISTRATION_SPREADSHEET_ID');
  if (!id) throw new Error('Run setup() from the spreadsheet Apps Script project first.');
  const sheet = SpreadsheetApp.openById(id).getSheetByName(APP_CONFIG.sheetName);
  if (!sheet) throw new Error('Registrations tab is missing. Run setup() again.');
  ensureHeaders_(sheet);
  return sheet;
}

function ensureHeaders_(sheet) {
  const width = sheet.getLastColumn();
  const existing = width ? sheet.getRange(1, 1, 1, width).getDisplayValues()[0] : [];
  const missing = APP_CONFIG.headers.filter(function (header) {
    return existing.indexOf(header) < 0;
  });
  if (missing.length) {
    sheet.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]);
  }
  sheet.setFrozenRows(1);
}

function appendRegistration_(sheet, values) {
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0];
  sheet.appendRow(headers.map(function (header) {
    return Object.prototype.hasOwnProperty.call(values, header) ? values[header] : '';
  }));
}

function findOrder_(sheet, orderId) {
  const rows = sheet.getDataRange().getValues();
  const headers = rows[0].map(String);
  const column = headers.indexOf('Razorpay Order ID');
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][column]) === orderId) return { row: i + 1, headers: headers, values: rows[i] };
  }
  return null;
}

function setCell_(sheet, row, headers, name, value) {
  const column = headers.indexOf(name);
  if (column < 0) throw new Error('Missing Sheet column: ' + name);
  sheet.getRange(row, column + 1).setValue(value);
}

function fetchPayment_(paymentId, config) {
  return razorpayRequest_('get', '/payments/' + encodeURIComponent(paymentId), null, config);
}

function verifyPayment_(payment, orderId, amount, currency) {
  if (payment.order_id !== orderId || payment.amount !== amount || payment.currency !== currency) {
    throw new Error('Payment does not match this registration.');
  }
}

function razorpayRequest_(method, path, payload, config) {
  const options = {
    method: method,
    headers: { Authorization: 'Basic ' + Utilities.base64Encode(config.keyId + ':' + config.keySecret) },
    muteHttpExceptions: true
  };
  if (payload) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payload);
  }

  const response = UrlFetchApp.fetch('https://api.razorpay.com/v1' + path, options);
  const status = response.getResponseCode();
  let body;
  try {
    body = JSON.parse(response.getContentText());
  } catch (error) {
    throw new Error('Razorpay returned an unreadable response (HTTP ' + status + ').');
  }
  if (status < 200 || status >= 300) {
    throw new Error((body.error && body.error.description) || 'Razorpay request failed (HTTP ' + status + ').');
  }
  return body;
}

function hmacSha256Hex_(value, key) {
  return Utilities.computeHmacSha256Signature(value, key).map(function (byte) {
    return ('0' + (byte & 255).toString(16)).slice(-2);
  }).join('');
}

function constantTimeEquals_(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

function cleanText_(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function safeCell_(value) {
  return /^[\s]*[=+\-@]/.test(value) ? "'" + value : value;
}
