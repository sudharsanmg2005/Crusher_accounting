import mongoose from 'mongoose';
import Buyer from '../models/Buyer.js';
import Load, { roundToNearestTen } from '../models/Load.js';
import BuyerPayment from '../models/BuyerPayment.js';
import Expense from '../models/Expense.js';

export const generateBuyerPaymentNumber = async () => {
  const lastPayment = await BuyerPayment.findOne({ paymentNumber: /^BUYPAY-\d+$/ })
    .sort({ paymentNumber: -1 });
  let nextNum = 1;
  if (lastPayment && lastPayment.paymentNumber) {
    const match = lastPayment.paymentNumber.match(/^BUYPAY-(\d+)$/);
    if (match) {
      nextNum = parseInt(match[1]) + 1;
    }
  }
  return `BUYPAY-${String(nextNum).padStart(5, '0')}`;
};

import { withEntityLock } from '../utils/transactionLock.js';

export const runInTransaction = async (fn, entityKey = null) => {
  return withEntityLock(entityKey, async () => {
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      const result = await fn(session);
      await session.commitTransaction();
      return result;
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }
      if (error.message?.includes('replica set') || error.codeName === 'CommandNotSupportedOnReplicaSet') {
        return fn(null);
      }
      throw error;
    } finally {
      session.endSession();
    }
  });
};

export const recordBuyerPayment = async ({ buyerId, amount, date, notes, paidBy }) => {
  const received = Number(amount);
  if (!Number.isFinite(received) || received <= 0) {
    throw new Error('Payment amount must be greater than zero');
  }

  return runInTransaction(async (session) => {
    const buyer = await Buyer.findOne({ _id: buyerId, isDeleted: false }).session(session);
    if (!buyer) {
      throw new Error('Buyer not found');
    }

    const paymentNumber = await generateBuyerPaymentNumber();
    const paymentDate = new Date();

    // Create Expense of type "Load" (always stamped with today's date)
    const [expense] = await Expense.create(
      [
        {
          date: paymentDate,
          type: 'Load',
          description: `Payment to Buyer: ${buyer.name}${notes ? ` - ${notes}` : ''}`,
          amount: received,
          isDeleted: false
        }
      ],
      { session }
    );

    const [payment] = await BuyerPayment.create(
      [
        {
          paymentNumber,
          buyerId,
          paymentDate,
          amount: received,
          notes: notes || '',
          paidBy: paidBy || '',
          outstandingBalanceAfterPayment: 0,
          allocationDetails: [],
          expenseId: expense._id
        }
      ],
      { session }
    );

    await recalculateBuyerBalances(buyerId, session);

    const updatedPayment = await BuyerPayment.findById(payment._id).session(session);
    return updatedPayment;
  }, `buyer:${buyerId}`);
};

const serializeBuyerAllocations = (allocations = []) =>
  JSON.stringify(
    allocations.map((a) => ({
      loadId: String(a.loadId),
      allocatedAmount: Number(a.allocatedAmount || 0)
    }))
  );

