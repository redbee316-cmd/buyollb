import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Landmark,
  Loader2,
  Lock,
  ShieldAlert,
  Store,
  User,
  X,
} from 'lucide-react';
import { ApiError, type AuthConfig, api } from '../api/client';
import type { AppState, Role } from '../types/buyoll';
import { PasswordInput } from './PasswordInput';

export type AuthModalMode =
  | 'member-register'
  | 'member-login'
  | 'merchant'
  | 'merchant-register'
  | 'lender'
  | 'lender-register'
  | 'admin';

interface LoginViewProps {
  initialMode?: AuthModalMode;
  onAuthenticated: (state: AppState) => void;
  onToast: (msg: string) => void;
  onClose?: () => void;
}

type AccountRole = Exclude<Role, 'admin'>;

const DEMO_CREDS: Record<AccountRole, { username: string; password: string }> = {
  member: { username: 'amina', password: 'amina!2026' },
  merchant: { username: 'bettyshop', password: 'betty!2026' },
  lender: { username: 'mwangicredit', password: 'mwangi!2026' },
};

const ROLE_META: Record<
  AccountRole,
  {
    label: string;
    description: string;
    signupCta: string;
    Icon: React.ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  }
> = {
  member: {
    label: 'Member',
    description: 'Join groups and pay daily.',
    signupCta: 'Create member account',
    Icon: User,
  },
  merchant: {
    label: 'Merchant',
    description: 'Sell products and manage group orders.',
    signupCta: 'Create merchant account',
    Icon: Store,
  },
  lender: {
    label: 'Lender',
    description: 'Fund approved group loans.',
    signupCta: 'Create lender account',
    Icon: Landmark,
  },
};

const DEFAULT_AUTH_CONFIG: AuthConfig = {
  minUsernameLength: 3,
  maxUsernameLength: 40,
  minPasswordLength: 4,
  usernamePattern: '^[a-zA-Z0-9._-]+$',
  usernameRuleText: 'Choose something unique. Letters, numbers and . _ - only',
  enableDemoFill: true,
};

