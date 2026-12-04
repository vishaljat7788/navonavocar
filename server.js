const express = require('express');
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const LOCATION_DATA = require('./data/locations.json');

const app = express();
const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = process.env.VERCEL
  ? path.join('/tmp', 'navonavocar-uploads')
  : path.join(__dirname, 'public', 'uploads');
const SESSION_MAX_AGE = 24 * 60 * 60;
const LEGACY_LOCAL_USER = { id: 'u4dd8b4037f', email: 'vishal@gmail.com' };
let mongoClient;
let mongoDb;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: false, limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const COLLECTIONS = ['users', 'rides', 'bookings', 'alerts', 'states', 'districts', 'payments'];

/* ---------- MongoDB-backed application state ---------- */
async function getStateCollection() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is missing. Add it to the .env file.');
  if (!mongoClient) {
    const client = new MongoClient(process.env.MONGODB_URI);
    await client.connect();
    const dbName = new URL(process.env.MONGODB_URI).pathname.slice(1).split('?')[0] || 'navonavocar';
    mongoDb = client.db(decodeURIComponent(dbName));
    mongoClient = client;
    await mongoDb.collection('users').createIndex({ email: 1 }, { unique: true });
  }
  return mongoDb;
}
async function load() {
  const db = await getStateCollection();
  const demoRideIds = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'];
  const demoRides = await db.collection('rides').find({ id: { $in: demoRideIds }, driverId: 'u1' }, { projection: { id: 1 } }).toArray();
  const obsoleteRideIds = demoRides.map(ride => ride.id);
  if (obsoleteRideIds.length) {
    await db.collection('bookings').deleteMany({ rideId: { $in: obsoleteRideIds } });
    await db.collection('rides').deleteMany({ id: { $in: obsoleteRideIds }, driverId: 'u1' });
  }
  await db.collection('users').deleteOne({ id: 'u1', email: 'demo@navonavocar.in' });
  // This account was copied from the old local JSON snapshot into MongoDB.
  await db.collection('bookings').deleteMany({ userId: LEGACY_LOCAL_USER.id });
  await db.collection('users').deleteOne(LEGACY_LOCAL_USER);
  const counts = await Promise.all(COLLECTIONS.map(name => db.collection(name).countDocuments()));
  if (counts.some(count => count === 0)) {
    const legacy = await db.collection('app_state').findOne({ _id: 'main' });
    const initial = {
      users: legacy?.data?.users || [],
      rides: (legacy?.data?.rides || []).filter(ride => !(ride.driverId === 'u1' && demoRideIds.includes(ride.id))),
      bookings: (legacy?.data?.bookings || []).filter(booking => !demoRideIds.includes(booking.rideId)),
      alerts: legacy?.data?.alerts || [],
      states: LOCATION_DATA.states,
      districts: LOCATION_DATA.districts
    };
    initial.users = initial.users.filter(user => !(user.id === 'u1' && user.email === 'demo@navonavocar.in') &&
      !(user.id === LEGACY_LOCAL_USER.id && user.email === LEGACY_LOCAL_USER.email));
    await Promise.all(COLLECTIONS.map((name, index) => {
      if (counts[index] !== 0 || !initial[name]?.length) return Promise.resolve();
      return db.collection(name).bulkWrite(initial[name].map(record => ({
        replaceOne: { filter: { id: record.id }, replacement: record, upsert: true }
      })), { ordered: false });
    }));
  }
  const entries = await Promise.all(COLLECTIONS.map(async name => [name, await db.collection(name).find({}, { projection: { _id: 0 } }).toArray()]));
  const state = Object.fromEntries(entries);
  // Empty application collections stay empty; only location reference data is initialized automatically.
  const locationsByName = new Map(state.districts.map(d => [d.name.toLowerCase(), d]));
  let migratedRideLocations = false;
  let migratedUserPhotos = false;
  state.users.forEach(user => {
    const match = /^\/uploads\/(profile-[a-f0-9]+\.(png|jpe?g|webp))$/i.exec(user.photo || '');
    if (!match) return;
    const candidates = [path.join(UPLOAD_DIR, match[1]), path.join(__dirname, 'public', 'uploads', match[1])];
    const imagePath = candidates.find(candidate => fs.existsSync(candidate));
    if (!imagePath) return;
    const bytes = fs.readFileSync(imagePath);
    const ext = path.extname(imagePath).slice(1).toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'jpeg' : ext;
    user.photo = `data:image/${mime};base64,${bytes.toString('base64')}`;
    migratedUserPhotos = true;
  });
  state.rides.forEach(ride => {
    if (!ride.fromDistrict) {
      const location = locationsByName.get(String(ride.from || '').split(',')[0].trim().toLowerCase());
      if (location) { ride.fromDistrict = location.name; ride.fromState = location.state; ride.from = `${location.name}, ${location.state}`; migratedRideLocations = true; }
    }
    if (!ride.toDistrict) {
      const location = locationsByName.get(String(ride.to || '').split(',')[0].trim().toLowerCase());
      if (location) { ride.toDistrict = location.name; ride.toState = location.state; ride.to = `${location.name}, ${location.state}`; migratedRideLocations = true; }
    }
  });
  // Paid requests expire if the driver does not respond; an unpaid driver-acceptance
  // attempt also expires. Refunds are initiated on the next request to the app.
  let expiredBookings = false;
  const now = Date.now();
  for (const booking of state.bookings) {
    const passengerTimedOut = booking.status === 'pending' && booking.passengerPaymentStatus === 'paid' &&
      booking.createdAt && now - booking.createdAt >= 30 * 60 * 1000;
    const driverTimedOut = booking.status === 'driver_payment_pending' && booking.driverPaymentStartedAt &&
      now - booking.driverPaymentStartedAt >= 10 * 60 * 1000;
    if (passengerTimedOut || driverTimedOut) {
      booking.status = 'expired';
      booking.expiredAt = now;
      booking.declineReason = passengerTimedOut ? 'Driver did not respond within 30 minutes' : 'Driver commission payment timed out';
      await refundPassengerAdvance(state, booking, booking.declineReason);
      expiredBookings = true;
    }
  }
  if (migratedRideLocations || migratedUserPhotos || expiredBookings) await save(state);
  return state;
}
async function save(db) {
  const mongo = await getStateCollection();
  await Promise.all(COLLECTIONS.map(name => {
    const records = db[name] || [];
    if (!records.length) return Promise.resolve();
    return mongo.collection(name).bulkWrite(records.map(record => ({
      replaceOne: { filter: { id: record.id }, replacement: record, upsert: true }
    })), { ordered: false });
  }));
}
const uid = p => p + crypto.randomBytes(5).toString('hex');

