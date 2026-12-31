import Customer from '../models/Customer.js';
import Bill from '../models/Bill.js';
import Payment from '../models/Payment.js';
import { normalizeVehicleNumber, validateVehicleNumber } from '../utils/vehicleNumber.js';
import { assertUniquePhone, normalizePhone } from '../utils/phone.js';
import { restoreCustomerRecord } from '../services/restoreService.js';
import { permanentlyDeleteCustomer as purgeCustomer } from '../services/purgeService.js';

export const getCustomers = async (req, res, next) => {
  try {
    const customers = await Customer.find({ isDeleted: false }).sort({ name: 1 });
    res.json(customers);
  } catch (err) {
    next(err);
  }
};

export const createCustomer = async (req, res, next) => {
  try {
    const { name, phone, address, vehicles = [] } = req.body;
    if (!name?.trim()) {
      return res.status(400).json({ message: 'Customer name is required' });
    }
    const normalizedPhone = await assertUniquePhone(Customer, phone);
    const mappedVehicles = vehicles.map((v) => ({ number: normalizeVehicleNumber(v.number || v) }));
    for (const v of mappedVehicles) {
      const vehicleError = validateVehicleNumber(v.number);
      if (vehicleError) {
        return res.status(400).json({ message: vehicleError });
      }
    }
    const customer = await Customer.create({
      name,
      phone: normalizedPhone,
      address,
      vehicles: mappedVehicles
    });
    res.status(201).json({
      ...customer.toObject(),
      auditDetails: `Created customer ${customer.name}`
    });
  } catch (err) {
    if (err.statusCode) res.status(err.statusCode);
    next(err);
  }
};

export const updateCustomer = async (req, res, next) => {
  try {
    const { name, phone, address, vehicles } = req.body;
    const customer = await Customer.findById(req.params.id);
    if (!customer || customer.isDeleted) {
      res.status(404);
      throw new Error('Customer not found');
    }

    if (name) customer.name = name;
    if (phone !== undefined) {
      customer.phone = await assertUniquePhone(Customer, phone, customer._id);
    }
    if (address !== undefined) customer.address = address;
    if (Array.isArray(vehicles)) {
      customer.vehicles = vehicles.map((v) => {
        const number = normalizeVehicleNumber(v.number);
        const vehicleError = validateVehicleNumber(number);
        if (vehicleError) {
          const err = new Error(vehicleError);
          err.statusCode = 400;
          throw err;
        }
        return {
          _id: v._id,
          number,
          addedAt: v.addedAt || new Date()
        };
      });
    }

    const updated = await customer.save();
    res.json({
      ...updated.toObject(),
      auditDetails: `Edited customer ${updated.name}`
    });
  } catch (err) {
    if (err.statusCode) res.status(err.statusCode);
    next(err);
  }
};

export const addCustomerVehicle = async (req, res, next) => {
  try {
    const { number } = req.body;
    if (!number || !String(number).trim()) {
      return res.status(400).json({ message: 'Vehicle number is required' });
    }

    const customer = await Customer.findById(req.params.id);
    if (!customer || customer.isDeleted) {
      return res.status(404).json({ message: 'Customer not found' });
    }

    const normalized = normalizeVehicleNumber(number);
    const vehicleError = validateVehicleNumber(normalized);
    if (vehicleError) {
      return res.status(400).json({ message: vehicleError });
    }
    const exists = customer.vehicles.some((v) => normalizeVehicleNumber(v.number) === normalized);
    if (!exists) {
      customer.vehicles.push({ number: normalized });
      await customer.save();
    }

    res.json({
      ...customer.toObject(),
      auditDetails: `Added vehicle ${normalized} to customer ${customer.name}`
    });
  } catch (err) {
    next(err);
  }
};

