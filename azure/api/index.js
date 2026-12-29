'use strict';

const crypto = require('crypto');

const PARTITION_KEY = 'registrations';
const CURRENCY = 'INR';
let cachedStorageToken = null;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function handler(context, req) {
  const origin = req.headers && req.headers.origin;
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(function (value) { return value.trim(); })
    .filter(Boolean);

  if (origin && allowedOrigins.indexOf(origin) < 0) {
    context.res = { status: 403, body: { error: 'Origin is not allowed.' } };
    return;
  }

  const headers = {
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Vary': 'Origin'
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  if (req.method === 'OPTIONS') {
    context.res = { status: 204, headers };
    return;
  }

  try {
    const url = new URL(req.url);
    const route = url.pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '');
    const body = req.body || {};
    let result;

    if (req.method === 'POST' && route === 'admin/login') {
      result = login(body.password);
    } else if (req.method === 'GET' && route === 'admin/registrations') {
      requireAdmin(req);
      result = { registrations: await listRegistrations() };
    } else if (req.method === 'POST' && route === 'admin/mark-cash-paid') {
      requireAdmin(req);
      result = await markCashPaid(body.rowKey);
    } else if (req.method === 'POST' && route === 'create-order') {
      result = await createPaymentOrder(body);
    } else if (req.method === 'POST' && route === 'cash-registration') {
      result = await submitCashRegistration(body);
    } else if (req.method === 'POST' && route === 'verify-payment') {
      result = await confirmPayment(body);
    } else {
      throw new HttpError(404, 'Endpoint not found.');
    }

    context.res = { status: 200, headers, body: result };
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) context.log.error('Azure API request failed:', error);
    context.res = {
      status: status,
      headers,
      body: { error: status === 500 ? 'The request could not be completed.' : error.message }
    };
  }
}

function login(password) {
  const configuredPassword = process.env.ADMIN_PASSWORD;
  if (!configuredPassword || typeof password !== 'string' || !constantTimeEquals(password, configuredPassword)) {
    throw new HttpError(401, 'Incorrect password.');
  }
  return { success: true };
}

function requireAdmin(req) {
  const match = /^Bearer (.+)$/.exec((req.headers && req.headers.authorization) || '');
  const configuredPassword = process.env.ADMIN_PASSWORD;
  if (!match || !configuredPassword || !constantTimeEquals(match[1], configuredPassword)) {
    throw new HttpError(401, 'Sign in to access the admin area.');
  }
}

async function createPaymentOrder(form) {
  const registration = validateRegistration(form);
  if (registration.paymentMode !== 'Online') {
    throw new HttpError(400, 'Choose online payment to continue to Razorpay.');
  }
  const config = razorpayConfig();
  const receipt = 'marathon_' + crypto.randomUUID().replace(/-/g, '').slice(0, 30);
  const order = await razorpayRequest('POST', '/orders', {
    amount: config.amount,
    currency: CURRENCY,
    receipt: receipt
  }, config);

  if (!order.id || order.amount !== config.amount || order.currency !== CURRENCY) {
    throw new Error('Razorpay returned an unexpected order.');
  }
  const record = makeRecord(registration, 'Pending', config.amount);
  record.RazorpayOrderId = order.id;
  await insertRegistration(record);

  return {
    keyId: config.keyId,
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    prefill: {
      name: registration.name,
      email: registration.email,
      contact: razorpayContact(registration.mobile)
    }
  };
}

async function submitCashRegistration(form) {
  const registration = validateRegistration(form);
  if (registration.paymentMode !== 'Cash') {
    throw new HttpError(400, 'Choose cash payment to submit a cash registration.');
  }
  await insertRegistration(makeRecord(registration, 'Cash Due', getCashAmount()));
  return { success: true };
}