/* ---------- Razorpay payments ---------- */
function razorpayReady() {
  return !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}
async function razorpayRequest(endpoint, method = 'GET', payload) {
  if (!razorpayReady()) throw new Error('Razorpay is not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.');
  const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
  const response = await fetch(`https://api.razorpay.com/v1/${endpoint}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    ...(payload ? { body: JSON.stringify(payload) } : {})
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.description || data?.error?.reason || 'Razorpay request failed.');
  return data;
}
async function createRazorpayOrder(amountPaise, receipt, notes) {
  if (!Number.isInteger(amountPaise) || amountPaise < 100) throw new Error('Payment amount must be at least ₹1.');
  return razorpayRequest('orders', 'POST', { amount: amountPaise, currency: 'INR', receipt, notes });
}
function verifyRazorpaySignature(orderId, paymentId, signature) {
  if (!process.env.RAZORPAY_KEY_SECRET || !orderId || !paymentId || !signature) return false;
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest();
  let supplied;
  try { supplied = Buffer.from(signature, 'hex'); } catch (_) { return false; }
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}
async function issueRazorpayRefund(db, paymentRecord, reason) {
  if (!paymentRecord || !paymentRecord.paymentId || ['refund_initiated', 'refunded'].includes(paymentRecord.status)) return paymentRecord;
  try {
    const refund = await razorpayRequest(`payments/${encodeURIComponent(paymentRecord.paymentId)}/refund`, 'POST', {
      amount: paymentRecord.amountPaise,
      notes: { reason: String(reason || 'Booking not confirmed').slice(0, 200), reference: paymentRecord.id }
    });
    paymentRecord.refundId = refund.id;
    paymentRecord.refundStatus = refund.status || 'pending';
    paymentRecord.status = refund.status === 'processed' ? 'refunded' : 'refund_initiated';
    paymentRecord.refundInitiatedAt = Date.now();
  } catch (error) {
    paymentRecord.status = 'refund_failed';
    paymentRecord.refundError = error.message;
    console.error('Razorpay refund failed:', error.message);
  }
  return paymentRecord;
}
async function refundPassengerAdvance(db, booking, reason) {
  if (!booking || !booking.passengerPaymentRecordId) return;
  const paymentRecord = (db.payments || []).find(p => p.id === booking.passengerPaymentRecordId);
  if (!paymentRecord || !paymentRecord.paymentId) return;
  await issueRazorpayRefund(db, paymentRecord, reason);
  booking.refundStatus = paymentRecord.status;
  booking.refundId = paymentRecord.refundId || null;
  booking.refundUpdatedAt = Date.now();
}
async function processCapturedPayment(db, paymentRecord, paymentEntity) {
  if (!paymentRecord || !paymentEntity || paymentRecord.status === 'paid') return { ok: true, alreadyProcessed: true, redirect: '/my-rides' };
  if (paymentEntity.status !== 'captured' || Number(paymentEntity.amount) !== paymentRecord.amountPaise || paymentEntity.currency !== 'INR' || paymentEntity.order_id !== paymentRecord.orderId) {
    throw new Error('Payment is not captured or payment details do not match.');
  }
  paymentRecord.status = 'paid';
  paymentRecord.paymentId = paymentEntity.id;
  paymentRecord.paidAt = Date.now();

  if (paymentRecord.role === 'passenger') {
    const ride = db.rides.find(r => r.id === paymentRecord.rideId);
    const seatsLeft = ride ? withSeatsLeft(db, ride).left : 0;
    if (!ride || ride.driverId === paymentRecord.userId || departureTime(ride) <= Date.now() ||
        getBookingBlocker(db, paymentRecord.userId) || seatsLeft < paymentRecord.seats || getActiveRide(db, ride.driverId)) {
      await issueRazorpayRefund(db, paymentRecord, 'Ride is no longer available');
      return { ok: true, refunded: true, redirect: '/my-rides?payment=unavailable' };
    }
    const booking = {
      id: uid('b'), rideId: ride.id, userId: paymentRecord.userId, seats: paymentRecord.seats,
      total: paymentRecord.rideTotal, status: 'pending', createdAt: Date.now(),
      passengerAdvance: paymentRecord.amountPaise / 100,
      passengerPaymentStatus: 'paid', passengerPaymentId: paymentEntity.id,
      passengerPaymentRecordId: paymentRecord.id,
      driverCommission: Math.round(paymentRecord.rideTotal * 10) / 100,
      driverPaymentStatus: 'pending'
    };
    db.bookings.push(booking);
    paymentRecord.bookingId = booking.id;
    return { ok: true, redirect: '/my-rides?payment=success' };
  }

  if (paymentRecord.role === 'driver') {
    const booking = db.bookings.find(b => b.id === paymentRecord.bookingId);
    const ride = booking && db.rides.find(r => r.id === booking.rideId);
    if (!booking || !ride || ride.driverId !== paymentRecord.userId || booking.status !== 'driver_payment_pending' || booking.passengerPaymentStatus !== 'paid') {
      await issueRazorpayRefund(db, paymentRecord, 'Booking is no longer eligible for confirmation');
      return { ok: true, refunded: true, redirect: '/my-rides?payment=booking-unavailable' };
    }
    booking.driverPaymentStatus = 'paid';
    booking.driverPaymentId = paymentEntity.id;
    booking.driverPaymentRecordId = paymentRecord.id;
    booking.driverCommission = paymentRecord.amountPaise / 100;
    booking.status = 'confirmed';
    booking.confirmedAt = Date.now();
    return { ok: true, redirect: '/my-rides?payment=success' };
  }
  throw new Error('Unknown payment type.');
}
function renderPaymentPage(res, req, paymentRecord, order, description, returnUrl) {
  return res.render('payment', {
    title: 'Complete payment', path: req.path, payment: paymentRecord,
    keyId: process.env.RAZORPAY_KEY_ID, orderId: order.id, amount: order.amount,
    description, returnUrl, payer: req.user
  });
}

/* ---------- auth (scrypt + cookie sessions) ---------- */
function hash(pw) { const s = crypto.randomBytes(8).toString('hex'); return s + ':' + crypto.scryptSync(pw, s, 32).toString('hex'); }
function verify(pw, h) { const [s, k] = h.split(':'); return crypto.timingSafeEqual(Buffer.from(k, 'hex'), crypto.scryptSync(pw, s, 32)); }
app.use(async (req, res, next) => {
  const c = Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map(x => {
    const i = x.indexOf('='); return i < 0 ? [x.trim(), ''] : [x.slice(0, i).trim(), decodeURIComponent(x.slice(i + 1).trim())];
  }));
  try { req.db = await load(); }
  catch (err) {
    console.error('MongoDB connection failed:', err.message);
    return res.status(503).render('message', {
      title: 'Database unavailable',
      text: 'Check the MONGODB_URI setting in Vercel and confirm Atlas allows the connection.',
      path: req.path,
      user: null
    });
  }
  // Keep the session in a signed, HttpOnly cookie. An in-memory session map
  // loses every login between Vercel serverless invocations.
  const [sessionUserId, issuedAtText, sessionSignature] = (c.sid || '').split('.');
  const sessionUser = req.db.users.find(u => u.id === sessionUserId);
  const issuedAt = Number(issuedAtText);
  const expectedSignature = sessionUser && crypto.createHmac('sha256', sessionUser.pass).update(`${sessionUser.id}.${issuedAtText}`).digest('hex');
  const supplied = Buffer.from(sessionSignature || '');
  const expected = Buffer.from(expectedSignature || '');
  req.user = sessionUser && Number.isInteger(issuedAt) && issuedAt <= Math.floor(Date.now() / 1000) &&
    Math.floor(Date.now() / 1000) - issuedAt < SESSION_MAX_AGE && supplied.length === expected.length && expected.length > 0 &&
    crypto.timingSafeEqual(supplied, expected) ? sessionUser : null;
  res.locals.activeRide = req.user ? getActiveRide(req.db, req.user.id) : null;
  res.locals.bookingBlocker = req.user ? getBookingBlocker(req.db, req.user.id) : null;
  res.locals.profilePhotoUrl = profilePhotoUrl;
  res.locals.user = req.user; res.locals.states = req.db.states; res.locals.districts = req.db.districts; res.locals.today = new Date().toISOString().slice(0, 10);
  res.locals.v = {}; res.locals.q = {}; res.locals.error = null; res.locals.alertError = null; res.locals.alertValue = null; res.locals.path = req.path;
  next();
});
const need = (req, res, next) => req.user ? next() : res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
const withSeatsLeft = (db, r) => ({ ...r, left: r.seats - db.bookings.filter(b => b.rideId === r.id && ['pending', 'driver_payment_pending', 'confirmed', 'in_progress'].includes(b.status)).reduce((a, b) => a + b.seats, 0), driver: db.users.find(u => u.id === r.driverId) });
function departureTime(ride) {
  const timestamp = new Date(`${ride.date}T${ride.time}:00+05:30`).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}
function rideIsInProgress(ride, now = Date.now()) {
  return ride.status === 'in_progress';
}
function getActiveRide(db, userId) {
  const booked = db.bookings.filter(b => b.userId === userId && b.status === 'in_progress')
    .map(b => db.rides.find(r => r.id === b.rideId)).filter(Boolean);
  const offered = db.rides.filter(r => r.driverId === userId);
  return booked.concat(offered).find(ride => rideIsInProgress(ride)) || null;
}
function getBookingBlocker(db, userId, exceptBookingId = null) {
  return db.bookings.find(b => b.userId === userId && b.id !== exceptBookingId &&
    ['pending', 'driver_payment_pending', 'confirmed', 'in_progress'].includes(b.status)) || null;
}
function profilePhotoUrl(profile) {
  if (!profile || !profile.photo) return null;
  return profile.photo.startsWith('data:image/') ? `/profile-photo/${encodeURIComponent(profile.id)}` : profile.photo;
}
const validRideLocations = (db, r) => db.districts.some(d => d.name === r.fromDistrict && d.state === r.fromState) && db.districts.some(d => d.name === r.toDistrict && d.state === r.toState);
const getHomeRoutes = db => [...new Map(db.rides.filter(r => validRideLocations(db, r)).map(r => [r.from + r.to, r])).values()].slice(0, 6);

/* ---------- pages ---------- */
app.get('/uploads/:filename', (req, res, next) => {
  if (!/^profile-[a-f0-9]+\.(png|jpe?g|webp)$/.test(req.params.filename)) return next();
  res.sendFile(path.join(UPLOAD_DIR, req.params.filename), err => { if (err && !res.headersSent) next(); });
});

app.get('/profile-photo/:id', need, (req, res, next) => {
  const profile = req.db.users.find(u => u.id === req.params.id);
  if (!profile || !profile.photo) return res.sendStatus(404);
  const embedded = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(profile.photo);
  if (embedded) {
    res.set('Content-Type', `image/${embedded[1]}`);
    res.set('Cache-Control', 'private, max-age=3600');
    return res.send(Buffer.from(embedded[2], 'base64'));
  }
  const match = /^\/uploads\/(profile-[a-f0-9]+\.(png|jpe?g|webp))$/i.exec(profile.photo);
  if (!match) return res.sendStatus(404);
  const candidates = [path.join(UPLOAD_DIR, match[1]), path.join(__dirname, 'public', 'uploads', match[1])];
  const imagePath = candidates.find(candidate => fs.existsSync(candidate));
  if (!imagePath) return res.sendStatus(404);
  res.sendFile(imagePath, next);
});

app.get('/', (req, res) => {
  const routes = getHomeRoutes(req.db);
  res.render('home', { routes, states: req.db.states, districts: req.db.districts });
});

app.get('/search', (req, res) => {
  const { from = '', to = '', fromState = '', fromDistrict = '', toState = '', toDistrict = '', date = '', seats = 1 } = req.query;
  const has = (a, b) => !b || a.toLowerCase().includes(b.trim().toLowerCase());
  const validState = state => !state || req.db.states.some(s => s.name === state);
  const validDistrict = (state, district) => !district || req.db.districts.some(d => d.name === district && (!state || d.state === state));
  const passengerCount = Number(seats);
  const validationError = !validState(fromState) || !validState(toState) || !validDistrict(fromState, fromDistrict) || !validDistrict(toState, toDistrict)
    ? 'Please choose a district that belongs to the selected state.'
    : !Number.isInteger(passengerCount) || passengerCount < 1 || passengerCount > 6 ? 'Choose between 1 and 6 passengers.'
    : date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < res.locals.today) ? 'Choose today or a future departure date.' : null;
  const rides = (validationError ? [] : req.db.rides).map(r => withSeatsLeft(req.db, r))
    .filter(r => !!r.driver && validRideLocations(req.db, r) && (!fromState || r.fromState === fromState) && (!fromDistrict || r.fromDistrict === fromDistrict) &&
      (!toState || r.toState === toState) && (!toDistrict || r.toDistrict === toDistrict) &&
      has(r.from, from) && has(r.to, to) && (!date || r.date === date) && r.left >= Number(seats) && r.date >= res.locals.today && departureTime(r) > Date.now() &&
      (!req.user || r.driverId !== req.user.id) && !['in_progress', 'completed'].includes(r.status) && !getActiveRide(req.db, r.driverId))
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  res.render('search', { rides, states: req.db.states, districts: req.db.districts, validationError, q: { from, to, fromState, fromDistrict, toState, toDistrict, date, seats } });
});

app.get('/ride/:id', (req, res) => {
  const r = req.db.rides.find(x => x.id === req.params.id);
  if (!r || !req.db.users.some(user => user.id === r.driverId)) return res.status(404).render('message', { title: 'Ride not found', text: 'This ride has been removed or does not exist.' });
  const passengers = req.db.bookings.filter(b => b.rideId === r.id && ['confirmed', 'in_progress'].includes(b.status))
    .map(b => ({ ...b, user: req.db.users.find(u => u.id === b.userId) })).filter(b => b.user);
  res.render('ride', { ride: withSeatsLeft(req.db, r), passengers, error: req.query.error || null,
    driverActive: !!getActiveRide(req.db, r.driverId), rideDeparted: departureTime(r) <= Date.now() });
});

app.post('/ride/:id/book', need, async (req, res) => {
  const r = req.db.rides.find(x => x.id === req.params.id); if (!r) return res.redirect('/');
  if (r.driverId === req.user.id) return res.redirect(`/ride/${r.id}?error=You can't book your own ride`);
  if (['in_progress', 'completed'].includes(r.status)) return res.redirect(`/ride/${r.id}?error=This ride is no longer accepting bookings`);
  if (departureTime(r) <= Date.now()) return res.redirect(`/ride/${r.id}?error=This ride has already departed`);
  if (getBookingBlocker(req.db, req.user.id)) return res.redirect(`/ride/${r.id}?error=Complete, cancel, or wait for your existing booking before booking another`);
  if (getActiveRide(req.db, r.driverId)) return res.redirect(`/ride/${r.id}?error=This driver is currently on another ride and cannot receive requests`);
  const n = Number(req.body.seats); const left = withSeatsLeft(req.db, r).left;
  if (!Number.isInteger(n) || n < 1) return res.redirect(`/ride/${r.id}?error=Choose a valid number of seats`);
  if (n > left) return res.redirect(`/ride/${r.id}?error=Only ${left} seat(s) left`);
  if (!razorpayReady()) return res.redirect(`/ride/${r.id}?error=Online payments are not configured yet`);

  const total = Math.round(Number(r.price) * n * 100) / 100;
  const advancePaise = Math.round(total * 10);
  try {
    const paymentId = uid('p');
    const order = await createRazorpayOrder(advancePaise, paymentId, { type: 'passenger_advance', rideId: r.id, userId: req.user.id });
    const paymentRecord = {
      id: paymentId, role: 'passenger', userId: req.user.id, rideId: r.id, seats: n,
      rideTotal: total, amountPaise: advancePaise, amountRupees: advancePaise / 100,
      orderId: order.id, status: 'created', createdAt: Date.now()
    };
    req.db.payments.push(paymentRecord);
    await save(req.db);
    return renderPaymentPage(res, req, paymentRecord, order, '10% booking advance for your ride', `/ride/${r.id}`);
  } catch (error) {
    console.error('Passenger payment order failed:', error.message);
    return res.redirect(`/ride/${r.id}?error=${encodeURIComponent(error.message)}`);
  }
});

