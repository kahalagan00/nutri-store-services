import { RequestHandler } from 'express';
import Stripe from 'stripe';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import Product from '../models/productModel';
import Order from '../models/orderModel';


type CartItem = {
  name: string;
  image: string;
  price: number;
  productId: string;
  purpose: string;
  quantity: number;
};

dotenv.config({ path: './config.env' });

// Set FRONTEND_URL=http://localhost:5173 in config.env for development.
// Defaults to production so a missing variable never sends customers to localhost
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://jhuvnutrition.com';

// Checked here, not in server.ts: this runs when app.ts is imported, before
// server.ts's own checks, and the Stripe SDK's error doesn't name the variable
if (!process.env.STRIPE_SECRET_KEY) {
  throw new Error('STRIPE_SECRET_KEY environment variable does not exist');
}

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: '2024-11-20.acacia', // The version this SDK (stripe v17) is typed for
});

const createCheckoutSession: RequestHandler = async (req, res) => {
  try {
    console.log('Create checkout session hit 📋');
    // console.log(req.body);

    // Stripe needs 1 to 100 line items per checkout session
    const { items } = req.body;
    if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
      res.status(400).json({
        status: 'error',
        message: 'The cart must contain between 1 and 100 items',
      });
      return;
    }

    // Otherwise "abc", 0 or -1 slip past the stock check below and Stripe rejects them
    const badQuantity = items.some(
      (item: CartItem) =>
        !Number.isInteger(item?.quantity) || item.quantity < 1
    );
    if (badQuantity) {
      res.status(400).json({
        status: 'error',
        message: 'Each item quantity must be a whole number of at least 1',
      });
      return;
    }

    // A malformed ID would make findById throw a CastError
    const badProductId = items.some(
      (item: CartItem) =>
        typeof item.productId !== 'string' ||
        !mongoose.Types.ObjectId.isValid(item.productId)
    );
    if (badProductId) {
      res.status(400).json({
        status: 'error',
        message: 'Invalid product ID',
      });
      return;
    }

    // Never trust the client's price; use the price stored in the database
    const products = await Promise.all(
      req.body.items.map((item: CartItem) => Product.findById(item.productId))
    );
    if (products.some((product) => !product)) {
      res.status(400).json({
        status: 'error',
        message: 'One or more products in the cart no longer exist',
      });
      return;
    }

    // Products turned off (by an admin, or sold out) can't be bought even if stock remains
    const unavailable = products.find((product) => !product.availability);
    if (unavailable) {
      res.status(400).json({
        status: 'error',
        message: `${unavailable.name} is no longer available`,
      });
      return;
    }

    // Total each product across lines, so the same product split over several
    // lines can't pass the stock check line by line
    const totals = new Map<string, number>();
    products.forEach((product, i) => {
      const id = String(product._id);
      totals.set(id, (totals.get(id) || 0) + req.body.items[i].quantity);
    });

    // Reject before payment if there isn't enough stock
    const outOfStock = products.find(
      (product) => product.stockQuantity < totals.get(String(product._id))!
    );
    if (outOfStock) {
      res.status(400).json({
        status: 'error',
        message: `Not enough stock for ${outOfStock.name}`,
      });
      return;
    }

    // Stripe's minimum charge is $0.50 USD; the line items below use the same cents math
    const totalCents = products.reduce(
      (sum, product, i) =>
        sum + Math.round(product.price * 100) * items[i].quantity,
      0
    );
    if (totalCents < 50) {
      res.status(400).json({
        status: 'error',
        message: 'The order total must be at least $0.50',
      });
      return;
    }

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: req.body.items.map((item: CartItem, i: number) => ({
        price_data: {
          currency: 'usd',
          // Never trust the client's product text; it shows on the Stripe page and receipt
          product_data: {
            name: products[i]!.name,
            images: [`${FRONTEND_URL}/images/products/${products[i]!.image}`], // Stripe supports only a single image per product
            description: products[i]!.purpose, // Additional description
            metadata: { productId: String(products[i]!._id) }, // Read back by the webhook to update stock
          },
          unit_amount: Math.round(products[i]!.price * 100), // Amount in cents * 100
        },
        quantity: item.quantity,
      })),
      mode: 'payment',
      metadata: { userId: String(req.user?._id) }, // Read back by the webhook for the order record
      // success_url: `http://localhost:5173/payment-success?session_id={CHECKOUT_SESSION_ID}`, // (For development)
      // cancel_url: `http://localhost:5173/cart`, // (For development)
      success_url: `${FRONTEND_URL}/payment-success?session_id={CHECKOUT_SESSION_ID}`, // --> Go to homepage upon successful payment transaction (For production)
      cancel_url: `${FRONTEND_URL}/cart`, // --> Should go back to cart if transaction failed/canceled (For production)
    });

    res.json({ sessionId: session.id }); // Return session ID to frontend
  } catch (err) {
    // Log the details server-side; Mongoose/Stripe error text can expose internals
    console.error('Create checkout session failed 💥', err);
    res.status(500).json({
      status: 'error',
      message: 'An error occured when trying to make payment with Stripe',
    });
  }
};

