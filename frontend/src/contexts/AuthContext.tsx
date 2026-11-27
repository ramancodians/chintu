import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AUTH_TOKEN_KEY, AUTH_USER_KEY, UNAUTHORIZED_EVENT } from '../lib/chintu-core';
import { authApi } from '../api/auth';
import type { AuthUser } from '../api/auth';

function readStoredToken(): string | null {
  return localStorage.getItem(AUTH_TOKEN_KEY);
}

function readStoredUser(): AuthUser | null {
  const raw = localStorage.getItem(AUTH_USER_KEY);
  if (!raw) return null;

  try {
    return JSON.parse(raw) as AuthUser;
  } catch {
    localStorage.removeItem(AUTH_USER_KEY);
    return null;
  }
}

function persistSession(token: string, user: AuthUser) {
  localStorage.setItem(AUTH_TOKEN_KEY, token);
  localStorage.setItem(AUTH_USER_KEY, JSON.stringify(user));
}

function clearStoredSession() {
  localStorage.removeItem(AUTH_TOKEN_KEY);
  localStorage.removeItem(AUTH_USER_KEY);
}

function isAuthError(status?: number): boolean {
  return status === 401 || status === 403;
}

interface AuthContextValue {
  user: AuthUser | null;
  token: string | null;
  isLoading: boolean;
  login: (token: string, user: AuthUser) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(readStoredUser);
  const [token, setToken] = useState<string | null>(readStoredToken);
  const [isLoading, setIsLoading] = useState<boolean>(() => !!readStoredToken());
  const lastValidatedTokenRef = useRef<string | null>(null);

  // Validate a restored (or newly synced) token against /api/auth/me once per token.
  useEffect(() => {
    if (!token) {
      setUser(null);
      setIsLoading(false);
      lastValidatedTokenRef.current = null;
      return;
    }

    if (lastValidatedTokenRef.current === token) {
      // A validation for this token is already done or in flight (StrictMode re-runs effects).
      // Only stop loading when a user is known; otherwise the in-flight /me call's `finally` does it,
      // so deep links don't briefly look signed-out and bounce through /login.
      if (user) setIsLoading(false);
      return;
    }

    lastValidatedTokenRef.current = token;
    if (!user) setIsLoading(true);

    authApi
      .me()
      .then(({ user: freshUser }) => {
        setUser(freshUser);
        persistSession(token, freshUser);
      })
      .catch((err: any) => {
        const status = err?.response?.status;
        if (!isAuthError(status)) return;
        clearStoredSession();
        setUser(null);
        setToken(null);
      })
      .finally(() => setIsLoading(false));
  }, [token]);

  // Keep tabs in sync, and drop the session when any API call returns 401.
  useEffect(() => {
    const syncFromStorage = () => {
      setToken(readStoredToken());
      setUser(readStoredUser());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== AUTH_TOKEN_KEY && event.key !== AUTH_USER_KEY) return;
      syncFromStorage();
    };

    window.addEventListener('storage', onStorage);
    window.addEventListener(UNAUTHORIZED_EVENT, syncFromStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(UNAUTHORIZED_EVENT, syncFromStorage);
    };
  }, []);

  const login = (newToken: string, newUser: AuthUser) => {
    persistSession(newToken, newUser);
    lastValidatedTokenRef.current = null;
    setToken(newToken);
    setUser(newUser);
    setIsLoading(false);
  };

  const logout = () => {
    clearStoredSession();
    setToken(null);
    setUser(null);
    lastValidatedTokenRef.current = null;
    setIsLoading(false);
  };

  return (
    <AuthContext.Provider value={{ user, token, isLoading, login, logout }}>{children}</AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