app.post('/payment/verify', need, async (req, res) => {
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body;
  const paymentRecord = (req.db.payments || []).find(p => p.orderId === orderId && p.userId === req.user.id);
  if (!paymentRecord) return res.status(404).json({ ok: false, message: 'Payment order not found.' });
  if (!verifyRazorpaySignature(paymentRecord.orderId, paymentId, signature))
    return res.status(400).json({ ok: false, message: 'Payment signature verification failed.' });
  try {
    const paymentEntity = await razorpayRequest(`payments/${encodeURIComponent(paymentId)}`);
    const result = await processCapturedPayment(req.db, paymentRecord, paymentEntity);
    await save(req.db);
    return res.json(result);
  } catch (error) {
    console.error('Payment verification failed:', error.message);
    return res.status(400).json({ ok: false, message: error.message || 'Unable to verify payment.' });
  }
});

app.post('/razorpay/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const signature = req.headers['x-razorpay-signature'];
  if (!secret || !Buffer.isBuffer(req.body) || !signature) return res.sendStatus(400);
  const expected = crypto.createHmac('sha256', secret).update(req.body).digest();
  let supplied;
  try { supplied = Buffer.from(signature, 'hex'); } catch (_) { return res.sendStatus(400); }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return res.sendStatus(400);
  try {
    const event = JSON.parse(req.body.toString('utf8'));
    if (event.event === 'payment.captured') {
      const entity = event.payload?.payment?.entity;
      const paymentRecord = entity && (req.db.payments || []).find(p => p.orderId === entity.order_id);
      if (paymentRecord) {
        await processCapturedPayment(req.db, paymentRecord, entity);
        await save(req.db);
      }
    } else if (event.event === 'refund.processed') {
      const entity = event.payload?.refund?.entity;
      const paymentRecord = entity && (req.db.payments || []).find(p => p.paymentId === entity.payment_id);
      if (paymentRecord) {
        paymentRecord.status = 'refunded'; paymentRecord.refundStatus = 'processed'; paymentRecord.refundId = entity.id;
        const booking = paymentRecord.bookingId && req.db.bookings.find(b => b.id === paymentRecord.bookingId);
        if (booking && paymentRecord.role === 'passenger') booking.refundStatus = 'refunded';
        await save(req.db);
      }
    }
    return res.sendStatus(200);
  } catch (error) {
    console.error('Razorpay webhook processing failed:', error.message);
    return res.sendStatus(500);
  }
});

