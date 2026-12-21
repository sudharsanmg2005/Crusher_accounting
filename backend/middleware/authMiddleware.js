import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import User from '../models/User.js';

// Verifies JWT and attaches `req.user`.
// Expected Authorization header: `Bearer <token>`
export const requireAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

  if (!token) {
    return res.status(401).json({ message: 'Unauthorized' });
  }

  if (!process.env.JWT_SECRET) {
    console.error('Auth error: JWT_SECRET is not configured');
    return res.status(500).json({ message: 'Server configuration error' });
  }

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }

  if (!payload?.userId || !mongoose.Types.ObjectId.isValid(payload.userId)) {
    return res.status(401).json({ message: 'Invalid token' });
  }

  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({ message: 'Database temporarily unavailable. Please try again.' });
  }

  try {
    const user = await User.findById(payload.userId);
    if (!user || user.isActive === false || user.isDeleted === true) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    req.user = {
      userId: user._id.toString(),
      username: user.username,
      name: user.name,
      role: user.role,
      accessLevel: user.accessLevel || 'full_access'
    };
    return next();
  } catch (err) {
    console.error('Auth middleware database error:', err);
    return res.status(503).json({ message: 'Service temporarily unavailable. Please try again.' });
  }
};