export const recalculateBuyerBalances = async (buyerId, providedSession = null) => {
  const runRecalc = async (session) => {
    const loads = await Load.find({ buyer: buyerId, isDeleted: false })
      .sort({ date: 1, createdAt: 1 })
      .select('_id date createdAt totalAmount price quantity allocatedAmount')
      .session(session)
      .lean();

    const payments = await BuyerPayment.find({ buyerId })
      .sort({ paymentDate: 1, createdAt: 1 })
      .select('_id paymentDate createdAt amount allocationDetails outstandingBalanceAfterPayment')
      .session(session)
      .lean();

    const originalLoadAllocated = new Map();
    for (const load of loads) {
      originalLoadAllocated.set(String(load._id), Number(load.allocatedAmount || 0));
      load.allocatedAmount = 0;
    }

    const originalPaymentState = new Map();
    for (const payment of payments) {
      originalPaymentState.set(String(payment._id), {
        allocSig: serializeBuyerAllocations(payment.allocationDetails),
        outstanding: Number(payment.outstandingBalanceAfterPayment || 0)
      });
    }

    for (const payment of payments) {
      let remaining = Number(payment.amount || 0);
      const newAllocations = [];

      for (const load of loads) {
        if (remaining <= 0) break;

        const pending = (load.totalAmount ?? roundToNearestTen(load.price * load.quantity)) - Number(load.allocatedAmount || 0);

        if (pending > 0) {
          const allocate = Math.min(remaining, pending);
          load.allocatedAmount = Number(load.allocatedAmount || 0) + allocate;

          newAllocations.push({
            loadId: load._id,
            allocatedAmount: allocate
          });

          remaining -= allocate;
        }
      }

      payment.allocationDetails = newAllocations;
    }

    let runningLoadCost = 0;
    let runningPaid = 0;
    const sortedTimeline = [];

    for (const load of loads) {
      sortedTimeline.push({
        type: 'load',
        date: load.date,
        createdAt: load.createdAt,
        amount: load.totalAmount ?? roundToNearestTen(load.price * load.quantity)
      });
    }

    for (const payment of payments) {
      sortedTimeline.push({
        type: 'payment',
        date: payment.paymentDate,
        createdAt: payment.createdAt,
        amount: Number(payment.amount || 0),
        doc: payment
      });
    }

    sortedTimeline.sort((a, b) => {
      const dateA = new Date(a.date).setHours(0, 0, 0, 0);
      const dateB = new Date(b.date).setHours(0, 0, 0, 0);
      if (dateA !== dateB) return dateA - dateB;
      if (a.type !== b.type) return a.type === 'load' ? -1 : 1;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

    for (const item of sortedTimeline) {
      if (item.type === 'load') {
        runningLoadCost += item.amount;
      } else {
        runningPaid += item.amount;
        const outstanding = Math.max(0, runningLoadCost - runningPaid);
        item.doc.outstandingBalanceAfterPayment = outstanding;
      }
    }

    const loadBulkOps = [];
    for (const load of loads) {
      const prev = originalLoadAllocated.get(String(load._id));
      if (prev !== load.allocatedAmount) {
        loadBulkOps.push({
          updateOne: {
            filter: { _id: load._id },
            update: { $set: { allocatedAmount: load.allocatedAmount } }
          }
        });
      }
    }

    const paymentBulkOps = [];
    for (const payment of payments) {
      const prev = originalPaymentState.get(String(payment._id));
      const newAllocSig = serializeBuyerAllocations(payment.allocationDetails);
      if (prev.allocSig !== newAllocSig || prev.outstanding !== payment.outstandingBalanceAfterPayment) {
        paymentBulkOps.push({
          updateOne: {
            filter: { _id: payment._id },
            update: {
              $set: {
                allocationDetails: payment.allocationDetails,
                outstandingBalanceAfterPayment: payment.outstandingBalanceAfterPayment
              }
            }
          }
        });
      }
    }

    if (loadBulkOps.length > 0) {
      await Load.bulkWrite(loadBulkOps, { session });
    }
    if (paymentBulkOps.length > 0) {
      await BuyerPayment.bulkWrite(paymentBulkOps, { session });
    }
  };

  if (providedSession) {
    await runRecalc(providedSession);
  } else {
    await runInTransaction(runRecalc, `buyer:${buyerId}`);
  }
};

export const migrateOldBuyerPayments = async () => {
  try {
    const BuyerPayment = (await import('../models/BuyerPayment.js')).default;
    const Expense = (await import('../models/Expense.js')).default;
    const Buyer = (await import('../models/Buyer.js')).default;

    const payments = await BuyerPayment.find({
      $or: [{ expenseId: null }, { expenseId: { $exists: false } }]
    });
    if (payments.length === 0) {
      console.log('[Migration] All buyer payments are already synced with the Expense system.');
      return;
    }
    console.log(`[Migration] Found ${payments.length} buyer payments missing expense link.`);

    let migratedCount = 0;
    for (const payment of payments) {
      let expenseExists = false;
      if (payment.expenseId) {
        const expense = await Expense.findOne({ _id: payment.expenseId, isDeleted: false });
        if (expense) {
          expenseExists = true;
        }
      }

      if (!expenseExists) {
        // Find the buyer details to construct a good description
        const buyer = await Buyer.findById(payment.buyerId);
        const buyerName = buyer ? buyer.name : 'Unknown Buyer';

        const expense = await Expense.create({
          date: payment.paymentDate || payment.createdAt || new Date(),
          type: 'Load',
          description: `Payment to Buyer: ${buyerName}${payment.notes ? ` - ${payment.notes}` : ''}`,
          amount: payment.amount,
          isDeleted: false
        });

        payment.expenseId = expense._id;
        await payment.save();
        migratedCount++;
      }
    }
    if (migratedCount > 0) {
      console.log(`[Migration] Successfully migrated/synced ${migratedCount} buyer payments to Expense system.`);
    } else {
      console.log(`[Migration] All buyer payments are already synced with the Expense system.`);
    }
  } catch (error) {
    console.error('[Migration] Error migrating old buyer payments:', error);
  }
};