app.post('/booking/:id/cancel', need, async (req, res) => {
  const b = req.db.bookings.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (b && ['pending', 'driver_payment_pending', 'confirmed'].includes(b.status)) {
    const wasUnconfirmed = ['pending', 'driver_payment_pending'].includes(b.status);
    b.status = 'cancelled'; b.cancelledAt = Date.now();
    if (wasUnconfirmed) await refundPassengerAdvance(req.db, b, 'Passenger cancelled before booking confirmation');
    await save(req.db);
  }
  res.redirect('/my-rides');
});

app.post('/booking/:id/:action(accept|decline)', need, async (req, res) => {
  const b = req.db.bookings.find(x => x.id === req.params.id); const r = b && req.db.rides.find(x => x.id === b.rideId);
  if (!b || !r || r.driverId !== req.user.id) return res.redirect('/my-rides');

  if (req.params.action === 'decline' && ['pending', 'driver_payment_pending'].includes(b.status)) {
    b.status = 'declined'; b.declineReason = 'Driver declined the booking'; b.declinedAt = Date.now();
    await refundPassengerAdvance(req.db, b, 'Driver declined the booking');
    await save(req.db);
    return res.redirect('/my-rides');
  }

  if (req.params.action === 'accept' && b.passengerPaymentStatus === 'paid' && ['pending', 'driver_payment_pending'].includes(b.status)) {
    const passengerActive = getBookingBlocker(req.db, b.userId, b.id);
    const driverActive = getActiveRide(req.db, req.user.id);
    const occupied = req.db.bookings.filter(x => x.rideId === r.id && x.id !== b.id && ['pending', 'driver_payment_pending', 'confirmed', 'in_progress'].includes(x.status)).reduce((sum, x) => sum + x.seats, 0);
    if (departureTime(r) <= Date.now() || passengerActive || driverActive || occupied + b.seats > r.seats) {
      b.status = 'declined'; b.declineReason = 'Ride is no longer available';
      await refundPassengerAdvance(req.db, b, 'Ride is no longer available');
      await save(req.db);
      return res.redirect('/my-rides');
    }
    if (!razorpayReady()) return res.redirect('/my-rides?payment=not-configured');
    try {
      const amountPaise = Math.round(Number(b.total) * 10);
      const paymentId = uid('p');
      const order = await createRazorpayOrder(amountPaise, paymentId, { type: 'driver_commission', bookingId: b.id, driverId: req.user.id });
      const paymentRecord = {
        id: paymentId, role: 'driver', userId: req.user.id, bookingId: b.id, rideId: r.id,
        amountPaise, amountRupees: amountPaise / 100, orderId: order.id, status: 'created', createdAt: Date.now()
      };
      req.db.payments.push(paymentRecord);
      b.status = 'driver_payment_pending'; b.driverPaymentStatus = 'pending'; b.driverPaymentRecordId = paymentId; b.driverPaymentStartedAt = Date.now();
      await save(req.db);
      return renderPaymentPage(res, req, paymentRecord, order, '10% driver commission for accepting this booking', '/my-rides');
    } catch (error) {
      console.error('Driver commission order failed:', error.message);
      return res.redirect('/my-rides?payment=failed');
    }
  }

  // Preserve the original acceptance flow for bookings created before payment was added.
  if (req.params.action === 'accept' && b.status === 'pending' && !b.passengerPaymentStatus) {
    const passengerActive = getBookingBlocker(req.db, b.userId, b.id);
    const driverActive = getActiveRide(req.db, req.user.id);
    const occupied = req.db.bookings.filter(x => x.rideId === r.id && x.id !== b.id && ['pending', 'driver_payment_pending', 'confirmed', 'in_progress'].includes(x.status)).reduce((sum, x) => sum + x.seats, 0);
    if (departureTime(r) <= Date.now()) { b.status = 'declined'; b.declineReason = 'Ride has already departed'; }
    else if (passengerActive || driverActive) { b.status = 'declined'; b.declineReason = 'A rider is currently on another ride'; }
    else if (occupied + b.seats > r.seats) { b.status = 'declined'; b.declineReason = 'No seats left'; }
    else b.status = 'confirmed';
    await save(req.db);
  }
  res.redirect('/my-rides');
});

