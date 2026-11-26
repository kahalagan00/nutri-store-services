import mongoose from 'mongoose';

interface IOrder extends mongoose.Document {
  stripeSessionId: string;
  userId: mongoose.Types.ObjectId;
  items: { productId: mongoose.Types.ObjectId; quantity: number }[];
  amountTotal: number; // In cents, as charged by Stripe
  status: 'fulfilled' | 'refunded';
  createdAt: Date;
}

const orderSchema = new mongoose.Schema<IOrder>({
  // Unique so a Stripe webhook delivered twice can't decrement stock twice
  stripeSessionId: {
    type: String,
    required: [true, 'An order must have a Stripe session ID'],
    unique: true,
  },
  userId: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    required: [true, 'An order must belong to a user'],
  },
  items: [
    {
      productId: { type: mongoose.Schema.ObjectId, ref: 'Product' },
      quantity: Number,
    },
  ],
  amountTotal: Number,
  status: {
    type: String,
    enum: ['fulfilled', 'refunded'],
    required: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

const Order = mongoose.model<IOrder>('Order', orderSchema);

export default Order;
