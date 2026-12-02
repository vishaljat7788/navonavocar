const express = require('express');
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const LOCATION_DATA = require('./data/locations.json');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'data', 'db.json');
const UPLOAD_DIR = process.env.VERCEL
  ? path.join('/tmp', 'navonavocar-uploads')
  : path.join(__dirname, 'public', 'uploads');
const SERVICE_FEE = 0.1;
const SESSION_MAX_AGE = 24 * 60 * 60;
const RIDE_ACTIVE_HOURS = 12;
let mongoClient;
let mongoDb;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: false, limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const COLLECTIONS = ['users', 'rides', 'bookings', 'alerts', 'states', 'districts'];

/* ---------- MongoDB-backed application state ---------- */
function seed() {
  const d = new Date(); const day = n => { const x = new Date(d); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10); };
  const districtByName = new Map(LOCATION_DATA.districts.map(d => [d.name, d]));
  const db = { users: [{ id: 'u1', name: 'Amit Patel', email: 'demo@navonavocar.in', pass: hash('demo1234'), phone: '9000000001' }],
    rides: [
      ['Ahmedabad','Surat','07:30',420,3,0],['Ahmedabad','Vadodara','09:00',180,2,0],['Bhopal','Indore','06:45',350,3,1],
      ['Jaipur','Udaipur','08:15',450,2,1],['Ahmedabad','Rajkot','05:30',500,3,2],['Indore','Bhopal','10:00',300,2,2],
      ['Surat','Vadodara','17:00',120,3,0],['Jodhpur','Jaipur','21:00',900,3,3]
    ].map((r, i) => {
      const fromLocation = districtByName.get(r[0]); const toLocation = districtByName.get(r[1]);
      return { id: 'r' + (i + 1), driverId: 'u1', from: `${r[0]}, ${fromLocation.state}`, to: `${r[1]}, ${toLocation.state}`,
        fromState: fromLocation.state, fromDistrict: r[0], toState: toLocation.state, toDistrict: r[1],
        date: day(r[5]), time: r[2], price: r[3], seats: r[4], car: 'Maruti Swift (White)', note: 'AC on. One bag per seat.', instant: i % 2 === 0 };
    }),
    bookings: [], alerts: [], states: LOCATION_DATA.states, districts: LOCATION_DATA.districts };
  return db;
}
function loadLegacy() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return seed(); }
}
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
  const counts = await Promise.all(COLLECTIONS.map(name => db.collection(name).countDocuments()));
  if (counts.some(count => count === 0)) {
    const legacy = await db.collection('app_state').findOne({ _id: 'main' });
    const initial = { ...(legacy?.data || loadLegacy()), states: LOCATION_DATA.states, districts: LOCATION_DATA.districts };
    await Promise.all(COLLECTIONS.map((name, index) => {
      if (counts[index] !== 0 || !initial[name]?.length) return Promise.resolve();
      return db.collection(name).bulkWrite(initial[name].map(record => ({
        replaceOne: { filter: { id: record.id }, replacement: record, upsert: true }
      })), { ordered: false });
    }));
  }
  const entries = await Promise.all(COLLECTIONS.map(async name => [name, await db.collection(name).find({}, { projection: { _id: 0 } }).toArray()]));
  const state = Object.fromEntries(entries);
  // The first request imports legacy records from app_state or the local JSON
  // seed into any new collection that is still empty.
  if (!state.users.length && !state.rides.length && !state.bookings.length && !state.alerts.length) return seed();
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
  if (migratedRideLocations || migratedUserPhotos) await save(state);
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
  res.locals.profilePhotoUrl = profilePhotoUrl;
  res.locals.user = req.user; res.locals.states = req.db.states; res.locals.districts = req.db.districts; res.locals.today = new Date().toISOString().slice(0, 10);
  res.locals.fee = SERVICE_FEE; res.locals.v = {}; res.locals.q = {}; res.locals.error = null; res.locals.alertError = null; res.locals.alertValue = null; res.locals.path = req.path;
  next();
});
const need = (req, res, next) => req.user ? next() : res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
const withSeatsLeft = (db, r) => ({ ...r, left: r.seats - db.bookings.filter(b => b.rideId === r.id && ['pending', 'confirmed'].includes(b.status)).reduce((a, b) => a + b.seats, 0), driver: db.users.find(u => u.id === r.driverId) });
function departureTime(ride) {
  const timestamp = new Date(`${ride.date}T${ride.time}:00+05:30`).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}
function rideIsInProgress(ride, now = Date.now()) {
  const start = departureTime(ride);
  return start > 0 && now >= start && now < start + RIDE_ACTIVE_HOURS * 60 * 60 * 1000;
}
function getActiveRide(db, userId) {
  const booked = db.bookings.filter(b => b.userId === userId && b.status === 'confirmed')
    .map(b => db.rides.find(r => r.id === b.rideId)).filter(Boolean);
  const offered = db.rides.filter(r => r.driverId === userId);
  return booked.concat(offered).find(ride => rideIsInProgress(ride)) || null;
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
    .filter(r => validRideLocations(req.db, r) && (!fromState || r.fromState === fromState) && (!fromDistrict || r.fromDistrict === fromDistrict) &&
      (!toState || r.toState === toState) && (!toDistrict || r.toDistrict === toDistrict) &&
      has(r.from, from) && has(r.to, to) && (!date || r.date === date) && r.left >= Number(seats) && r.date >= res.locals.today && departureTime(r) > Date.now() && !getActiveRide(req.db, r.driverId))
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  res.render('search', { rides, states: req.db.states, districts: req.db.districts, validationError, q: { from, to, fromState, fromDistrict, toState, toDistrict, date, seats } });
});