app.post('/ride/:id/start', need, async (req, res) => {
  const ride = req.db.rides.find(r => r.id === req.params.id && r.driverId === req.user.id);
  if (ride && ride.status !== 'in_progress' && ride.status !== 'completed') {
    const confirmed = req.db.bookings.filter(b => b.rideId === ride.id && b.status === 'confirmed');
    if (confirmed.length) {
      ride.status = 'in_progress';
      ride.startedAt = Date.now();
      confirmed.forEach(b => { b.status = 'in_progress'; });
      for (const booking of req.db.bookings.filter(b => b.rideId === ride.id && ['pending', 'driver_payment_pending'].includes(b.status))) {
        booking.status = 'declined'; booking.declineReason = 'Ride has started';
        await refundPassengerAdvance(req.db, booking, 'Ride has started before booking confirmation');
      }
      await save(req.db);
    }
  }
  res.redirect('/my-rides');
});

app.post('/ride/:id/complete', need, async (req, res) => {
  const ride = req.db.rides.find(r => r.id === req.params.id && r.driverId === req.user.id);
  if (ride && ride.status === 'in_progress') {
    ride.status = 'completed';
    ride.completedAt = Date.now();
    req.db.bookings.filter(b => b.rideId === ride.id && b.status === 'in_progress').forEach(b => {
      b.status = 'completed'; b.completedAt = ride.completedAt;
    });
    await save(req.db);
  }
  res.redirect('/my-rides');
});