async function confirmPayment(payment) {
  const orderId = cleanText(payment && payment.orderId, 80);
  const paymentId = cleanText(payment && payment.paymentId, 80);
  const signature = cleanText(payment && payment.signature, 128).toLowerCase();
  if (!/^order_[A-Za-z0-9]+$/.test(orderId) ||
      !/^pay_[A-Za-z0-9]+$/.test(paymentId) ||
      !/^[a-f0-9]{64}$/.test(signature)) {
    throw new HttpError(400, 'Invalid Razorpay payment details.');
  }

  const config = razorpayConfig();
  const expected = crypto.createHmac('sha256', config.keySecret)
    .update(orderId + '|' + paymentId).digest('hex');
  if (!constantTimeEquals(expected, signature)) {
    throw new HttpError(400, 'Payment signature verification failed.');
  }

  const record = await findByOrderId(orderId);
  if (!record) throw new HttpError(404, 'Payment order was not found.');
  if (record.PaymentStatus === 'Paid') {
    if (record.RazorpayPaymentId === paymentId) return { success: true };
    throw new HttpError(409, 'This order is already associated with another payment.');
  }

  let paymentResult = await fetchPayment(paymentId, config);
  verifyPayment(paymentResult, orderId, record.Amount, record.Currency);
  if (paymentResult.status === 'authorized') {
    await razorpayRequest('POST', '/payments/' + encodeURIComponent(paymentId) + '/capture', {
      amount: record.Amount
    }, config);
    paymentResult = await fetchPayment(paymentId, config);
    verifyPayment(paymentResult, orderId, record.Amount, record.Currency);
  }
  if (paymentResult.status !== 'captured') {
    throw new HttpError(409, 'Payment is not captured yet. Retry verification shortly.');
  }

  await updateRegistration(record.RowKey, {
    PaymentStatus: 'Paid',
    RazorpayPaymentId: paymentId,
    PaidAt: new Date().toISOString()
  });
  return { success: true };
}

async function listRegistrations() {
  const records = [];
  let continuation = null;
  do {
    const query = new URLSearchParams({
      '$filter': "PartitionKey eq '" + PARTITION_KEY + "'",
      '$top': '1000'
    });
    if (continuation) {
      query.set('NextPartitionKey', continuation.partitionKey);
      query.set('NextRowKey', continuation.rowKey);
    }
    const result = await tableRequest('GET', '?' + query.toString());
    records.push.apply(records, result.value || []);
    const headers = result.headers;
    continuation = headers.get('x-ms-continuation-NextPartitionKey')
      ? {
          partitionKey: headers.get('x-ms-continuation-NextPartitionKey'),
          rowKey: headers.get('x-ms-continuation-NextRowKey')
        }
      : null;
  } while (continuation);
  return filterConfirmedRegistrations(records).map(publicRegistration);
}

function filterConfirmedRegistrations(records) {
  return records.filter(function (record) { return record.PaymentStatus !== 'Pending'; });
}

async function markCashPaid(rowKey) {
  rowKey = cleanText(rowKey, 100);
  if (!/^[a-f0-9-]{36}$/i.test(rowKey)) throw new HttpError(400, 'Invalid registration.');
  const record = await getRegistration(rowKey);
  if (!record) throw new HttpError(404, 'Registration was not found.');
  if (record.PaymentMode !== 'Cash') throw new HttpError(400, 'Only cash registrations can be marked as cash paid.');
  if (record.PaymentStatus !== 'Paid') {
    await updateRegistration(rowKey, {
      PaymentStatus: 'Paid',
      PaidAt: new Date().toISOString()
    });
  }
  return { success: true };
}

function validateRegistration(form) {
  if (!form || typeof form !== 'object' || Array.isArray(form)) {
    throw new HttpError(400, 'Complete the registration form.');
  }
  const registration = {
    name: cleanText(form.name, 120),
    email: cleanText(form.email, 254),
    mobile: cleanText(form.mobile, 30),
    education: cleanText(form.education, 160),
    address: cleanText(form.address, 500),
    district: cleanText(form.district, 100),
    gender: cleanText(form.gender, 20),
    age: cleanText(form.age, 3),
    bloodGroup: cleanText(form.bloodGroup, 20),
    category: cleanText(form.category, 30),
    paymentMode: cleanText(form.paymentMode, 20)
  };
  const digits = registration.mobile.replace(/\D/g, '').length;
  if (!registration.name) throw new HttpError(400, 'Name is required.');
  if (digits < 7 || digits > 15) throw new HttpError(400, 'Enter a valid mobile number.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(registration.email)) {
    throw new HttpError(400, 'Enter a valid email address.');
  }
  if (!registration.education) throw new HttpError(400, 'Education is required.');
  if (!registration.address) throw new HttpError(400, 'Address is required.');
  if (['Male', 'Female', 'Other'].indexOf(registration.gender) < 0) {
    throw new HttpError(400, 'Select a valid gender.');
  }
  if (!/^\d+$/.test(registration.age) || Number(registration.age) < 1 || Number(registration.age) > 120) {
    throw new HttpError(400, 'Enter a valid age between 1 and 120.');
  }
  if (registration.bloodGroup &&
      ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'Unknown'].indexOf(registration.bloodGroup) < 0) {
    throw new HttpError(400, 'Select a valid blood group.');
  }
  if (["Girl's 5km", 'Boys 7km'].indexOf(registration.category) < 0) {
    throw new HttpError(400, 'Select a valid marathon category.');
  }
  if (['Online', 'Cash'].indexOf(registration.paymentMode) < 0) {
    throw new HttpError(400, 'Select a valid payment mode.');
  }
  registration.age = Number(registration.age);
  return registration;
}

