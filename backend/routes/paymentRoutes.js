import express from 'express';
import { createPayment, deletePayment } from '../controllers/paymentController.js';
import { requireWriteAccess } from '../middleware/permissionMiddleware.js';

const router = express.Router();

router.post('/', requireWriteAccess, createPayment);
router.delete('/:id', requireWriteAccess, deletePayment);

export default router;