function evaluatePasswordStrength(
  password: string,
  minLen: number
): { level: 'weak' | 'fair' | 'strong'; label: string; score: number } {
  if (!password || password.length < minLen) {
    return { level: 'weak', label: 'Weak', score: 1 };
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumber = /\d/.test(password);
  const hasSymbolOrMixedCase = /[^a-zA-Z0-9]/.test(password) || (/[a-z]/.test(password) && /[A-Z]/.test(password));
  if (password.length >= 8 && hasLetter && hasNumber && hasSymbolOrMixedCase) {
    return { level: 'strong', label: 'Strong', score: 3 };
  }
  if (password.length >= 6 && ((hasLetter && hasNumber) || hasSymbolOrMixedCase)) {
    return { level: 'fair', label: 'Fair', score: 2 };
  }
  return { level: 'weak', label: 'Weak', score: 1 };
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  const selectors = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(', ');
  return Array.from(container.querySelectorAll<HTMLElement>(selectors)).filter(
    (el) => !el.hasAttribute('disabled') && el.offsetParent !== null
  );
}

export const LoginView: React.FC<LoginViewProps> = ({
  initialMode = 'member-register',
  onAuthenticated,
  onToast,
  onClose,
}) => {
  const titleId = useId();
  const resetTitleId = useId();

  const cardRef = useRef<HTMLDivElement | null>(null);
  const resetCardRef = useRef<HTMLDivElement | null>(null);
  const usernameInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const repeatPasswordInputRef = useRef<HTMLInputElement | null>(null);
  const adminPasswordInputRef = useRef<HTMLInputElement | null>(null);
  const resetPasswordInputRef = useRef<HTMLInputElement | null>(null);
  const resetRepeatInputRef = useRef<HTMLInputElement | null>(null);
  const roleButtonRefs = useRef<Record<AccountRole, HTMLButtonElement | null>>({
    member: null,
    merchant: null,
    lender: null,
  });
  const modeButtonRefs = useRef<Record<'login' | 'signup', HTMLButtonElement | null>>({
    login: null,
    signup: null,
  });

  const [authConfig, setAuthConfig] = useState<AuthConfig>(DEFAULT_AUTH_CONFIG);
  const [roleTab, setRoleTab] = useState<AccountRole>('member');
  const [authAction, setAuthAction] = useState<'login' | 'signup' | 'forgot'>('signup');

  // Shared username across Log in <-> Sign up for the active role so switching never wipes what they typed
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [repeatPassword, setRepeatPassword] = useState('');

  // Inline validation & feedback
  const [fieldErrors, setFieldErrors] = useState<{
    username?: string;
    password?: string;
    repeatPassword?: string;
  }>({});
  const [bannerError, setBannerError] = useState<{
    message: string;
    canRetry?: boolean;
    code?: string;
  } | null>(null);
  const [failedLoginCount, setFailedLoginCount] = useState(0);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [repeatTouched, setRepeatTouched] = useState(false);
  const [usernameStatus, setUsernameStatus] = useState<{
    state: 'idle' | 'checking' | 'available' | 'taken';
    message?: string;
  }>({ state: 'idle' });

  // Forgot Password flow state
  const [forgotUsername, setForgotUsername] = useState('');
  const [resetModal, setResetModal] = useState<{
    resetToken: string;
    username: string;
    role: AccountRole;
  } | null>(null);
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetRepeatPassword, setResetRepeatPassword] = useState('');
  const [resetCompleted, setResetCompleted] = useState(false);

  // Admin modal state
  const [adminView, setAdminView] = useState<null | 'adminLogin' | 'adminClaim'>(null);
  const [adminPass, setAdminPass] = useState('');

  // Submission & idempotency
  const [busy, setBusy] = useState(false);
  const [submitSuccess, setSubmitSuccess] = useState(false);
  const signupIdemKeyRef = useRef<{ signature: string; key: string } | null>(null);
  const lastRetryFnRef = useRef<(() => Promise<void>) | null>(null);

  // Fetch public auth rules & demo flag on mount
  useEffect(() => {
    let active = true;
    api
      .authConfig()
      .then((cfg) => {
        if (active && cfg) setAuthConfig(cfg);
      })
      .catch(() => {
        // Keep safe defaults if config endpoint is temporarily unreachable
      });
    return () => {
      active = false;
    };
  }, []);

  // Body scroll lock & focus restoration on unmount
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusTimer = window.setTimeout(() => {
      usernameInputRef.current?.focus();
    }, 30);

    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = prevOverflow;
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  const clearErrors = useCallback(() => {
    setFieldErrors({});
    setBannerError(null);
  }, []);

  const openAdminPrompt = useCallback(async () => {
    setBusy(true);
    clearErrors();
    try {
      const { configured } = await api.adminStatus();
      setAdminPass('');
      setAdminView(configured ? 'adminLogin' : 'adminClaim');
      window.setTimeout(() => adminPasswordInputRef.current?.focus(), 30);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not check admin status.';
      setBannerError({
        message,
        canRetry: err instanceof ApiError && Boolean(err.isNetworkError),
      });
    } finally {
      setBusy(false);
    }
  }, [clearErrors]);

  // Sync mode when modal opens or initialMode changes
  useEffect(() => {
    setUsername('');
    setPassword('');
    setRepeatPassword('');
    setForgotUsername('');
    setResetModal(null);
    setResetNewPassword('');
    setResetRepeatPassword('');
    setResetCompleted(false);
    setFieldErrors({});
    setBannerError(null);
    setFailedLoginCount(0);
    setRepeatTouched(false);
    setSubmitSuccess(false);
    setUsernameStatus({ state: 'idle' });
    signupIdemKeyRef.current = null;

    if (initialMode === 'admin') {
      void openAdminPrompt();
    } else if (initialMode === 'merchant') {
      setRoleTab('merchant');
      setAuthAction('login');
      setAdminView(null);
    } else if (initialMode === 'merchant-register') {
      setRoleTab('merchant');
      setAuthAction('signup');
      setAdminView(null);
    } else if (initialMode === 'lender') {
      setRoleTab('lender');
      setAuthAction('login');
      setAdminView(null);
    } else if (initialMode === 'lender-register') {
      setRoleTab('lender');
      setAuthAction('signup');
      setAdminView(null);
    } else {
      setRoleTab('member');
      setAuthAction(initialMode === 'member-login' ? 'login' : 'signup');
      setAdminView(null);
    }
  }, [initialMode, openAdminPrompt]);

  // Esc key & Tab focus trap inside active modal
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (resetModal) {
          setResetModal(null);
          setResetNewPassword('');
          setResetRepeatPassword('');
          setResetCompleted(false);
        } else if (adminView) {
          setAdminView(null);
          clearErrors();
        } else {
          onClose?.();
        }
        return;
      }

      if (e.key === 'Tab') {
        const activeContainer = resetModal ? resetCardRef.current : cardRef.current;
        const focusables = getFocusableElements(activeContainer);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !activeContainer?.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !activeContainer?.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [resetModal, adminView, onClose, clearErrors]);

  // Live debounced username availability check during Sign up
  useEffect(() => {
    if (authAction !== 'signup' || adminView) {
      setUsernameStatus({ state: 'idle' });
      return;
    }
    const clean = username.trim();
    if (!clean) {
      setUsernameStatus({ state: 'idle' });
      return;
    }
    if (clean.length < authConfig.minUsernameLength) {
      setUsernameStatus({ state: 'idle' });
      return;
    }
    let patternOk = true;
    try {
      patternOk = new RegExp(authConfig.usernamePattern).test(clean);
    } catch {
      patternOk = /^[a-zA-Z0-9._-]+$/.test(clean);
    }
    if (!patternOk || !/[a-zA-Z0-9]/.test(clean)) {
      setUsernameStatus({
        state: 'taken',
        message: 'Letters, numbers and . _ - only.',
      });
      return;
    }

    let cancelled = false;
    setUsernameStatus({ state: 'checking' });
    const timer = window.setTimeout(() => {
      api
        .checkUsername(clean, roleTab)
        .then((res) => {
          if (cancelled) return;
          if (res.available) {
            setUsernameStatus({ state: 'available', message: 'Username is available.' });
          } else {
            setUsernameStatus({
              state: 'taken',
              message: res.reason || 'This username is unavailable.',
            });
          }
        })
        .catch(() => {
          if (!cancelled) setUsernameStatus({ state: 'idle' });
        });
    }, 350);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [username, authAction, roleTab, adminView, authConfig]);

  const handleRoleSwitch = (nextRole: AccountRole) => {
    if (nextRole === roleTab) return;
    setRoleTab(nextRole);
    // Clear sensitive passwords when switching roles; keep username only if switching login<->signup within same role
    setUsername('');
    setPassword('');
    setRepeatPassword('');
    setForgotUsername('');
    setResetModal(null);
    setResetNewPassword('');
    setResetRepeatPassword('');
    setResetCompleted(false);
    setFieldErrors({});
    setBannerError(null);
    setFailedLoginCount(0);
    setRepeatTouched(false);
    setUsernameStatus({ state: 'idle' });
    signupIdemKeyRef.current = null;
    if (authAction === 'forgot') {
      setAuthAction('login');
    }
  };

  const handleActionSwitch = (nextAction: 'login' | 'signup') => {
    if (nextAction === authAction) return;
    setAuthAction(nextAction);
    setFieldErrors({});
    setBannerError(null);
    setRepeatTouched(false);
    // Keep typed username across Log in <-> Sign up for convenience; clear repeat password when going back to login
    if (nextAction === 'login') {
      setRepeatPassword('');
    }
  };

  const focusFirstError = (errors: { username?: string; password?: string; repeatPassword?: string }) => {
    window.setTimeout(() => {
      if (errors.username) {
        usernameInputRef.current?.focus();
      } else if (errors.password) {
        passwordInputRef.current?.focus();
      } else if (errors.repeatPassword) {
        repeatPasswordInputRef.current?.focus();
      }
    }, 10);
  };

  const completeAuthTransition = (nextState: AppState, toastText?: string) => {
    setSubmitSuccess(true);
    window.setTimeout(() => {
      if (toastText) onToast(toastText);
      onAuthenticated(nextState);
    }, 220);
  };

  const handleLogin = async () => {
    if (busy || submitSuccess) return;
    clearErrors();

    const cleanUser = username.trim();
    const errs: { username?: string; password?: string } = {};
    if (!cleanUser) errs.username = 'Enter your username.';
    if (!password) errs.password = 'Enter your password.';
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      focusFirstError(errs);
      return;
    }

    lastRetryFnRef.current = handleLogin;
    setBusy(true);
    try {
      const nextState = await api.login(cleanUser, password, roleTab);
      setFailedLoginCount(0);
      completeAuthTransition(nextState);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.fields && Object.keys(err.fields).length > 0) {
          setFieldErrors(err.fields);
          focusFirstError(err.fields);
        }
        if (err.status === 401) {
          setFailedLoginCount((c) => c + 1);
        }
        setBannerError({
          message: err.message,
          canRetry: Boolean(err.isNetworkError || err.isTimeout),
          code: err.code,
        });
      } else {
        setBannerError({
          message: err instanceof Error ? err.message : 'Unable to log in right now.',
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSignUp = async () => {
    if (busy || submitSuccess) return;
    clearErrors();

    const cleanUser = username.trim();
    const errs: { username?: string; password?: string; repeatPassword?: string } = {};
    let patternOk = true;
    try {
      patternOk = new RegExp(authConfig.usernamePattern).test(cleanUser);
    } catch {
      patternOk = /^[a-zA-Z0-9._-]+$/.test(cleanUser);
    }

    if (cleanUser.length < authConfig.minUsernameLength) {
      errs.username = `Username must be at least ${authConfig.minUsernameLength} characters.`;
    } else if (!patternOk || !/[a-zA-Z0-9]/.test(cleanUser)) {
      errs.username = 'Use letters, numbers, and . _ - only.';
    }

    if (password.length < authConfig.minPasswordLength) {
      errs.password = `Create a password of at least ${authConfig.minPasswordLength} characters.`;
    }

    if (!repeatPassword) {
      errs.repeatPassword = 'Repeat your password to confirm.';
    } else if (password !== repeatPassword) {
      errs.repeatPassword = 'Passwords do not match.';
    }

    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      focusFirstError(errs);
      return;
    }

    const signature = `${roleTab}:${cleanUser.toLowerCase()}:${password.length}`;
    if (!signupIdemKeyRef.current || signupIdemKeyRef.current.signature !== signature) {
      const key =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      signupIdemKeyRef.current = { signature, key };
    }

    lastRetryFnRef.current = handleSignUp;
    setBusy(true);
    try {
      const nextState = await api.register(
        cleanUser,
        password,
        repeatPassword,
        roleTab,
        signupIdemKeyRef.current.key
      );
      completeAuthTransition(nextState, `${ROLE_META[roleTab].label} account created!`);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.fields && Object.keys(err.fields).length > 0) {
          setFieldErrors(err.fields);
          focusFirstError(err.fields);
        }
        setBannerError({
          message: err.message,
          canRetry: Boolean(err.isNetworkError || err.isTimeout),
          code: err.code,
        });
      } else {
        setBannerError({
          message: err instanceof Error ? err.message : 'Unable to create account right now.',
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleStartForgotPassword = () => {
    clearErrors();
    setForgotUsername(username.trim());
    setResetModal(null);
    setResetNewPassword('');
    setResetRepeatPassword('');
    setResetCompleted(false);
    setAuthAction('forgot');
  };

  const handleVerifyForgotUsername = async () => {
    if (busy) return;
    clearErrors();
    const cleanUser = forgotUsername.trim();
    if (!cleanUser) {
      setFieldErrors({ username: 'Enter your username to reset your password.' });
      return;
    }
    setBusy(true);
    try {
      const res = await api.verifyForgotPassword(cleanUser, roleTab);
      setResetNewPassword('');
      setResetRepeatPassword('');
      setResetCompleted(false);
      setResetModal({
        resetToken: res.resetToken,
        username: res.username,
        role: res.role,
      });
      window.setTimeout(() => resetPasswordInputRef.current?.focus(), 30);
    } catch (err) {
      if (err instanceof ApiError && err.fields?.username) {
        setFieldErrors({ username: err.fields.username });
      }
      setBannerError({
        message: err instanceof Error ? err.message : 'Could not verify username.',
        canRetry: err instanceof ApiError && Boolean(err.isNetworkError || err.isTimeout),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveResetPassword = async () => {
    if (!resetModal || busy) return;
    clearErrors();

    const errs: { password?: string; repeatPassword?: string } = {};
    if (resetNewPassword.length < authConfig.minPasswordLength) {
      errs.password = `Create a new password (at least ${authConfig.minPasswordLength} characters).`;
    }
    if (resetNewPassword !== resetRepeatPassword) {
      errs.repeatPassword = 'Passwords do not match.';
    }
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      if (errs.password) resetPasswordInputRef.current?.focus();
      else resetRepeatInputRef.current?.focus();
      return;
    }

    setBusy(true);
    try {
      const res = await api.resetForgotPassword(
        resetModal.resetToken,
        resetNewPassword,
        resetRepeatPassword
      );
      setResetCompleted(true);
      setUsername(res.username);
      setPassword('');
      setAuthAction('login');
      onToast('Password updated! Your new password is active.');
    } catch (err) {
      if (err instanceof ApiError && err.fields) {
        setFieldErrors(err.fields);
      }
      setBannerError({
        message: err instanceof Error ? err.message : 'Could not reset password.',
      });
    } finally {
      setBusy(false);
    }
  };

  const closeResetModal = () => {
    setResetModal(null);
    setResetNewPassword('');
    setResetRepeatPassword('');
    setResetCompleted(false);
    clearErrors();
  };

  const handleAdminSubmit = async () => {
    if (busy || submitSuccess) return;
    clearErrors();
    if (adminPass.length < authConfig.minPasswordLength) {
      setFieldErrors({
        password: `Enter admin password (at least ${authConfig.minPasswordLength} characters).`,
      });
      adminPasswordInputRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const nextState =
        adminView === 'adminClaim'
          ? await api.adminClaim(adminPass)
          : await api.adminLogin(adminPass);
      setAdminView(null);
      onAuthenticated(nextState);
    } catch (err) {
      if (err instanceof ApiError && err.fields?.password) {
        setFieldErrors({ password: err.fields.password });
      }
      setBannerError({
        message: err instanceof Error ? err.message : 'Admin sign-in failed.',
        canRetry: err instanceof ApiError && Boolean(err.isNetworkError || err.isTimeout),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleOpenLegalTopic = (topic: 'terms' | 'privacy') => {
    window.dispatchEvent(new CustomEvent('buyoll:open-legal', { detail: topic }));
  };

  const handleRoleKeyDown = (e: React.KeyboardEvent, current: AccountRole) => {
    const order: AccountRole[] = ['member', 'merchant', 'lender'];
    const idx = order.indexOf(current);
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = order[(idx + 1) % order.length];
      handleRoleSwitch(next);
      roleButtonRefs.current[next]?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const prev = order[(idx - 1 + order.length) % order.length];
      handleRoleSwitch(prev);
      roleButtonRefs.current[prev]?.focus();
    }
  };

  const handleModeKeyDown = (e: React.KeyboardEvent, current: 'login' | 'signup') => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = current === 'login' ? 'signup' : 'login';
      handleActionSwitch(next);
      modeButtonRefs.current[next]?.focus();
    }
  };

  // Admin Login / Initial Admin Setup view inside the same clean card shell
  if (adminView) {
    return (
      <div
        ref={cardRef}
        className="auth-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="auth-header">
          <div className="auth-brand">
            <img
              src={`${import.meta.env.BASE_URL}assets/aistudio/Buyoll_Shopping_Cart_Logo_23c2cc30.png`}
              alt="Buyoll"
              className="auth-brand-logo"
            />
            <h2 id={titleId} className="auth-title">
              {adminView === 'adminClaim' ? 'Set Admin Password' : 'Admin Sign In'}
            </h2>
          </div>
          {onClose && (
            <button
              type="button"
              className="auth-close"
              aria-label="Close account dialog"
              onClick={onClose}
            >
              <X size={20} aria-hidden />
            </button>
          )}
        </div>

        <div className="auth-body">
          <p className="auth-role-desc">
            {adminView === 'adminClaim'
              ? 'First-time setup: choose a unique admin password to protect the Admin dashboard.'
              : 'Private platform dashboard — enter the admin password to continue.'}
          </p>

          {bannerError && (
            <div className="auth-banner error" role="alert" aria-live="polite">
              <span>{bannerError.message}</span>
            </div>
          )}

          <form
            className="auth-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void handleAdminSubmit();
            }}
          >
            <div className="auth-field-group">
              <div className="auth-label-row">
                <label htmlFor="buyoll-admin-pw" className="auth-label">
                  Admin password
                </label>
                {capsLockOn && (
                  <span className="auth-caps-badge">
                    <ShieldAlert size={12} aria-hidden /> Caps Lock is on
                  </span>
                )}
              </div>
              <PasswordInput
                ref={adminPasswordInputRef}
                id="buyoll-admin-pw"
                placeholder="Enter admin password"
                value={adminPass}
                onChange={(e) => {
                  setAdminPass(e.target.value);
                  if (fieldErrors.password) setFieldErrors({});
                }}
                onCapsLockChange={setCapsLockOn}
                autoComplete="current-password"
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={fieldErrors.password ? 'buyoll-admin-pw-err' : undefined}
              />
              {fieldErrors.password && (
                <p id="buyoll-admin-pw-err" className="auth-field-error">
                  {fieldErrors.password}
                </p>
              )}
            </div>

            <button type="submit" className="auth-submit" disabled={busy}>
              {busy ? (
                <>
                  <Loader2 size={18} className="auth-spin" aria-hidden />
                  <span>Verifying...</span>
                </>
              ) : adminView === 'adminClaim' ? (
                'Set Admin Password & Enter →'
              ) : (
                'Enter Admin Dashboard →'
              )}
            </button>
          </form>

          <div className="auth-footer">
            <button
              type="button"
              className="auth-link-btn"
              onClick={() => {
                setAdminView(null);
                clearErrors();
              }}
            >
              ← Back to Account
            </button>
          </div>
        </div>
      </div>
    );
  }

  const currentRoleMeta = ROLE_META[roleTab];
  const demo = DEMO_CREDS[roleTab];
  const strength = evaluatePasswordStrength(password, authConfig.minPasswordLength);
  const showRepeatMatch =
    authAction === 'signup' && (repeatTouched || repeatPassword.length > 0) && password.length > 0;
  const passwordsMatch = password === repeatPassword && repeatPassword.length > 0;

  return (
    <div
      ref={cardRef}
      className="auth-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Header */}
      <div className="auth-header">
        <div className="auth-brand">
          <img
            src={`${import.meta.env.BASE_URL}assets/aistudio/Buyoll_Shopping_Cart_Logo_23c2cc30.png`}
            alt="Buyoll"
            className="auth-brand-logo"
          />
          <h2 id={titleId} className="auth-title">
            Welcome to Buyoll
          </h2>
        </div>
        {onClose && (
          <button
            type="button"
            className="auth-close"
            aria-label="Close account dialog"
            onClick={onClose}
          >
            <X size={20} aria-hidden />
          </button>
        )}
      </div>

      {/* Body */}
      <div className="auth-body">
        {/* Step 1: Role ("I am a") */}
        <div className="auth-step-block">
          <span className="auth-step-label">I am a</span>
          <div className="auth-role-seg" role="tablist" aria-label="Account type">
            {(['member', 'merchant', 'lender'] as const).map((r) => {
              const meta = ROLE_META[r];
              const Icon = meta.Icon;
              const isSelected = roleTab === r;
              return (
                <button
                  key={r}
                  ref={(el) => {
                    roleButtonRefs.current[r] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  tabIndex={isSelected ? 0 : -1}
                  className={`auth-role-btn ${isSelected ? 'active' : ''}`}
                  onClick={() => handleRoleSwitch(r)}
                  onKeyDown={(e) => handleRoleKeyDown(e, r)}
                >
                  <Icon size={15} aria-hidden />
                  <span>{meta.label}</span>
                </button>
              );
            })}
          </div>
          <p className="auth-role-desc">{currentRoleMeta.description}</p>
        </div>

        {/* Step 2: Log in or Sign up (hidden during Forgot Password sub-step) */}
        {authAction !== 'forgot' && (
          <div className="auth-mode-tabs" role="tablist" aria-label="Authentication mode">
            <button
              ref={(el) => {
                modeButtonRefs.current.login = el;
              }}
              type="button"
              role="tab"
              id="buyoll-tab-login"
              aria-selected={authAction === 'login'}
              tabIndex={authAction === 'login' ? 0 : -1}
              className={`auth-mode-tab ${authAction === 'login' ? 'active' : ''}`}
              onClick={() => handleActionSwitch('login')}
              onKeyDown={(e) => handleModeKeyDown(e, 'login')}
            >
              Log in
            </button>
            <button
              ref={(el) => {
                modeButtonRefs.current.signup = el;
              }}
              type="button"
              role="tab"
              id="buyoll-tab-signup"
              aria-selected={authAction === 'signup'}
              tabIndex={authAction === 'signup' ? 0 : -1}
              className={`auth-mode-tab ${authAction === 'signup' ? 'active' : ''}`}
              onClick={() => handleActionSwitch('signup')}
              onKeyDown={(e) => handleModeKeyDown(e, 'signup')}
            >
              Sign up
            </button>
          </div>
        )}

        {/* Error summary banner */}
        {bannerError && (
          <div className="auth-banner error" role="alert" aria-live="polite">
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden />
              <span>{bannerError.message}</span>
            </div>
            {bannerError.canRetry && lastRetryFnRef.current && (
              <button
                type="button"
                className="auth-retry-btn"
                onClick={() => void lastRetryFnRef.current?.()}
              >
                Retry
              </button>
            )}
          </div>
        )}

        {/* SIGN UP PANEL */}
        {authAction === 'signup' && (
          <form
            role="tabpanel"
            aria-labelledby="buyoll-tab-signup"
            className="auth-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void handleSignUp();
            }}
          >
            <div className="auth-field-group">
              <label htmlFor="buyoll-signup-username" className="auth-label">
                Username
              </label>
              <input
                ref={usernameInputRef}
                id="buyoll-signup-username"
                className="auth-input"
                type="text"
                placeholder={`e.g. amina_k`}
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  if (fieldErrors.username) {
                    setFieldErrors((prev) => ({ ...prev, username: undefined }));
                  }
                  if (bannerError) setBannerError(null);
                }}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                maxLength={authConfig.maxUsernameLength}
                aria-invalid={Boolean(fieldErrors.username || usernameStatus.state === 'taken')}
                aria-describedby="buyoll-signup-user-hint"
              />
              {fieldErrors.username ? (
                <p id="buyoll-signup-user-hint" className="auth-field-error">
                  {fieldErrors.username}
                </p>
              ) : usernameStatus.state === 'taken' ? (
                <p id="buyoll-signup-user-hint" className="auth-field-error">
                  {usernameStatus.message}
                </p>
              ) : usernameStatus.state === 'available' ? (
                <p id="buyoll-signup-user-hint" className="auth-field-ok">
                  {usernameStatus.message}
                </p>
              ) : usernameStatus.state === 'checking' ? (
                <p id="buyoll-signup-user-hint" className="auth-hint">
                  Checking availability...
                </p>
              ) : (
                <p id="buyoll-signup-user-hint" className="auth-hint">
                  {authConfig.usernameRuleText}
                </p>
              )}
            </div>

            <div className="auth-field-group">
              <div className="auth-label-row">
                <label htmlFor="buyoll-signup-password" className="auth-label">
                  Password
                </label>
                {capsLockOn && (
                  <span className="auth-caps-badge">
                    <ShieldAlert size={12} aria-hidden /> Caps Lock is on
                  </span>
                )}
              </div>
              <PasswordInput
                ref={passwordInputRef}
                id="buyoll-signup-password"
                placeholder={`At least ${authConfig.minPasswordLength} characters`}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) {
                    setFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }
                  if (bannerError) setBannerError(null);
                }}
                onCapsLockChange={setCapsLockOn}
                autoComplete="new-password"
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby="buyoll-signup-pw-hint"
              />
              {password.length > 0 && (
                <div className="auth-strength-wrap" aria-live="polite">
                  <div className="auth-strength-bars" aria-hidden="true">
                    <span className={`auth-strength-seg ${strength.score >= 1 ? strength.level : ''}`} />
                    <span className={`auth-strength-seg ${strength.score >= 2 ? strength.level : ''}`} />
                    <span className={`auth-strength-seg ${strength.score >= 3 ? strength.level : ''}`} />
                  </div>
                  <p className="auth-hint">Password strength: {strength.label}</p>
                </div>
              )}
              {fieldErrors.password ? (
                <p id="buyoll-signup-pw-hint" className="auth-field-error">
                  {fieldErrors.password}
                </p>
              ) : (
                <p id="buyoll-signup-pw-hint" className="auth-hint">
                  Minimum {authConfig.minPasswordLength} characters. Choose a unique password.
                </p>
              )}
            </div>

            <div className="auth-field-group">
              <label htmlFor="buyoll-signup-repeat" className="auth-label">
                Repeat password
              </label>
              <PasswordInput
                ref={repeatPasswordInputRef}
                id="buyoll-signup-repeat"
                placeholder="Re-enter your password"
                value={repeatPassword}
                onChange={(e) => {
                  setRepeatPassword(e.target.value);
                  if (fieldErrors.repeatPassword) {
                    setFieldErrors((prev) => ({ ...prev, repeatPassword: undefined }));
                  }
                }}
                onBlur={() => setRepeatTouched(true)}
                onCapsLockChange={setCapsLockOn}
                autoComplete="new-password"
                aria-invalid={Boolean(
                  fieldErrors.repeatPassword || (showRepeatMatch && !passwordsMatch && repeatPassword.length > 0)
                )}
                aria-describedby="buyoll-signup-repeat-hint"
              />
              {fieldErrors.repeatPassword ? (
                <p id="buyoll-signup-repeat-hint" className="auth-field-error">
                  {fieldErrors.repeatPassword}
                </p>
              ) : showRepeatMatch ? (
                passwordsMatch ? (
                  <p id="buyoll-signup-repeat-hint" className="auth-field-ok">
                    Passwords match
                  </p>
                ) : repeatPassword.length > 0 ? (
                  <p id="buyoll-signup-repeat-hint" className="auth-field-error">
                    Passwords do not match
                  </p>
                ) : null
              ) : null}
            </div>

            <button
              type="submit"
              className={`auth-submit ${submitSuccess ? 'done' : ''}`}
              disabled={busy || submitSuccess}
            >
              {submitSuccess ? (
                <>
                  <CheckCircle2 size={18} aria-hidden />
                  <span>Success!</span>
                </>
              ) : busy ? (
                <>
                  <Loader2 size={18} className="auth-spin" aria-hidden />
                  <span>Creating account...</span>
                </>
              ) : (
                <span>{currentRoleMeta.signupCta} →</span>
              )}
            </button>

            <p className="auth-legal-note">
              By signing up you agree to our{' '}
              <button
                type="button"
                className="auth-link-btn inline"
                onClick={() => handleOpenLegalTopic('terms')}
              >
                Terms
              </button>{' '}
              and{' '}
              <button
                type="button"
                className="auth-link-btn inline"
                onClick={() => handleOpenLegalTopic('privacy')}
              >
                Privacy Policy
              </button>
              .
            </p>
          </form>
        )}

        {/* LOG IN PANEL */}
        {authAction === 'login' && (
          <form
            role="tabpanel"
            aria-labelledby="buyoll-tab-login"
            className="auth-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void handleLogin();
            }}
          >
            <div className="auth-field-group">
              <label htmlFor="buyoll-login-username" className="auth-label">
                Username
              </label>
              <input
                ref={usernameInputRef}
                id="buyoll-login-username"
                className="auth-input"
                type="text"
                placeholder={`Enter your ${roleTab} username`}
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  if (fieldErrors.username) {
                    setFieldErrors((prev) => ({ ...prev, username: undefined }));
                  }
                  if (bannerError) setBannerError(null);
                }}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={Boolean(fieldErrors.username)}
                aria-describedby={fieldErrors.username ? 'buyoll-login-user-err' : undefined}
              />
              {fieldErrors.username && (
                <p id="buyoll-login-user-err" className="auth-field-error">
                  {fieldErrors.username}
                </p>
              )}
            </div>

            <div className="auth-field-group">
              <div className="auth-label-row">
                <label htmlFor="buyoll-login-password" className="auth-label">
                  Password
                </label>
                {capsLockOn && (
                  <span className="auth-caps-badge">
                    <ShieldAlert size={12} aria-hidden /> Caps Lock is on
                  </span>
                )}
              </div>
              <PasswordInput
                ref={passwordInputRef}
                id="buyoll-login-password"
                placeholder="Enter your password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) {
                    setFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }
                  if (bannerError) setBannerError(null);
                }}
                onCapsLockChange={setCapsLockOn}
                autoComplete="current-password"
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={fieldErrors.password ? 'buyoll-login-pw-err' : undefined}
              />
              {fieldErrors.password && (
                <p id="buyoll-login-pw-err" className="auth-field-error">
                  {fieldErrors.password}
                </p>
              )}
            </div>

            <button
              type="submit"
              className={`auth-submit ${submitSuccess ? 'done' : ''}`}
              disabled={busy || submitSuccess}
            >
              {submitSuccess ? (
                <>
                  <CheckCircle2 size={18} aria-hidden />
                  <span>Success!</span>
                </>
              ) : busy ? (
                <>
                  <Loader2 size={18} className="auth-spin" aria-hidden />
                  <span>Logging in...</span>
                </>
              ) : (
                <span>Log in →</span>
              )}
            </button>

            <div className="auth-quiet-row">
              <button
                type="button"
                className={`auth-link-btn ${failedLoginCount >= 3 ? 'accent' : ''}`}
                onClick={handleStartForgotPassword}
              >
                Forgot password or username?
              </button>
            </div>
          </form>
        )}

        {/* FORGOT PASSWORD STEP */}
        {authAction === 'forgot' && (
          <form
            className="auth-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void handleVerifyForgotUsername();
            }}
          >
            <div className="auth-label-row">
              <strong style={{ fontSize: '15px', color: 'var(--auth-text)' }}>
                Reset {currentRoleMeta.label} Password
              </strong>
              <button
                type="button"
                className="auth-link-btn"
                onClick={() => {
                  clearErrors();
                  setAuthAction('login');
                }}
              >
                ← Back to Log in
              </button>
            </div>
            <p className="auth-role-desc">
              Enter your {roleTab} username to verify your account and set a new password.
            </p>
            <div className="auth-field-group">
              <label htmlFor="buyoll-forgot-username" className="auth-label">
                Username
              </label>
              <input
                id="buyoll-forgot-username"
                className="auth-input"
                type="text"
                placeholder={`Enter your ${roleTab} username`}
                value={forgotUsername}
                onChange={(e) => {
                  setForgotUsername(e.target.value);
                  if (fieldErrors.username) setFieldErrors({});
                  if (bannerError) setBannerError(null);
                }}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={Boolean(fieldErrors.username)}
                aria-describedby={fieldErrors.username ? 'buyoll-forgot-err' : undefined}
              />
              {fieldErrors.username && (
                <p id="buyoll-forgot-err" className="auth-field-error">
                  {fieldErrors.username}
                </p>
              )}
            </div>

            <button type="submit" className="auth-submit" disabled={busy}>
              {busy ? (
                <>
                  <Loader2 size={18} className="auth-spin" aria-hidden />
                  <span>Checking username...</span>
                </>
              ) : (
                <span>Continue →</span>
              )}
            </button>
          </form>
        )}

        {/* Quiet footer row */}
        <div className="auth-footer">
          <button
            type="button"
            className="auth-link-btn"
            onClick={() => void openAdminPrompt()}
          >
            Admin? Sign in here
          </button>

          {authConfig.enableDemoFill && (
            <button
              type="button"
              className="auth-link-btn"
              onClick={() => {
                clearErrors();
                setAuthAction('login');
                setUsername(demo.username);
                setPassword(demo.password);
                onToast(`Demo filled for ${demo.username}`);
              }}
            >
              Fill demo ({demo.username})
            </button>
          )}
        </div>
      </div>

      {/* Private New Password Modal */}
      {resetModal && (
        <div
          className="mod auth-backdrop"
          style={{ zIndex: 35 }}
          onClick={(e) => {
            e.stopPropagation();
            if (e.target === e.currentTarget) closeResetModal();
          }}
        >
          <div
            ref={resetCardRef}
            className="auth-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby={resetTitleId}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="auth-header">
              <div className="auth-brand">
                <Lock size={18} color="var(--auth-accent)" aria-hidden />
                <h2 id={resetTitleId} className="auth-title">
                  Create New Password
                </h2>
              </div>
              <button
                type="button"
                className="auth-close"
                aria-label="Cancel password reset"
                onClick={closeResetModal}
              >
                <X size={20} aria-hidden />
              </button>
            </div>

            <div className="auth-body">
              <p className="auth-role-desc">
                Private reset for <strong>@{resetModal.username}</strong> ({resetModal.role}). Your
                new password will replace your old password.
              </p>

              {bannerError && (
                <div className="auth-banner error" role="alert" aria-live="polite">
                  <span>{bannerError.message}</span>
                </div>
              )}

              {resetCompleted ? (
                <div className="auth-banner success" style={{ flexDirection: 'column', gap: '12px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700 }}>
                    <CheckCircle2 size={18} aria-hidden />
                    <span>Password Replaced</span>
                  </div>
                  <p style={{ margin: 0, fontSize: '13px', color: 'var(--auth-text)' }}>
                    Your new password is active for <strong>@{resetModal.username}</strong>.
                  </p>
                  <button type="button" className="auth-submit" onClick={closeResetModal}>
                    Close &amp; Log in
                  </button>
                </div>
              ) : (
                <form
                  className="auth-form"
                  noValidate
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveResetPassword();
                  }}
                >
                  <div className="auth-field-group">
                    <label htmlFor="buyoll-reset-pw" className="auth-label">
                      New password
                    </label>
                    <PasswordInput
                      ref={resetPasswordInputRef}
                      id="buyoll-reset-pw"
                      placeholder={`At least ${authConfig.minPasswordLength} characters`}
                      value={resetNewPassword}
                      onChange={(e) => {
                        setResetNewPassword(e.target.value);
                        if (fieldErrors.password) setFieldErrors((p) => ({ ...p, password: undefined }));
                      }}
                      autoComplete="new-password"
                      aria-invalid={Boolean(fieldErrors.password)}
                      aria-describedby={fieldErrors.password ? 'buyoll-reset-pw-err' : undefined}
                    />
                    {fieldErrors.password && (
                      <p id="buyoll-reset-pw-err" className="auth-field-error">
                        {fieldErrors.password}
                      </p>
                    )}
                  </div>

                  <div className="auth-field-group">
                    <label htmlFor="buyoll-reset-repeat" className="auth-label">
                      Repeat new password
                    </label>
                    <PasswordInput
                      ref={resetRepeatInputRef}
                      id="buyoll-reset-repeat"
                      placeholder="Repeat your new password"
                      value={resetRepeatPassword}
                      onChange={(e) => {
                        setResetRepeatPassword(e.target.value);
                        if (fieldErrors.repeatPassword) {
                          setFieldErrors((p) => ({ ...p, repeatPassword: undefined }));
                        }
                      }}
                      autoComplete="new-password"
                      aria-invalid={Boolean(fieldErrors.repeatPassword)}
                      aria-describedby={
                        fieldErrors.repeatPassword ? 'buyoll-reset-repeat-err' : undefined
                      }
                    />
                    {fieldErrors.repeatPassword && (
                      <p id="buyoll-reset-repeat-err" className="auth-field-error">
                        {fieldErrors.repeatPassword}
                      </p>
                    )}
                  </div>

                  <button type="submit" className="auth-submit" disabled={busy}>
                    {busy ? (
                      <>
                        <Loader2 size={18} className="auth-spin" aria-hidden />
                        <span>Saving password...</span>
                      </>
                    ) : (
                      <span>Save New Password →</span>
                    )}
                  </button>
                </form>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