function makeRecord(registration, paymentStatus, amount) {
  return {
    PartitionKey: PARTITION_KEY,
    RowKey: crypto.randomUUID(),
    CreatedAt: new Date().toISOString(),
    Name: registration.name,
    Mobile: registration.mobile,
    Email: registration.email,
    Education: registration.education,
    Address: registration.address,
    District: registration.district,
    Gender: registration.gender,
    Age: registration.age,
    BloodGroup: registration.bloodGroup,
    Category: registration.category,
    PaymentMode: registration.paymentMode,
    PaymentStatus: paymentStatus,
    Amount: amount,
    Currency: CURRENCY,
    RazorpayOrderId: '',
    RazorpayPaymentId: '',
    PaidAt: ''
  };
}

function publicRegistration(record) {
  return {
    rowKey: record.RowKey,
    createdAt: record.CreatedAt,
    name: record.Name,
    mobile: record.Mobile,
    email: record.Email,
    education: record.Education,
    address: record.Address,
    district: record.District,
    gender: record.Gender,
    age: record.Age,
    bloodGroup: record.BloodGroup,
    category: record.Category,
    paymentMode: record.PaymentMode,
    paymentStatus: record.PaymentStatus,
    amount: record.Amount,
    currency: record.Currency,
    razorpayOrderId: record.RazorpayOrderId,
    razorpayPaymentId: record.RazorpayPaymentId,
    paidAt: record.PaidAt
  };
}

async function insertRegistration(record) {
  const response = await tableRequest('POST', '', record);
  if (!response.ok) throw new Error('Could not save registration to Azure Table Storage.');
}

async function findByOrderId(orderId) {
  const query = new URLSearchParams({
    '$filter': "PartitionKey eq '" + PARTITION_KEY + "' and RazorpayOrderId eq '" + orderId + "'",
    '$top': '1'
  });
  const result = await tableRequest('GET', '?' + query.toString());
  return (result.value || [])[0] || null;
}

async function getRegistration(rowKey) {
  const key = '(' + encodeURIComponent(PARTITION_KEY) + "='" + encodeURIComponent(rowKey) + "')";
  const response = await tableRequest('GET', key);
  return response.ok ? response.body : null;
}

async function updateRegistration(rowKey, fields) {
  const key = '(' + encodeURIComponent(PARTITION_KEY) + "='" + encodeURIComponent(rowKey) + "')";
  const response = await tableRequest('MERGE', key, Object.assign({
    PartitionKey: PARTITION_KEY,
    RowKey: rowKey
  }, fields));
  if (!response.ok) throw new Error('Could not update registration in Azure Table Storage.');
}

