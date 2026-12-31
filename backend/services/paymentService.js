import mongoose from 'mongoose';
import Bill from '../models/Bill.js';
import Payment from '../models/Payment.js';
import Customer from '../models/Customer.js';
import { withEntityLock } from '../utils/transactionLock.js';

/**
 * Generate a unique sequential payment number like PAY-00001
 */
export const generatePaymentNumber = async (session = null) => {
  const query = Payment.findOne({ paymentNumber: /^PAY-\d+$/ }).sort({ paymentNumber: -1 }).lean();
  if (session) query.session(session);
  const lastPayment = await query;
  let nextNum = 1;
  if (lastPayment && lastPayment.paymentNumber) {
    const match = lastPayment.paymentNumber.match(/^PAY-(\d+)$/);
    if (match) {
      nextNum = parseInt(match[1], 10) + 1;
    }
  }
  return `PAY-${String(nextNum).padStart(5, '0')}`;
};

/**
 * Generate a unique sequential migration payment number like PAY-MIG-00001
 */
export const generateMigratedPaymentNumber = async () => {
  const lastMig = await Payment.findOne({ paymentNumber: /^PAY-MIG-\d+$/ })
    .sort({ paymentNumber: -1 });
  let nextMig = 1;
  if (lastMig && lastMig.paymentNumber) {
    const match = lastMig.paymentNumber.match(/^PAY-MIG-(\d+)$/);
    if (match) {
      nextMig = parseInt(match[1]) + 1;
    }
  }
  return `PAY-MIG-${String(nextMig).padStart(5, '0')}`;
};

/**
 * Helper to run operations within a MongoDB transaction & entity lock.
 * If MongoDB is running in standalone mode (no replica set), it falls back to a sessionless run,
 * protected by per-entity concurrency locking.
 */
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
      // Fallback if standalone MongoDB does not support transactions
      if (error.message?.includes('replica set') || error.codeName === 'CommandNotSupportedOnReplicaSet') {
        return fn(null);
      }
      throw error;
    } finally {
      session.endSession();
    }
  });
};

/**
 * Records a customer payment and allocates it using FIFO logic to the oldest pending bills.
 * Must be transaction-safe.
 */
export const recordPayment = async ({ customerId, amount, date, notes, receivedBy }) => {
  const received = Number(amount);
  if (!Number.isFinite(received) || received <= 0) {
    throw new Error('Payment amount must be greater than zero');
  }

  return runInTransaction(async (session) => {
    // 1. Verify customer exists
    const customer = await Customer.findOne({ _id: customerId, isDeleted: false }).session(session);
    if (!customer) {
      throw new Error('Customer not found');
    }

    const paymentNumber = await generatePaymentNumber(session);

    // 2. Create the payment record initially (always stamped with today's date)
    const [payment] = await Payment.create(
      [
        {
          paymentNumber,
          customerId,
          paymentDate: new Date(),
          amount: received,
          notes: notes || '',
          receivedBy: receivedBy || '',
          outstandingBalanceAfterPayment: 0,
          allocationDetails: []
        }
      ],
      { session }
    );

    // 3. Recalculate customer allocations & outstanding balance history atomically
    await recalculateCustomerBalances(customerId, session);

    // 4. Return updated payment document
    const updatedPayment = await Payment.findById(payment._id).session(session);
    return updatedPayment;
  }, `customer:${customerId}`);
};

/**
 * Self-healing balance reconciliation function.
 * Resets allocated amounts on all bills of a customer and re-allocates all customer payments
 * in FIFO order. Preserves payment history and ledger history while updating allocations.
 */
const serializeAllocations = (allocations = []) =>
  JSON.stringify(
    allocations.map((a) => ({
      billId: String(a.billId),
      billNumber: a.billNumber || '',
      allocatedAmount: Number(a.allocatedAmount || 0)
    }))
  );

