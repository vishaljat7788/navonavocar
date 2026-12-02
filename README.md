# NavoNavoCar

A carpooling website built with Node.js, Express, EJS and MongoDB. MongoDB stores records in separate `users`, `rides`, `bookings`, `alerts`, `states` and `districts` collections. State and district choices come from `data/locations.json`, generated from the supplied workbook. On first connection, the app imports existing data from MongoDB's legacy `app_state` record. Empty user and ride collections remain empty; the app does not create demo users or rides.

## Run it
```
npm install
npm start
```
Open http://localhost:3000

Set `MONGODB_URI` in `.env` for local use, or in your hosting provider's environment variables for deployment. Keep `.env` private.

## Features
Search rides, publish rides, request bookings (driver approval required), cancel, driver accept/decline, ride alerts, sign up / log in (24-hour sessions), FAQ.

## Before going live
Add a real database (MongoDB/PostgreSQL), HTTPS, CSRF protection, rate limiting, email/SMS and a payment gateway (e.g. Razorpay).
