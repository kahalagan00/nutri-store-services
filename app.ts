import express, { Request, Response, NextFunction } from 'express';
import morgan from 'morgan';
const rateLimit = require('express-rate-limit');
// import rateLimit from 'express-rate-limit'; // Does not work even though ES modules are supported. Why?
import ExpressMongoSanitize from 'express-mongo-sanitize';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import hpp from 'hpp';
const xss = require('xss-clean');

// Routers
import productRouter from './routes/productRoutes';
import userRouter from './routes/userRoutes';
import cartRouter from './routes/cartRoutes';
import paymentRouter from './routes/paymentRoutes';
import { stripeWebhook } from './controllers/paymentController';

// Start express app
const app = express();

// <------------------------------------------------------------------------------------------>
// Middlewares -->
// Vercel sits in front of the app as a single proxy; trust it so "req.ip"
// (used by the rate limiter) is the real client IP instead of the proxy's
app.set('trust proxy', 1);

// Set security HTTP headers
app.use(helmet());

const allowedOrigins = [
  'https://jhuvnutrition.com', // For production
];

// Only allow the local frontend outside of production
if (process.env.NODE_ENV !== 'production') {
  allowedOrigins.push('http://localhost:5173'); // For development
}

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
  })
);

app.options('*', cors());
app.use(((req: Request, res: Response, next: NextFunction): void => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Access-Control-Allow-Credentials', 'true');
    res.header(
      'Access-Control-Allow-Methods',
      'GET, POST, PUT, DELETE, OPTIONS'
    );
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }

  if (req.method === 'OPTIONS') {
    res.status(200).end(); // Respond to preflight requests
    return; // Explicitly end the middleware chain
  }

  next();
}) as express.RequestHandler); // Explicitly type as RequestHandler

// CSRF protection: the auth cookie is "SameSite=None", so browsers attach it to
// requests made from ANY site. Reject state-changing requests from unknown origins.
// Non-browser clients send no Origin header and carry no cookies, so they pass
app.use(((req: Request, res: Response, next: NextFunction): void => {
  const origin = req.headers.origin;
  const isReadOnly = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);

  if (!isReadOnly && origin && !allowedOrigins.includes(origin)) {
    res.status(403).json({
      status: 'error',
      message: 'Requests from this origin are not allowed',
    });
    return;
  }

  next();
}) as express.RequestHandler);

// Development logging
if (process.env.NODE_ENV === 'development') {
  app.use(morgan('dev')); // Morgan logs HTTP request details
}

// Stripe webhook: must come before the rate limiter (Stripe sends from shared IPs)
// and before the body parsers/sanitizers, which would alter the raw body that
// the Stripe signature is checked against
app.post(
  '/api/v1/payment/webhook',
  express.raw({ type: 'application/json' }),
  stripeWebhook
);

// Limits the number of requests a user can make to the API
// Uncomment during production mode so that there is a limit to the requests
const limiter = rateLimit({
  max: 200,
  windowMs: 60 * 60 * 1000,
  message: 'Too many requests from this IP, please try again in an hour!',
});
// Max of 200 requests within one hour
app.use('/api', limiter);

// Limit the amount of data that can be inside the "req.body"?
// Body parser, reading data from body into req.body
app.use(express.json({ limit: '10kb' }));
app.use(
  express.urlencoded({
    extended: true,
    limit: '10kb',
  })
);

app.use(cookieParser());

// Data sanitization against NoSQL query injection
app.use(ExpressMongoSanitize());

// Data sanitization against XSS
// It rewrites "<" to "&lt;" in every body string. Passwords are only ever hashed,
// never rendered, so they are put back exactly as typed
const xssClean = xss();
const PASSWORD_FIELDS = ['password', 'passwordConfirm', 'passwordCurrent'];
app.use(((req: Request, res: Response, next: NextFunction): void => {
  const typed = PASSWORD_FIELDS.map((field) => req.body?.[field]);

  xssClean(req, res, () => {
    PASSWORD_FIELDS.forEach((field, i) => {
      if (typeof typed[i] === 'string') req.body[field] = typed[i];
    });
    next();
  });
}) as express.RequestHandler);

// Prevent HTTP parameter pollution (duplicate query params, last one wins)
app.use(hpp());

// Compresses the overall code or just the app.js
app.use(compression());

// Routes -->
app.use('/api/v1/products', productRouter);
app.use('/api/v1/users', userRouter);
app.use('/api/v1/carts', cartRouter);
app.use('/api/v1/payment', paymentRouter);

// Handling unhandled routes (NEEDS TO BE AT THE BOTTOM, ORDER MATTERS!)
app.all('*', (req, res, next) => {
  // const err = new Error(`Can't find ${req.originalUrl} on this server!`);
  // err.status = 'fail';
  // err.statusCode = 404;
  // next(new AppError(`Can't find ${req.originalUrl} on this server!`, 404));
  next(new Error("Can't find given url on this server! 🛑"));
});

export default app;