export const recalculateCustomerBalances = async (customerId, providedSession = null) => {
  const runRecalc = async (session) => {
    // Fetch all active bills and all payments as lean objects for speed
    const bills = await Bill.find({ customer: customerId, isDeleted: false })
      .sort({ date: 1, createdAt: 1 })
      .select('_id date createdAt billNumber totalAmount passAmount allocatedAmount')
      .session(session)
      .lean();

    const payments = await Payment.find({ customerId })
      .sort({ paymentDate: 1, createdAt: 1 })
      .select('_id paymentDate createdAt amount allocationDetails outstandingBalanceAfterPayment')
      .session(session)
      .lean();

    const originalBillAllocated = new Map();
    for (const bill of bills) {
      originalBillAllocated.set(String(bill._id), Number(bill.allocatedAmount || 0));
      bill.allocatedAmount = 0;
    }

    const originalPaymentState = new Map();
    for (const payment of payments) {
      originalPaymentState.set(String(payment._id), {
        allocSig: serializeAllocations(payment.allocationDetails),
        outstanding: Number(payment.outstandingBalanceAfterPayment || 0)
      });
    }

    // Process payments one by one in FIFO order to re-allocate
    for (const payment of payments) {
      let remaining = Number(payment.amount || 0);
      const newAllocations = [];

      for (const bill of bills) {
        if (remaining <= 0) break;

        const grandTotal = Number(bill.totalAmount || 0) + Number(bill.passAmount || 0);
        const allocated = Number(bill.allocatedAmount || 0);
        const pending = grandTotal - allocated;

        if (pending > 0) {
          const allocate = Math.min(remaining, pending);
          bill.allocatedAmount = allocated + allocate;

          newAllocations.push({
            billId: bill._id,
            billNumber: bill.billNumber,
            allocatedAmount: allocate
          });

          remaining -= allocate;
        }
      }

      payment.allocationDetails = newAllocations;
    }

    // Calculate outstanding balances at each payment point to maintain correct history
    let runningBilled = 0;
    let runningPaid = 0;
    const sortedBillsAndPayments = [];

    for (const bill of bills) {
      sortedBillsAndPayments.push({
        type: 'bill',
        date: bill.date,
        createdAt: bill.createdAt,
        amount: Number(bill.totalAmount || 0) + Number(bill.passAmount || 0)
      });
    }

    for (const payment of payments) {
      sortedBillsAndPayments.push({
        type: 'payment',
        date: payment.paymentDate,
        createdAt: payment.createdAt,
        amount: Number(payment.amount || 0),
        ref: payment
      });
    }

    // Sort to determine running balance at each payment point (same day: bills first)
    sortedBillsAndPayments.sort((a, b) => {
      const dateA = new Date(a.date).setHours(0, 0, 0, 0);
      const dateB = new Date(b.date).setHours(0, 0, 0, 0);
      if (dateA !== dateB) return dateA - dateB;
      if (a.type !== b.type) return a.type === 'bill' ? -1 : 1;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

    for (const item of sortedBillsAndPayments) {
      if (item.type === 'bill') {
        runningBilled += item.amount;
      } else {
        runningPaid += item.amount;
        item.ref.outstandingBalanceAfterPayment = Math.max(0, runningBilled - runningPaid);
      }
    }

    // Write ONLY changed bills and payments using bulkWrite (single round-trip per collection)
    const billBulkOps = [];
    for (const bill of bills) {
      const prev = originalBillAllocated.get(String(bill._id));
      if (prev !== bill.allocatedAmount) {
        billBulkOps.push({
          updateOne: {
            filter: { _id: bill._id },
            update: { $set: { allocatedAmount: bill.allocatedAmount } }
          }
        });
      }
    }

    const paymentBulkOps = [];
    for (const payment of payments) {
      const prev = originalPaymentState.get(String(payment._id));
      const newAllocSig = serializeAllocations(payment.allocationDetails);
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

    if (billBulkOps.length > 0) {
      await Bill.bulkWrite(billBulkOps, { session });
    }
    if (paymentBulkOps.length > 0) {
      await Payment.bulkWrite(paymentBulkOps, { session });
    }
  };

  if (providedSession) {
    await runRecalc(providedSession);
  } else {
    await runInTransaction(runRecalc, `customer:${customerId}`);
  }
};

/**
 * Removes all auto-generated migrated payment documents (PAY-MIG-*) from the database
 * and recalculates customer balances for all active customers based strictly on
 * user-recorded payment documents.
 */
export const cleanupMigratedPayments = async () => {
  try {
    const deleteResult = await Payment.deleteMany({
      $or: [
        { paymentNumber: /^PAY-MIG-/ },
        { receivedBy: 'System Migration' }
      ]
    });
    if (deleteResult.deletedCount > 0) {
      console.log(`[Cleanup] Removed ${deleteResult.deletedCount} auto-migrated payment records.`);
      const customers = await Customer.find({ isDeleted: false });
      for (const customer of customers) {
        await recalculateCustomerBalances(customer._id);
      }
      console.log('[Cleanup] Database cleanup & outstanding balance reconciliation complete.');
    } else {
      console.log('[Cleanup] No auto-migrated payment records found; skipping full reconciliation.');
    }
  } catch (err) {
    console.error('[Cleanup] Error during migrated payments cleanup:', err);
  }
};

export const migrateOldPayments = cleanupMigratedPayments;