const paymentStatus: RequestHandler = async (req, res) => {
  const { sessionId } = req.params;

  try {
    const session = await stripe.checkout.sessions.retrieve(
      sessionId as string
    );

    console.log('PAYMENT STATUS HIT 💳');

    // Only the user who created the session may see it. Same response as an
    // unknown session, so other users can't tell whether an ID exists
    if (session.metadata?.userId !== String(req.user?._id)) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    if (session.payment_status === 'paid') {
      res.json({ status: 'success' });
    } else if (session.status === 'expired') {
      // Never paid and can't be paid anymore; tells the frontend to stop polling
      res.json({ status: 'expired' });
    } else {
      res.json({ status: 'pending' });
    }
  } catch (err) {
    if (
      err instanceof Stripe.errors.StripeInvalidRequestError &&
      err.code === 'resource_missing'
    ) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    // Stripe outage, bad API key, network error, etc.
    console.error('Payment status failed 💥', err);
    res.status(500).json({ error: 'Unable to retrieve session' });
  }
};

class OutOfStockError extends Error {}

const isDuplicateKey = (err: unknown) =>
  (err as { code?: number })?.code === 11000;

// Decrements stock for a paid session exactly once, or refunds it if the stock
// ran out between checkout and payment
const fulfillOrder = async (session: Stripe.Checkout.Session) => {
  // Fast path for a repeat delivery; the unique index below is the real guarantee
  if (await Order.exists({ stripeSessionId: session.id })) return;

  // Stripe's line items are what the customer actually paid for
  const lineItems = await stripe.checkout.sessions.listLineItems(session.id, {
    limit: 100, // Stripe's max line items per session; the default is only 10
    expand: ['data.price.product'],
  });

  // Merge lines for the same product so its stock is checked against the total
  const quantities = new Map<string, number>();
  lineItems.data.forEach((line) => {
    const productId = (line.price?.product as Stripe.Product)?.metadata
      ?.productId;
    if (!productId) {
      // Not a stock problem, so don't refund; failing makes Stripe retry and
      // shows the event as failed in the dashboard
      throw new Error(`Line item in session ${session.id} has no productId`);
    }
    quantities.set(
      productId,
      (quantities.get(productId) || 0) + (line.quantity || 0)
    );
  });
  const items = [...quantities].map(([productId, quantity]) => ({
    productId,
    quantity,
  }));

  const order = {
    stripeSessionId: session.id,
    userId: session.metadata?.userId,
    items,
    amountTotal: session.amount_total,
  };

  try {
    // All or nothing: every product is decremented and the order saved, or nothing changes
    await mongoose.connection.transaction(async (dbSession) => {
      for (const { productId, quantity } of items) {
        const product = await Product.findOneAndUpdate(
          { _id: productId, stockQuantity: { $gte: quantity } },
          { $inc: { stockQuantity: -quantity } },
          { new: true, session: dbSession }
        );
        if (!product) throw new OutOfStockError();

        if (product.stockQuantity <= 0) {
          await Product.updateOne(
            { _id: productId },
            { availability: false },
            { session: dbSession }
          );
        }
      }

      await Order.create([{ ...order, status: 'fulfilled' }], {
        session: dbSession,
      });
    });
  } catch (err) {
    // A concurrent delivery of this event already saved the order; this
    // transaction was rolled back, so stock was only decremented once
    if (isDuplicateKey(err)) return;
    if (!(err instanceof OutOfStockError)) throw err;

    // Paid, but the stock is gone (sold out or product deleted); give the money back.
    // The idempotency key stops a retried event from refunding twice
    await stripe.refunds.create(
      { payment_intent: session.payment_intent as string },
      { idempotencyKey: `refund-${session.id}` }
    );
    try {
      await Order.create({ ...order, status: 'refunded' });
    } catch (createErr) {
      if (!isDuplicateKey(createErr)) throw createErr;
    }
  }
};

// Called by Stripe, not the frontend. Mounted in app.ts before the body parsers,
// because the signature is checked against the exact raw bytes Stripe sent
const stripeWebhook: RequestHandler = async (req, res) => {
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'] as string,
      process.env.STRIPE_WEBHOOK_SECRET as string
    );
  } catch (err) {
    res.status(400).json({ status: 'error', message: 'Invalid signature' });
    return;
  }

  if (
    event.type !== 'checkout.session.completed' ||
    event.data.object.payment_status !== 'paid'
  ) {
    res.json({ received: true });
    return;
  }

  try {
    await fulfillOrder(event.data.object);
    res.json({ received: true });
  } catch (err) {
    console.error('Stripe webhook failed 💥', err);
    // Any non-2xx status makes Stripe retry the event later
    res.status(500).json({ status: 'error', message: 'Webhook failed' });
  }
};

export { createCheckoutSession, paymentStatus, stripeWebhook };
