import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api';
import { useAuth } from '../AuthContext';

const getLoginErrorMessage = (err) => {
  const serverMessage = err?.response?.data?.message;
  if (serverMessage) return serverMessage;
  if (err?.code === 'ECONNABORTED') {
    return 'Server is taking too long to respond (timeout). Please wait a moment and try again.';
  }
  if (!err?.response) {
    const code = err?.code ? ` (${err.code})` : '';
    return `Cannot reach the server${code}. Check your internet connection, VPN/ad-blocker, or whether the backend is running.`;
  }
  if (err.response.status >= 502 && err.response.status <= 504) {
    return `Server is starting up or temporarily unavailable (HTTP ${err.response.status}). Please wait a few seconds and try again.`;
  }
  return `Login failed (HTTP ${err.response.status})`;
};

const Login = () => {
  const navigate = useNavigate();
  const { login, user } = useAuth();

  useEffect(() => {
    if (user) {
      navigate('/dashboard', { replace: true });
    }
  }, [user, navigate]);

  const [form, setForm] = useState({ username: '', password: '' });
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    // Pre-warm the API server while the user enters credentials
    const slowTimer = setTimeout(() => {
      if (active) setStatusMessage('Server is waking up, please wait a moment...');
    }, 2500);

    api.get('/health')
      .then(() => {
        if (active) setStatusMessage('');
      })
      .catch(() => {
        // Ignore wake-up errors; submit will report real errors
      })
      .finally(() => {
        clearTimeout(slowTimer);
      });

    return () => {
      active = false;
      clearTimeout(slowTimer);
    };
  }, []);

  const onChange = (e) => {
    if (error) setError('');
    setForm((prev) => ({ ...prev, [e.target.name]: e.target.value }));
  };

  const onSubmit = async (e) => {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    setStatusMessage('');

    try {
      await login(
        {
          username: form.username.trim(),
          password: form.password
        },
        {
          onRetry: (attempt, total, err) => {
            const reason = err?.response?.status
              ? `HTTP ${err.response.status}`
              : (err?.code || 'network error');
            setStatusMessage(`Connection issue (${reason}) — retrying (${attempt}/${total})...`);
          }
        }
      );
      // Navigation is handled by the useEffect hook when the user state updates
    } catch (err) {
      setStatusMessage('');
      setError(getLoginErrorMessage(err));
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-2xl shadow p-6 border border-slate-200">
        <h1 className="text-2xl font-bold text-slate-800 mb-2">Admin Login</h1>
        <p className="text-slate-500 text-sm mb-6">Only admins can access this dashboard.</p>

        <form onSubmit={onSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Username</label>
            <input
              type="text"
              name="username"
              required
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={form.username}
              onChange={onChange}
              className="w-full border border-slate-300 rounded-lg p-2.5 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition"
              placeholder="admin username"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Password</label>
            <input
              type="password"
              name="password"
              required
              autoComplete="current-password"
              value={form.password}
              onChange={onChange}
              className="w-full border border-slate-300 rounded-lg p-2.5 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition"
              placeholder="••••••••"
            />
          </div>

          {statusMessage && !error && (
            <div className="text-sm text-blue-700 bg-blue-50 border border-blue-200 p-3 rounded-lg">
              {statusMessage}
            </div>
          )}

          {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 p-3 rounded-lg">{error}</div>}

          <button
            type="submit"
            disabled={submitting}
            className="w-full bg-blue-600 text-white rounded-lg font-semibold py-2.5 hover:bg-blue-700 transition shadow-md disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting ? 'Logging in...' : 'Login'}
          </button>

          <div className="text-xs text-slate-500 mt-2">
            Only admins can access this dashboard.
          </div>
        </form>
      </div>
    </div>
  );
};

export default Login;