async function tableRequest(method, suffix, body) {
  const tableUrl = process.env.AZURE_TABLE_URL;
  if (!tableUrl) throw new Error('AZURE_TABLE_URL is not configured.');
  const url = new URL(tableUrl);
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (suffix.charAt(0) === '(') {
    url.pathname += suffix;
  } else if (suffix.charAt(0) === '?') {
    new URLSearchParams(suffix.slice(1)).forEach(function (value, key) {
      url.searchParams.set(key, value);
    });
  }
  const headers = {
    Accept: 'application/json;odata=nometadata',
    'x-ms-version': '2019-02-02',
    'x-ms-date': new Date().toUTCString()
  };
  if (process.env.AZURE_TABLE_SAS_TOKEN) {
    new URLSearchParams(process.env.AZURE_TABLE_SAS_TOKEN.replace(/^\?/, ''))
      .forEach(function (value, key) {
        url.searchParams.set(key, value);
      });
  } else {
    headers.Authorization = 'Bearer ' + await getStorageToken();
  }
  if (body) {
    headers['Content-Type'] = 'application/json;odata=nometadata';
    headers.Prefer = 'return-no-content';
  }
  if (method === 'MERGE') headers['If-Match'] = '*';

  const response = await fetch(url, {
    method: method,
    headers: headers,
    body: body ? JSON.stringify(body) : undefined
  });
  if (!response.ok && response.status !== 404) {
    const detail = await response.text();
    throw new Error('Azure Table Storage returned HTTP ' + response.status + ': ' + detail);
  }
  const text = response.status === 204 ? '' : await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error('Azure Table Storage returned an unreadable response.');
    }
  }
  return { ok: response.ok, status: response.status, body: parsed, value: parsed && parsed.value, headers: response.headers };
}

async function getStorageToken() {
  if (cachedStorageToken && cachedStorageToken.expiresAt > Date.now() + 60000) {
    return cachedStorageToken.value;
  }
  const endpoint = process.env.IDENTITY_ENDPOINT;
  const identityHeader = process.env.IDENTITY_HEADER;
  if (!endpoint || !identityHeader) {
    throw new Error('Assign a managed identity to the Function App or configure a local table SAS token.');
  }
  const tokenUrl = new URL(endpoint);
  tokenUrl.searchParams.set('api-version', '2019-08-01');
  tokenUrl.searchParams.set('resource', 'https://storage.azure.com/');
  const response = await fetch(tokenUrl, {
    headers: { 'X-IDENTITY-HEADER': identityHeader }
  });
  if (!response.ok) throw new Error('Could not acquire the Azure Storage managed identity token.');
  const token = await response.json();
  cachedStorageToken = {
    value: token.access_token,
    expiresAt: Number(token.expires_on || 0) * 1000
  };
  return cachedStorageToken.value;
}

function razorpayConfig() {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keyId || !keySecret) throw new Error('Razorpay API keys are not configured.');
  return { keyId: keyId, keySecret: keySecret, amount: getRegistrationAmount() };
}

function getRegistrationAmount() {
  const text = process.env.MARATHON_AMOUNT_PAISE || '10100';
  const amount = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Registration fee must be a positive whole number of paise.');
  }
  return amount;
}

function getCashAmount() {
  const text = process.env.CASH_AMOUNT_PAISE || '20000';
  const amount = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Cash registration fee must be a positive whole number of paise.');
  }
  return amount;
}

async function razorpayRequest(method, path, payload, config) {
  const headers = {
    Authorization: 'Basic ' + Buffer.from(config.keyId + ':' + config.keySecret).toString('base64')
  };
  const options = { method: method, headers: headers };
  if (payload) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(payload);
  }
  const response = await fetch('https://api.razorpay.com/v1' + path, options);
  let result;
  try {
    result = await response.json();
  } catch (error) {
    throw new Error('Razorpay returned an unreadable response.');
  }
  if (!response.ok) {
    throw new HttpError(502, result.error && result.error.description || 'Razorpay request failed.');
  }
  return result;
}

async function fetchPayment(paymentId, config) {
  return razorpayRequest('GET', '/payments/' + encodeURIComponent(paymentId), null, config);
}

function verifyPayment(payment, orderId, amount, currency) {
  if (payment.order_id !== orderId || payment.amount !== amount || payment.currency !== currency) {
    throw new HttpError(400, 'Payment does not match this registration.');
  }
}

function razorpayContact(mobile) {
  const digits = mobile.replace(/\D/g, '');
  if (digits.length === 10) return '+91' + digits;
  if (digits.length === 11 && digits.charAt(0) === '0') return '+91' + digits.slice(1);
  if (digits.length === 12 && digits.indexOf('91') === 0) return '+' + digits;
  return '+' + digits;
}

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function constantTimeEquals(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = handler;
module.exports._test = {
  validateRegistration: validateRegistration,
  filterConfirmedRegistrations: filterConfirmedRegistrations,
  constantTimeEquals: constantTimeEquals,
  requireAdmin: requireAdmin,
  login: login,
  tableRequest: tableRequest
};