app.get('/ride/:id', (req, res) => {
  const r = req.db.rides.find(x => x.id === req.params.id); if (!r) return res.status(404).render('message', { title: 'Ride not found', text: 'This ride has been removed or does not exist.' });
  res.render('ride', { ride: withSeatsLeft(req.db, r), error: req.query.error || null,
    driverActive: !!getActiveRide(req.db, r.driverId), rideDeparted: departureTime(r) <= Date.now() });
});

app.post('/ride/:id/book', need, async (req, res) => {
  const r = req.db.rides.find(x => x.id === req.params.id); if (!r) return res.redirect('/');
  if (departureTime(r) <= Date.now()) return res.redirect(`/ride/${r.id}?error=This ride has already departed`);
  if (getActiveRide(req.db, req.user.id)) return res.redirect(`/ride/${r.id}?error=Finish your current ride before booking another`);
  if (getActiveRide(req.db, r.driverId)) return res.redirect(`/ride/${r.id}?error=This driver is currently on another ride and cannot receive requests`);
  const n = Number(req.body.seats); const left = withSeatsLeft(req.db, r).left;
  if (r.driverId === req.user.id) return res.redirect(`/ride/${r.id}?error=You can't book your own ride`);
  if (!Number.isInteger(n) || n < 1) return res.redirect(`/ride/${r.id}?error=Choose a valid number of seats`);
  if (n > left) return res.redirect(`/ride/${r.id}?error=Only ${left} seat(s) left`);
  const total = Math.round(r.price * n * (1 + SERVICE_FEE));
  req.db.bookings.push({ id: uid('b'), rideId: r.id, userId: req.user.id, seats: n, total, status: 'pending', createdAt: Date.now() });
  await save(req.db); res.redirect('/my-rides');
});

app.post('/booking/:id/cancel', need, async (req, res) => {
  const b = req.db.bookings.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (b) { b.status = 'cancelled'; await save(req.db); } res.redirect('/my-rides');
});

app.post('/booking/:id/:action(accept|decline)', need, async (req, res) => {
  const b = req.db.bookings.find(x => x.id === req.params.id); const r = b && req.db.rides.find(x => x.id === b.rideId);
  if (b && r && r.driverId === req.user.id && b.status === 'pending') {
    if (req.params.action === 'accept') {
      const passengerActive = getActiveRide(req.db, b.userId);
      const driverActive = getActiveRide(req.db, req.user.id);
      const occupied = req.db.bookings.filter(x => x.rideId === r.id && x.id !== b.id && ['pending', 'confirmed'].includes(x.status)).reduce((sum, x) => sum + x.seats, 0);
      if (passengerActive || driverActive) { b.status = 'declined'; b.declineReason = 'A rider is currently on another ride'; }
      else if (occupied + b.seats > r.seats) { b.status = 'declined'; b.declineReason = 'No seats left'; }
      else b.status = 'confirmed';
    } else b.status = 'declined';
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
    : (car || '').length > 100 || (note || '').length > 1000 ? 'Car details must be under 100 characters and the message under 1000 characters.' : null;
  if (offerError)
    return res.status(400).render('offer', { states: req.db.states, districts: req.db.districts, today: res.locals.today, error: offerError, q: req.body });
  const ride = { id: uid('r'), driverId: req.user.id, from: `${fromLocation.name}, ${fromLocation.state}`, to: `${toLocation.name}, ${toLocation.state}`,
    fromState, fromDistrict, toState, toDistrict, date, time, price: Number(price), seats: seatCount, car: car || '', note: note || '', instant: !!instant };
  req.db.rides.push(ride);
  req.db.alerts.filter(a => a.from.toLowerCase() === ride.from.toLowerCase() && a.to.toLowerCase() === ride.to.toLowerCase())
    .forEach(a => console.log(`[ALERT] ${a.email}: new ride ${ride.from} -> ${ride.to}`));
  await save(req.db); res.redirect('/ride/' + ride.id);
});

app.get('/my-rides/updates', need, (req, res) => {
  const db = req.db;
  const booked = db.bookings.filter(b => b.userId === req.user.id).map(b => ({ id: b.id, status: b.status }));
  const offeredRideIds = new Set(db.rides.filter(r => r.driverId === req.user.id).map(r => r.id));
  const requests = db.bookings.filter(b => offeredRideIds.has(b.rideId)).map(b => {
    const passenger = db.users.find(u => u.id === b.userId);
    return { id: b.id, rideId: b.rideId, status: b.status, seats: b.seats, passenger: passenger ? {
      id: passenger.id, name: passenger.name, email: passenger.email, phone: passenger.phone, photo: profilePhotoUrl(passenger)
    } : { name: 'Passenger' } };
  });
  res.json({ booked, requests });
});

app.get('/my-rides', need, (req, res) => {
  const db = req.db;
  const booked = db.bookings.filter(b => b.userId === req.user.id).map(b => ({ ...b, ride: withSeatsLeft(db, db.rides.find(r => r.id === b.rideId)) })).reverse();
  const offered = db.rides.filter(r => r.driverId === req.user.id).map(r => ({ ...withSeatsLeft(db, r),
    requests: db.bookings.filter(b => b.rideId === r.id && b.status !== 'cancelled').map(b => ({ ...b, passenger: db.users.find(u => u.id === b.userId) })) }));
  res.render('my-rides', { booked, offered });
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
