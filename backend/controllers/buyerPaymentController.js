import { recordBuyerPayment, recalculateBuyerBalances, runInTransaction } from '../services/buyerPaymentService.js';
import BuyerPayment from '../models/BuyerPayment.js';
import Expense from '../models/Expense.js';

export const createBuyerPayment = async (req, res, next) => {
  try {
    const { buyerId, amount, notes, paidBy } = req.body;

    if (!buyerId) {
      return res.status(400).json({ message: 'buyerId is required' });
    }

    const payment = await recordBuyerPayment({
      buyerId,
      amount,
      notes,
      paidBy: paidBy || req.user?.name || ''
    });

    res.status(201).json({
      payment,
      auditDetails: `Recorded buyer payment of ${amount} for buyer ${buyerId}`
    });
  } catch (err) {
    next(err);
  }
};

export const deleteBuyerPayment = async (req, res, next) => {
  try {
    const { id } = req.params;

    const initialPayment = await BuyerPayment.findById(id);
    if (!initialPayment) {
      return res.status(404).json({ message: 'Buyer payment not found' });
    }

    const buyerId = initialPayment.buyerId;

    await runInTransaction(async (session) => {
      const payment = await BuyerPayment.findById(id).session(session);
      if (!payment) {
        const err = new Error('Buyer payment not found');
        err.statusCode = 404;
        throw err;
      }

      // Soft delete Expense
      if (payment.expenseId) {
        const expense = await Expense.findById(payment.expenseId).session(session);
        if (expense) {
          expense.isDeleted = true;
          await expense.save({ session });
        }
      }

      await BuyerPayment.deleteOne({ _id: id }).session(session);

      await recalculateBuyerBalances(buyerId, session);
    }, buyerId ? `buyer:${buyerId}` : null);

    res.json({
      message: 'Buyer payment deleted successfully',
      auditDetails: `Deleted buyer payment ${initialPayment.paymentNumber} for buyer ${buyerId} of amount ${initialPayment.amount}`
    });
  } catch (err) {
    if (err.statusCode) res.status(err.statusCode);
    next(err);
  }
};