app.get('/offer', need, (req, res) => res.render('offer', { states: req.db.states, districts: req.db.districts, today: res.locals.today }));
app.post('/offer', need, async (req, res) => {
  const { fromState, fromDistrict, toState, toDistrict, date, time, price, seats, car, note, instant } = req.body;
  const fromLocation = req.db.districts.find(d => d.name === fromDistrict && d.state === fromState);
  const toLocation = req.db.districts.find(d => d.name === toDistrict && d.state === toState);
  const seatCount = Number(seats);
  const offerError = !fromLocation || !toLocation ? 'Choose a valid state and district for both locations.'
    : fromLocation.id === toLocation.id ? 'Departure and destination must be different.'
    : !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date < res.locals.today ? 'Choose today or a future departure date.'
    : !/^([01]\d|2[0-3]):[0-5]\d$/.test(time || '') ? 'Choose a valid departure time.'
    : !Number.isFinite(Number(price)) || Number(price) <= 0 ? 'Price must be greater than zero.'
    : !Number.isInteger(seatCount) || seatCount < 1 || seatCount > 8 ? 'Choose between 1 and 8 empty seats.'
    : !(car || '').trim() ? 'Enter the car model and colour.'
    : car.length > 100 || (note || '').length > 1000 ? 'Car details must be under 100 characters and the message under 1000 characters.' : null;
  if (offerError)
    return res.status(400).render('offer', { states: req.db.states, districts: req.db.districts, today: res.locals.today, error: offerError, q: req.body });
  const ride = { id: uid('r'), driverId: req.user.id, from: `${fromLocation.name}, ${fromLocation.state}`, to: `${toLocation.name}, ${toLocation.state}`,
    fromState, fromDistrict, toState, toDistrict, date, time, price: Number(price), seats: seatCount, car: car.trim(), note: note || '', instant: !!instant, status: 'scheduled' };
  req.db.rides.push(ride);
  req.db.alerts.filter(a => a.from.toLowerCase() === ride.from.toLowerCase() && a.to.toLowerCase() === ride.to.toLowerCase())
    .forEach(a => console.log(`[ALERT] ${a.email}: new ride ${ride.from} -> ${ride.to}`));
  await save(req.db); res.redirect('/ride/' + ride.id);
});