export const getCustomerHistory = async (req, res, next) => {
  try {
    const customerId = req.params.id;
    const customer = await Customer.findById(customerId);
    if (!customer || customer.isDeleted) {
      return res.status(404).json({ message: 'Customer not found' });
    }

    const { startDate, endDate } = req.query;
    const startBound = startDate ? new Date(`${startDate}T00:00:00+05:30`).getTime() : -Infinity;
    const endBound = endDate ? new Date(`${endDate}T23:59:59.999+05:30`).getTime() : Infinity;

    // Fetch all active bills and payments once as lean objects
    const [allBillsAsc, allPaymentsAsc] = await Promise.all([
      Bill.find({ customer: customerId, isDeleted: false }).sort({ date: 1, createdAt: 1 }).lean(),
      Payment.find({ customerId }).sort({ paymentDate: 1, createdAt: 1 }).lean()
    ]);

    const bills = [];
    const payments = [];
    let totalBillsAmount = 0;
    let totalBillsCount = 0;
    let lastBillDate = null;
    let totalPaymentsAmount = 0;
    let lastPaymentDate = null;
    let billsBeforeAmount = 0;
    let paymentsBeforeAmount = 0;
    let billsUpToEndAmount = 0;
    let paymentsUpToEndAmount = 0;
    let overallBilled = 0;
    let overallPaid = 0;

    for (const b of allBillsAsc) {
      const amt = Number(b.totalAmount || 0) + Number(b.passAmount || 0);
      const allocated = Number(b.allocatedAmount || 0);
      const t = new Date(b.date).getTime();
      overallBilled += amt;
      if (startDate && t < startBound) billsBeforeAmount += amt;
      if (t <= endBound) billsUpToEndAmount += amt;
      if (t >= startBound && t <= endBound) {
        bills.push({
          ...b,
          id: String(b._id),
          paidAmount: allocated,
          pendingAmount: Math.max(0, amt - allocated)
        });
        totalBillsAmount += amt;
        totalBillsCount++;
        if (!lastBillDate || t > new Date(lastBillDate).getTime()) {
          lastBillDate = b.date;
        }
      }
    }

    for (const p of allPaymentsAsc) {
      const amt = p.amount || 0;
      const t = new Date(p.paymentDate).getTime();
      overallPaid += amt;
      if (startDate && t < startBound) paymentsBeforeAmount += amt;
      if (t <= endBound) paymentsUpToEndAmount += amt;
      if (t >= startBound && t <= endBound) {
        payments.push(p);
        totalPaymentsAmount += amt;
        if (!lastPaymentDate || t > new Date(lastPaymentDate).getTime()) {
          lastPaymentDate = p.paymentDate;
        }
      }
    }

    // Match previous descending display order
    bills.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    payments.sort((a, b) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime());

    const previousOutstanding = startDate ? billsBeforeAmount - paymentsBeforeAmount : 0;
    const totalOutstandingAmount = startDate || endDate
      ? Math.max(0, billsUpToEndAmount - paymentsUpToEndAmount)
      : Math.max(0, overallBilled - overallPaid);

    const summary = {
      totalBillsAmount,
      totalPaidAmount: totalPaymentsAmount,
      previousOutstanding,
      totalOutstandingAmount,
      totalBillsCount,
      lastBillDate,
      lastPaymentDate,
      overallBilled,
      overallPaid,
      overallOutstanding: Math.max(0, overallBilled - overallPaid),
      advanceCredit: Math.max(0, overallPaid - overallBilled)
    };

    // Generate running ledger (always computed cumulatively)
    const ledgerEntries = [];
    for (const b of allBillsAsc) {
      ledgerEntries.push({
        date: b.date,
        type: 'Bill Created',
        reference: '—',
        debit: (b.totalAmount || 0) + (b.passAmount || 0),
        credit: 0,
        createdAt: b.createdAt
      });
    }
    for (const p of allPaymentsAsc) {
      ledgerEntries.push({
        date: p.paymentDate,
        type: 'Payment Received',
        reference: p.paymentNumber,
        debit: 0,
        credit: p.amount || 0,
        createdAt: p.createdAt
      });
    }

    ledgerEntries.sort((a, b) => {
      const dateA = new Date(a.date).getTime();
      const dateB = new Date(b.date).getTime();
      if (dateA !== dateB) return dateA - dateB;
      if (a.type !== b.type) return a.type === 'Bill Created' ? -1 : 1;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

    let runningBal = 0;
    let ledger = ledgerEntries.map((e) => {
      runningBal += e.debit - e.credit;
      return {
        date: e.date,
        transactionType: e.type,
        referenceNumber: e.reference,
        debit: e.debit,
        credit: e.credit,
        runningBalance: runningBal
      };
    });

    // Filter ledger if date filters are active
    if (startDate || endDate) {
      ledger = ledger.filter((item) => {
        const time = new Date(item.date).getTime();
        return time >= startBound && time <= endBound;
      });
    }

    res.json({
      customer,
      summary,
      bills,
      payments,
      ledger
    });
  } catch (err) {
    next(err);
  }
};

export const deleteCustomer = async (req, res, next) => {
  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      res.status(404);
      throw new Error('Customer not found');
    }
    customer.isDeleted = true;
    await customer.save();
    res.json({
      message: 'Customer deleted',
      auditDetails: `Deleted customer ${customer.name}`
    });
  } catch (err) {
    next(err);
  }
};

export const getArchivedCustomers = async (req, res, next) => {
  try {
    const customers = await Customer.find({ isDeleted: true }).sort({ updatedAt: -1 });
    res.json(customers);
  } catch (err) {
    next(err);
  }
};

export const restoreCustomer = async (req, res, next) => {
  try {
    const { action = 'restore' } = req.body || {};
    const result = await restoreCustomerRecord(req.params.id, action);
    const statusCode = result.conflict ? 409 : 200;
    res.status(statusCode).json(result);
  } catch (err) {
    if (err.statusCode) res.status(err.statusCode);
    next(err);
  }
};

export const permanentDeleteCustomer = async (req, res, next) => {
  try {
    const result = await purgeCustomer(req.params.id);
    res.json(result);
  } catch (err) {
    if (err.statusCode) res.status(err.statusCode);
    next(err);
  }
};
