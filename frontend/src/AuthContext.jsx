import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import api from './api';

const AuthContext = createContext(null);

const IDLE_TIME_MS = 60 * 60 * 1000; // 60 minutes (1 hour)
const ACTIVITY_WRITE_THROTTLE_MS = 15 * 1000;

const parseSavedUser = () => {
  try {
    const savedUser = localStorage.getItem('user');
    if (!savedUser) return null;
    const parsed = JSON.parse(savedUser);
    return parsed && typeof parsed === 'object' && (parsed.id || parsed.username) ? parsed : null;
  } catch {
    return null;
  }
};

const clearStoredAuth = () => {
  localStorage.removeItem('token');
  localStorage.removeItem('user');
  localStorage.removeItem('lastActivity');
};

const isTransientError = (err) => {
  if (!err) return false;
  if (err.code === 'ECONNABORTED') return false; // Already waited the full request timeout
  if (!err.response) return true; // Network error / CORS preflight glitch while server wakes up
  const status = err.response.status;
  return status === 502 || status === 503 || status === 504;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const requestWithRetry = async (fn, retries = 2, baseDelayMs = 2000, onRetry) => {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < retries && isTransientError(err)) {
        if (onRetry) onRetry(attempt + 1, retries, err);
        await sleep(baseDelayMs * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
};

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(parseSavedUser);
  const authVersionRef = useRef(0);

  const [loading, setLoading] = useState(() => {
    const hasToken = !!localStorage.getItem('token');
    const savedUser = parseSavedUser();
    return hasToken && !savedUser;
  });

  useEffect(() => {
    let active = true;

    const bootstrap = async () => {
      const token = localStorage.getItem('token');
      if (!token) {
        if (active) setLoading(false);
        return;
      }

      const lastRaw = localStorage.getItem('lastActivity');
      const lastTs = lastRaw ? Number(lastRaw) : NaN;
      if (Number.isFinite(lastTs) && lastTs > 0 && Date.now() - lastTs > IDLE_TIME_MS) {
        authVersionRef.current += 1;
        clearStoredAuth();
        if (active) {
          setUser(null);
          setLoading(false);
        }
        return;
      }

      const version = authVersionRef.current;

      try {
        const res = await requestWithRetry(() => api.get('/auth/me'), 1, 1500);
        if (!active || authVersionRef.current !== version || localStorage.getItem('token') !== token) {
          return;
        }
        if (res?.data && typeof res.data === 'object') {
          localStorage.setItem('user', JSON.stringify(res.data));
          setUser(res.data);
        }
      } catch (err) {
        if (!active || authVersionRef.current !== version || localStorage.getItem('token') !== token) {
          return;
        }
        // Only log out if it is an authentication failure for this exact token
        if (err.response && (err.response.status === 401 || err.response.status === 403)) {
          clearStoredAuth();
          setUser(null);
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    bootstrap();
    return () => {
      active = false;
    };
  }, []);

  const logout = () => {
    authVersionRef.current += 1;
    clearStoredAuth();
    setUser(null);
  };

  useEffect(() => {
    const handleStorage = (event) => {
      if (event.key !== 'token' && event.key !== 'user') return;
      const token = localStorage.getItem('token');
      if (!token) {
        authVersionRef.current += 1;
        setUser(null);
      } else {
        const savedUser = parseSavedUser();
        if (savedUser) {
          authVersionRef.current += 1;
          setUser(savedUser);
        }
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  useEffect(() => {
    if (!user) return;

    let timeoutId;
    let lastWriteAt = 0;

    const handleAutoLogout = (notify = true) => {
      authVersionRef.current += 1;
      clearStoredAuth();
      setUser(null);
      if (notify) {
        alert('Your session has expired due to inactivity. Please log in again.');
      }
    };

    const scheduleLogout = (delayMs) => {
      if (timeoutId) clearTimeout(timeoutId);
      const safeDelay = Math.max(0, Math.min(delayMs, IDLE_TIME_MS));
      timeoutId = setTimeout(() => handleAutoLogout(true), safeDelay);
    };

    const resetTimer = (forceWrite = false) => {
      const now = Date.now();
      if (forceWrite || now - lastWriteAt >= ACTIVITY_WRITE_THROTTLE_MS) {
        localStorage.setItem('lastActivity', now.toString());
        lastWriteAt = now;
      }
      scheduleLogout(IDLE_TIME_MS);
    };

    // Check if session already expired since last activity
    const lastRaw = localStorage.getItem('lastActivity');
    const lastTs = lastRaw ? Number(lastRaw) : NaN;
    if (Number.isFinite(lastTs) && lastTs > 0) {
      const elapsed = Date.now() - lastTs;
      if (elapsed > IDLE_TIME_MS) {
        handleAutoLogout(false);
        return;
      }
      if (elapsed < 0) {
        resetTimer(true);
      } else {
        lastWriteAt = lastTs;
        scheduleLogout(IDLE_TIME_MS - elapsed);
      }
    } else {
      resetTimer(true);
    }

    const onActivity = () => resetTimer(false);
    const events = ['mousemove', 'keydown', 'click', 'scroll', 'touchstart'];
    events.forEach((event) => {
      window.addEventListener(event, onActivity, { passive: true });
    });

    return () => {
      if (timeoutId) clearTimeout(timeoutId);
      events.forEach((event) => {
        window.removeEventListener(event, onActivity);
      });
    };
  }, [user]);

  const login = async ({ username, password }, options = {}) => {
    const trimmedUsername = typeof username === 'string' ? username.trim() : '';
    const res = await requestWithRetry(
      () => api.post('/auth/login', { username: trimmedUsername, password }),
      2,
      2000,
      options.onRetry
    );
    const { token, user: loggedInUser } = res?.data || {};
    if (!token || !loggedInUser) {
      throw new Error('Invalid response from login server');
    }

    authVersionRef.current += 1;
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify(loggedInUser));
    localStorage.setItem('lastActivity', Date.now().toString());
    setUser(loggedInUser);
    setLoading(false);
  };

  const value = useMemo(
    () => ({
      user,
      loading,
      login,
      logout
    }),
    [user, loading]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
};