app.get('/my-rides/updates', need, (req, res) => {
  const db = req.db;
  const booked = db.bookings.filter(b => b.userId === req.user.id).map(b => ({ id: b.id, status: b.status }));
  const offeredRideIds = new Set(db.rides.filter(r => r.driverId === req.user.id).map(r => r.id));
  const requests = db.bookings.filter(b => offeredRideIds.has(b.rideId) && (!b.passengerPaymentStatus || b.passengerPaymentStatus === 'paid')).map(b => {
    const passenger = db.users.find(u => u.id === b.userId);
    return { id: b.id, rideId: b.rideId, status: b.status, seats: b.seats, total: b.total, passengerAdvance: b.passengerAdvance, driverCommission: b.driverCommission, passenger: passenger ? {
      id: passenger.id, name: passenger.name, email: passenger.email, phone: passenger.phone, photo: profilePhotoUrl(passenger)
    } : { name: 'Passenger' } };
  });
  const pendingRequestCount = requests.filter(request => ['pending', 'driver_payment_pending'].includes(request.status)).length;
  res.json({ booked, requests, pendingRequestCount });
});

app.get('/my-rides', need, (req, res) => {
  const db = req.db;
  const currentStatuses = ['pending', 'driver_payment_pending', 'confirmed', 'in_progress'];
  const booked = db.bookings.filter(b => b.userId === req.user.id && currentStatuses.includes(b.status)).map(b => ({ ...b, ride: withSeatsLeft(db, db.rides.find(r => r.id === b.rideId)) })).reverse();
  const offered = db.rides.filter(r => r.driverId === req.user.id).map(r => ({ ...withSeatsLeft(db, r),
    requests: db.bookings.filter(b => b.rideId === r.id && currentStatuses.includes(b.status) && (!b.passengerPaymentStatus || b.passengerPaymentStatus === 'paid')).map(b => ({ ...b, passenger: db.users.find(u => u.id === b.userId) })) }))
    .filter(r => r.status !== 'completed' || r.requests.length);
  const pendingRequestCount = db.bookings.filter(b => ['pending', 'driver_payment_pending'].includes(b.status) && (!b.passengerPaymentStatus || b.passengerPaymentStatus === 'paid') && db.rides.some(r => r.id === b.rideId && r.driverId === req.user.id)).length;
  res.render('my-rides', { booked, offered, pendingRequestCount });
});

