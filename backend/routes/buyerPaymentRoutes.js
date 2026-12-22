import express from 'express';
import { createBuyerPayment, deleteBuyerPayment } from '../controllers/buyerPaymentController.js';
import { requireWriteAccess } from '../middleware/permissionMiddleware.js';

const router = express.Router();

router.post('/', requireWriteAccess, createBuyerPayment);
router.delete('/:id', requireWriteAccess, deleteBuyerPayment);

export default router;