app.get('/history', need, (req, res) => {
  const db = req.db;
  const historyStatuses = ['completed', 'declined', 'cancelled', 'expired'];
  const bookings = db.bookings.filter(b => b.userId === req.user.id && historyStatuses.includes(b.status)).map(b => {
    const ride = db.rides.find(r => r.id === b.rideId);
    return ride ? { ...b, ride: withSeatsLeft(db, ride), role: 'Passenger', otherUser: db.users.find(u => u.id === ride.driverId) } : null;
  }).filter(Boolean);
  const offeredRides = db.rides.filter(r => r.driverId === req.user.id).flatMap(ride => {
    const pastBookings = db.bookings.filter(b => b.rideId === ride.id && ['declined', 'cancelled'].includes(b.status))
      .map(b => ({ ...b, ride, role: 'Driver', otherUser: db.users.find(u => u.id === b.userId) }));
    if (ride.status === 'completed') pastBookings.push({ id: `ride-${ride.id}`, ride, role: 'Driver', status: 'completed', seats: ride.seats, total: ride.price, completedAt: ride.completedAt, otherUser: null });
    return pastBookings;
  });
  const rides = bookings.concat(offeredRides).sort((a, b) => (b.completedAt || b.cancelledAt || b.createdAt || 0) - (a.completedAt || a.cancelledAt || a.createdAt || 0));
  res.render('history', { rides });
});

app.post('/alerts', async (req, res) => {
  const { from, to, email } = req.body;
  const validRoute = location => req.db.districts.some(d => `${d.name}, ${d.state}` === location);
  const alertError = !validRoute(from) || !validRoute(to) ? 'Choose a district from the list for both locations.'
    : from === to ? 'Choose different departure and destination districts.'
    : !/^\S+@\S+\.\S+$/.test(email || '') ? 'Enter a valid email address.' : null;
  if (alertError) return res.status(400).render('home', { routes: getHomeRoutes(req.db), states: req.db.states, districts: req.db.districts, alertError, alertValue: req.body });
  req.db.alerts.push({ id: uid('a'), from, to, email: email.trim().toLowerCase() }); await save(req.db);
  res.render('message', { title: 'Alert created', text: `We'll email ${email} as soon as a new ride is published for ${from} → ${to}.` });
});

app.get('/register', (req, res) => res.render('auth', { mode: 'register', next: req.query.next || '/' }));
app.post('/register', async (req, res) => {
  const { name, email, phone, password, photoData } = req.body; const next = req.body.next || '/';
  const emailAddress = (email || '').trim().toLowerCase();
  const passwordValid = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8,}$/.test(password || '');
  let bad = !name || !name.trim() ? 'Please enter your full name.'
    : !/^\S+@\S+\.\S+$/.test(emailAddress) ? 'Please enter a valid email address.'
    : !/^\d{10}$/.test(phone || '') ? 'Mobile number must contain exactly 10 digits.'
    : !passwordValid ? 'Password must be at least 8 characters and include uppercase, lowercase, number and special character.'
    : req.db.users.some(u => u.email === emailAddress) ? 'An account with this email already exists.' : null;
  let photo = null;
  if (!bad) {
    const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(photoData || '');
    if (!match) bad = 'Please upload a PNG, JPG or WEBP profile photo.';
    else {
      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const bytes = Buffer.from(match[2], 'base64');
      if (!bytes.length || bytes.length > 2 * 1024 * 1024) bad = 'Profile photo must be smaller than 2 MB.';
      else {
        const isPng = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        const isWebp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
        if (!(isPng && ext === 'png') && !(isJpg && ext === 'jpg') && !(isWebp && ext === 'webp')) bad = 'The selected file is not a valid image.';
        else {
          const mime = ext === 'jpg' ? 'jpeg' : ext;
          photo = `data:image/${mime};base64,${bytes.toString('base64')}`;
        }
      }
    }
  }
  if (bad) return res.render('auth', { mode: 'register', next, error: bad, v: { name, email, phone } });
  const u = { id: uid('u'), name: name.trim(), email: emailAddress, phone, photo, pass: hash(password) };
  req.db.users.push(u); await save(req.db); login(res, u); res.redirect(next);
});
app.get('/login', (req, res) => res.render('auth', { mode: 'login', next: req.query.next || '/' }));
app.post('/login', (req, res) => {
  const u = req.db.users.find(x => x.email === (req.body.email || '').toLowerCase()); const next = req.body.next || '/';
  if (!u || !verify(req.body.password || '', u.pass)) return res.render('auth', { mode: 'login', next, error: 'Incorrect email or password.', v: req.body });
  login(res, u); res.redirect(next);
});
app.get('/logout', (req, res) => { res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0'); res.redirect('/'); });
function login(res, u) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = crypto.createHmac('sha256', u.pass).update(`${u.id}.${issuedAt}`).digest('hex');
  res.setHeader('Set-Cookie', `sid=${u.id}.${issuedAt}.${signature}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}${process.env.VERCEL ? '; Secure' : ''}`);
}

app.use((req, res) => res.status(404).render('message', { title: '404', text: 'This page could not be found.' }));
// Vercel imports the Express app as a serverless function; local runs still
// start an HTTP listener.
if (require.main === module) app.listen(PORT, () => console.log(`NavoNavoCar is running at http://localhost:${PORT}`));

module.exports = app;
