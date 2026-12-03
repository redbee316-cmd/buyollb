import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  HandCoins,
  Landmark,
  Loader2,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Store,
  User,
  X,
} from 'lucide-react';
import { ApiError, type AuthConfig, api } from '../api/client';
import type { AppState, Role } from '../types/buyoll';
import { PasswordInput } from './PasswordInput';

type AccountRole = Exclude<Role, 'admin'>;
type LoginRole = Role;

interface BuyollProfileAuthProps {
  initialRole?: Role;
  onAuthenticated: (state: AppState) => void;
  onToast: (msg: string) => void;
}

const DEMO_CREDS: Record<AccountRole, { username: string; password: string }> = {
  member: { username: 'amina', password: 'amina!2026' },
  merchant: { username: 'bettyshop', password: 'betty!2026' },
  lender: { username: 'mwangicredit', password: 'mwangi!2026' },
};

const SIGNUP_ROLE_COPY: Record<
  AccountRole,
  {
    title: string;
    btn: string;
    hint: string;
    ovTitle: string;
    ovText: string;
    Icon: React.ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  }
> = {
  member: {
    title: 'Member Sign Up',
    btn: 'Sign Up / Register',
    hint: 'Register to save products to your Wishlist, access your private wallet, and join groups.',
    ovTitle: 'Hello, Shopper!',
    ovText:
      'Buyoll a Social, Fintech and Marketplace platform, we connects shoppers (Members), merchants, and lenders across East Africa, enabling product discovery, group purchase, Lipa Mdogomdogo groups, flexible instalment payments, merchant-sponsored promotions, and lender earning extra income.',
    Icon: User,
  },
  merchant: {
    title: 'Merchant Sign Up',
    btn: 'Merchant Sign Up',
    hint: 'Merchant dashboards are private. Create a unique username and password.',
    ovTitle: 'Hello, Merchant!',
    ovText:
      'Create a unique username and password to open your private Merchant dashboard and run merchant-sponsored promotions.',
    Icon: Store,
  },
  lender: {
    title: 'Lender Sign Up',
    btn: 'Lender Sign Up',
    hint: 'Lender dashboards are private. Create a unique username and password.',
    ovTitle: 'Hello, Lender!',
    ovText:
      'Create a unique username and password to open your private Lender dashboard and fund flexible instalments.',
    Icon: HandCoins,
  },
};

const LOGIN_ROLE_COPY: Record<
  LoginRole,
  {
    title: string;
    btn: string;
    placeholder: string;
    hint: string;
    ovTitle: string;
    ovText: string;
    Icon: React.ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  }
> = {
  member: {
    title: 'Member Login',
    btn: 'Member Login',
    placeholder: 'Member username',
    hint: 'Browsing the Shop is open to everyone. Log in to reach your wallet and groups.',
    ovTitle: 'Welcome Back!',
    ovText:
      'Log in to pick up your Lipa Mdogomdogo groups, Wishlist and instalments where you left off.',
    Icon: User,
  },
  merchant: {
    title: 'Merchant Login',
    btn: 'Merchant Login',
    placeholder: 'Merchant username',
    hint: 'Enter your merchant username and password.',
    ovTitle: 'Welcome Back, Merchant!',
    ovText:
      'Log in to your private Merchant dashboard to manage products, orders and promotions.',
    Icon: Store,
  },
  lender: {
    title: 'Lender Login',
    btn: 'Lender Login',
    placeholder: 'Lender username',
    hint: 'Enter your lender username and password.',
    ovTitle: 'Welcome Back, Lender!',
    ovText:
      'Log in to your private Lender dashboard to track funded instalments and repayments.',
    Icon: Landmark,
  },
  admin: {
    title: 'Admin Login',
    btn: 'Admin Login',
    placeholder: 'Admin password',
    hint: 'Admin dashboard is private. Authorised users only.',
    ovTitle: 'Welcome Back, Admin!',
    ovText: 'Log in to the private Admin dashboard. Authorised users only.',
    Icon: ShieldCheck,
  },
};

const DEFAULT_AUTH_CONFIG: AuthConfig = {
  minUsernameLength: 3,
  maxUsernameLength: 40,
  minPasswordLength: 4,
  usernamePattern: '^[a-zA-Z0-9._-]+$',
  usernameRuleText: 'Letters, numbers, and . _ - only (at least 3 characters)',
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
  const hasSpecialOrMixed =
    /[^a-zA-Z0-9]/.test(password) || (/[a-z]/.test(password) && /[A-Z]/.test(password));
  if (password.length >= 8 && hasLetter && hasNumber && hasSpecialOrMixed) {
    return { level: 'strong', label: 'Strong', score: 3 };
  }
  if (password.length >= 6 && ((hasLetter && hasNumber) || hasSpecialOrMixed)) {
    return { level: 'fair', label: 'Fair', score: 2 };
  }
  return { level: 'weak', label: 'Weak', score: 1 };
}

export const BuyollProfileAuth: React.FC<BuyollProfileAuthProps> = ({
  initialRole = 'member',
  onAuthenticated,
  onToast,
}) => {
  const resetTitleId = useId();
  const [authConfig, setAuthConfig] = useState<AuthConfig>(DEFAULT_AUTH_CONFIG);

  // Panel state: false = Login (left), true = Sign Up (right)
  const [isSignUpPanel, setIsSignUpPanel] = useState(false);
  const [loginRole, setLoginRole] = useState<LoginRole>(initialRole);
  const [signupRole, setSignupRole] = useState<AccountRole>(
    initialRole === 'admin' ? 'member' : initialRole
  );

  // Login & forgot password state
  const [loginUsername, setLoginUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [adminConfigured, setAdminConfigured] = useState<boolean>(true);
  const [forgotMode, setForgotMode] = useState(false);
  const [forgotUsername, setForgotUsername] = useState('');
  const [failedLoginCount, setFailedLoginCount] = useState(0);

  // Sign up state
  const [signupUsername, setSignupUsername] = useState('');
  const [signupPassword, setSignupPassword] = useState('');
  const [signupRepeatPassword, setSignupRepeatPassword] = useState('');
  const [repeatTouched, setRepeatTouched] = useState(false);
  const [usernameStatus, setUsernameStatus] = useState<{
    state: 'idle' | 'checking' | 'available' | 'taken';
    message?: string;
  }>({ state: 'idle' });

  // Reset modal state
  const [resetModal, setResetModal] = useState<{
    resetToken: string;
    username: string;
    role: AccountRole;
  } | null>(null);
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetRepeatPassword, setResetRepeatPassword] = useState('');
  const [resetCompleted, setResetCompleted] = useState(false);

  // Errors & async state
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [loginError, setLoginError] = useState<{
    message: string;
    fields?: { username?: string; password?: string };
    canRetry?: boolean;
  } | null>(null);
  const [signupError, setSignupError] = useState<{
    message: string;
    fields?: { username?: string; password?: string; repeatPassword?: string };
    canRetry?: boolean;
  } | null>(null);
  const [resetError, setResetError] = useState<{
    message: string;
    fields?: { password?: string; repeatPassword?: string };
  } | null>(null);

  const [busy, setBusy] = useState(false);
  const [submitSuccess, setSubmitSuccess] = useState<'login' | 'signup' | null>(null);

  const loginUserRef = useRef<HTMLInputElement | null>(null);
  const loginPassRef = useRef<HTMLInputElement | null>(null);
  const signupUserRef = useRef<HTMLInputElement | null>(null);
  const signupPassRef = useRef<HTMLInputElement | null>(null);
  const signupRepeatRef = useRef<HTMLInputElement | null>(null);
  const resetNewRef = useRef<HTMLInputElement | null>(null);
  const resetRepeatRef = useRef<HTMLInputElement | null>(null);
  const signupIdemKeyRef = useRef<{ signature: string; key: string } | null>(null);

  useEffect(() => {
    let active = true;
    api
      .authConfig()
      .then((cfg) => {
        if (active && cfg) setAuthConfig(cfg);
      })
      .catch(() => {
        // Keep safe defaults
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (loginRole !== 'admin') return;
    let active = true;
    api
      .adminStatus()
      .then(({ configured }) => {
        if (active) setAdminConfigured(configured);
      })
      .catch(() => {
        // Keep default
      });
    return () => {
      active = false;
    };
  }, [loginRole]);

  // Debounced live username availability check for Sign Up
  useEffect(() => {
    if (!isSignUpPanel) {
      setUsernameStatus({ state: 'idle' });
      return;
    }
    const clean = signupUsername.trim();
    if (!clean || clean.length < authConfig.minUsernameLength) {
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
        message: 'Letters, numbers, and . _ - only.',
      });
      return;
    }

    let cancelled = false;
    setUsernameStatus({ state: 'checking' });
    const timer = window.setTimeout(() => {
      api
        .checkUsername(clean, signupRole)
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
  }, [signupUsername, signupRole, isSignUpPanel, authConfig]);

  // Escape closes Reset Password modal
  useEffect(() => {
    if (!resetModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setResetModal(null);
        setResetNewPassword('');
        setResetRepeatPassword('');
        setResetCompleted(false);
        setResetError(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [resetModal]);

  const handleSelectRole = useCallback((nextRole: LoginRole) => {
    setLoginRole(nextRole);
    setLoginError(null);
    setSignupError(null);
    setForgotMode(false);
    setFailedLoginCount(0);
    setLoginPassword('');
    if (nextRole !== 'admin') {
      setSignupRole(nextRole);
    }
  }, []);

  const handleOpenSignUp = () => {
    setSignupError(null);
    if (loginRole === 'admin') {
      setSignupRole('member');
    }
    if (!signupUsername && loginUsername) {
      setSignupUsername(loginUsername);
    }
    setIsSignUpPanel(true);
  };

  const handleOpenSignIn = () => {
    setLoginError(null);
    setForgotMode(false);
    if (!loginUsername && signupUsername) {
      setLoginUsername(signupUsername);
    }
    setIsSignUpPanel(false);
  };

  const completeTransition = (mode: 'login' | 'signup', nextState: AppState, toastMsg?: string) => {
    setSubmitSuccess(mode);
    window.setTimeout(() => {
      if (toastMsg) onToast(toastMsg);
      onAuthenticated(nextState);
    }, 200);
  };

  const handleLoginSubmit = async () => {
    if (busy || submitSuccess) return;
    setLoginError(null);

    if (loginRole === 'admin') {
      if (loginPassword.length < authConfig.minPasswordLength) {
        setLoginError({
          message: `Enter admin password (at least ${authConfig.minPasswordLength} characters).`,
          fields: { password: `At least ${authConfig.minPasswordLength} characters.` },
        });
        loginPassRef.current?.focus();
        return;
      }
      setBusy(true);
      try {
        const nextState = adminConfigured
          ? await api.adminLogin(loginPassword)
          : await api.adminClaim(loginPassword);
        completeTransition('login', nextState);
      } catch (err) {
        if (err instanceof ApiError) {
          setLoginError({
            message: err.message,
            fields: err.fields as { username?: string; password?: string } | undefined,
            canRetry: Boolean(err.isNetworkError || err.isTimeout),
          });
        } else {
          setLoginError({
            message: err instanceof Error ? err.message : 'Admin sign-in failed.',
          });
        }
      } finally {
        setBusy(false);
      }
      return;
    }

    const cleanUser = loginUsername.trim();
    const fields: { username?: string; password?: string } = {};
    if (!cleanUser) fields.username = 'Enter your username.';
    if (!loginPassword) fields.password = 'Enter your password.';
    if (fields.username || fields.password) {
      setLoginError({ message: 'Enter your username and password.', fields });
      if (fields.username) loginUserRef.current?.focus();
      else loginPassRef.current?.focus();
      return;
    }

    setBusy(true);
    try {
      const nextState = await api.login(cleanUser, loginPassword, loginRole);
      setFailedLoginCount(0);
      completeTransition('login', nextState);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) setFailedLoginCount((c) => c + 1);
        setLoginError({
          message: err.message,
          fields: err.fields as { username?: string; password?: string } | undefined,
          canRetry: Boolean(err.isNetworkError || err.isTimeout),
        });
        if (err.fields?.username) loginUserRef.current?.focus();
        else if (err.fields?.password) loginPassRef.current?.focus();
      } else {
        setLoginError({
          message: err instanceof Error ? err.message : 'Login failed. Please try again.',
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSignUpSubmit = async () => {
    if (busy || submitSuccess) return;
    setSignupError(null);

    const cleanUser = signupUsername.trim();
    const fields: { username?: string; password?: string; repeatPassword?: string } = {};
    let patternOk = true;
    try {
      patternOk = new RegExp(authConfig.usernamePattern).test(cleanUser);
    } catch {
      patternOk = /^[a-zA-Z0-9._-]+$/.test(cleanUser);
    }

    if (cleanUser.length < authConfig.minUsernameLength) {
      fields.username = `Username must be at least ${authConfig.minUsernameLength} characters.`;
    } else if (!patternOk || !/[a-zA-Z0-9]/.test(cleanUser)) {
      fields.username = 'Use letters, numbers, and . _ - only.';
    }
    if (signupPassword.length < authConfig.minPasswordLength) {
      fields.password = `Password must be at least ${authConfig.minPasswordLength} characters.`;
    }
    if (!signupRepeatPassword) {
      fields.repeatPassword = 'Repeat your password to confirm.';
    } else if (signupPassword !== signupRepeatPassword) {
      fields.repeatPassword = 'Passwords do not match.';
    }

    if (Object.keys(fields).length > 0) {
      setSignupError({ message: 'Please check the highlighted fields.', fields });
      if (fields.username) signupUserRef.current?.focus();
      else if (fields.password) signupPassRef.current?.focus();
      else signupRepeatRef.current?.focus();
      return;
    }

    const signature = `${signupRole}:${cleanUser.toLowerCase()}:${signupPassword.length}`;
    if (!signupIdemKeyRef.current || signupIdemKeyRef.current.signature !== signature) {
      const key =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      signupIdemKeyRef.current = { signature, key };
    }

    setBusy(true);
    try {
      const nextState = await api.register(
        cleanUser,
        signupPassword,
        signupRepeatPassword,
        signupRole,
        signupIdemKeyRef.current.key
      );
      completeTransition(
        'signup',
        nextState,
        `${signupRole[0].toUpperCase() + signupRole.slice(1)} account created!`
      );
    } catch (err) {
      if (err instanceof ApiError) {
        setSignupError({
          message: err.message,
          fields: err.fields as
            | { username?: string; password?: string; repeatPassword?: string }
            | undefined,
          canRetry: Boolean(err.isNetworkError || err.isTimeout),
        });
        if (err.fields?.username) signupUserRef.current?.focus();
        else if (err.fields?.password) signupPassRef.current?.focus();
        else if (err.fields?.repeatPassword) signupRepeatRef.current?.focus();
      } else {
        setSignupError({
          message: err instanceof Error ? err.message : 'Sign up failed. Please try again.',
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyForgot = async () => {
    if (busy || loginRole === 'admin') return;
    setLoginError(null);
    const cleanUser = forgotUsername.trim();
    if (!cleanUser) {
      setLoginError({
        message: 'Enter your username to reset your password.',
        fields: { username: 'Enter your username.' },
      });
      return;
    }
    setBusy(true);
    try {
      const res = await api.verifyForgotPassword(cleanUser, loginRole);
      setResetNewPassword('');
      setResetRepeatPassword('');
      setResetCompleted(false);
      setResetError(null);
      setResetModal({
        resetToken: res.resetToken,
        username: res.username,
        role: res.role,
      });
      window.setTimeout(() => resetNewRef.current?.focus(), 30);
    } catch (err) {
      setLoginError({
        message: err instanceof Error ? err.message : 'Could not verify username.',
        fields: err instanceof ApiError ? err.fields : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveResetPassword = async () => {
    if (!resetModal || busy) return;
    setResetError(null);
    const fields: { password?: string; repeatPassword?: string } = {};
    if (resetNewPassword.length < authConfig.minPasswordLength) {
      fields.password = `Create a new password (at least ${authConfig.minPasswordLength} chars).`;
    }
    if (resetNewPassword !== resetRepeatPassword) {
      fields.repeatPassword = 'Passwords do not match.';
    }
    if (Object.keys(fields).length > 0) {
      setResetError({ message: 'Please check your new password.', fields });
      if (fields.password) resetNewRef.current?.focus();
      else resetRepeatRef.current?.focus();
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
      setLoginUsername(res.username);
      setLoginPassword('');
      setForgotMode(false);
      onToast('Password updated! Your new password replaced the old one.');
    } catch (err) {
      setResetError({
        message: err instanceof Error ? err.message : 'Could not reset password.',
        fields: err instanceof ApiError ? err.fields : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleOpenLegalTopic = (topic: 'terms' | 'privacy') => {
    window.dispatchEvent(new CustomEvent('buyoll:open-legal', { detail: topic }));
  };

  const inMeta = LOGIN_ROLE_COPY[loginRole];
  const upMeta = SIGNUP_ROLE_COPY[signupRole];
  const InIcon = inMeta.Icon;
  const UpIcon = upMeta.Icon;
  const demo = loginRole === 'admin' ? DEMO_CREDS.member : DEMO_CREDS[loginRole];
  const strength = evaluatePasswordStrength(signupPassword, authConfig.minPasswordLength);
  const showRepeatMatch =
    (repeatTouched || signupRepeatPassword.length > 0) && signupPassword.length > 0;
  const passwordsMatch = signupPassword === signupRepeatPassword && signupRepeatPassword.length > 0;

  return (
    <>
      <section
        className={`bpa-shell ${isSignUpPanel ? 'right-panel-active' : ''}`}
        aria-label="Buyoll Sign Up and Login"
      >
        {/* Mobile Header Banner & Switcher (visible < 700px so inputs remain full-width on phones) */}
        <div className="bpa-mobile-hero">
          <div className="bpa-mobile-brand">
            <img
              src={`${import.meta.env.BASE_URL}assets/aistudio/Buyoll_Shopping_Cart_Logo_23c2cc30.png`}
              alt="Buyoll"
              className="bpa-logo-sm"
            />
            <div>
              <div className="bpa-mobile-title">
                {isSignUpPanel ? upMeta.ovTitle : inMeta.ovTitle}
              </div>
              <p className="bpa-mobile-sub">
                {isSignUpPanel ? upMeta.ovText : inMeta.ovText}
              </p>
            </div>
          </div>
          <div className="bpa-mobile-switch" role="tablist" aria-label="Account mode">
            <button
              type="button"
              role="tab"
              aria-selected={!isSignUpPanel}
              className={`bpa-mobile-tab ${!isSignUpPanel ? 'active' : ''}`}
              onClick={handleOpenSignIn}
            >
              {inMeta.btn}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isSignUpPanel}
              className={`bpa-mobile-tab ${isSignUpPanel ? 'active' : ''}`}
              onClick={handleOpenSignUp}
            >
              {upMeta.btn}
            </button>
          </div>
        </div>

        {/* SIGN UP / REGISTER PANEL (Right on desktop when active) */}
        <div className={`bpa-form-panel bpa-sign-up ${isSignUpPanel ? 'is-visible-mobile' : ''}`}>
          <form
            className="bpa-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void handleSignUpSubmit();
            }}
          >
            <div className="bpa-brand-row">
              <img
                src={`${import.meta.env.BASE_URL}assets/aistudio/Buyoll_Shopping_Cart_Logo_23c2cc30.png`}
                alt="Buyoll Logo"
                className="bpa-logo"
              />
            </div>

            <h2 className="bpa-heading">
              <UpIcon size={20} aria-hidden />
              <span>{upMeta.title}</span>
            </h2>

            <div className="bpa-role-tabs" role="tablist" aria-label="Sign up role">
              {(['member', 'merchant', 'lender'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  role="tab"
                  aria-selected={signupRole === r}
                  className={signupRole === r ? 'active' : ''}
                  onClick={() => handleSelectRole(r)}
                >
                  {r[0].toUpperCase() + r.slice(1)}
                </button>
              ))}
            </div>

            <p className="bpa-hint">{upMeta.hint}</p>

            {signupError && (
              <div className="bpa-alert error" role="alert" aria-live="polite">
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden />
                <span>{signupError.message}</span>
                {signupError.canRetry && (
                  <button
                    type="button"
                    className="bpa-retry"
                    onClick={() => void handleSignUpSubmit()}
                  >
                    Retry
                  </button>
                )}
              </div>
            )}

            <div className="bpa-fields">
              <div className="bpa-field">
                <input
                  ref={signupUserRef}
                  type="text"
                  className="bpa-input"
                  placeholder={`Unique ${signupRole} username`}
                  value={signupUsername}
                  onChange={(e) => {
                    setSignupUsername(e.target.value);
                    if (signupError?.fields?.username) setSignupError(null);
                  }}
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={authConfig.maxUsernameLength}
                  aria-label="Unique username"
                  aria-invalid={Boolean(
                    signupError?.fields?.username || usernameStatus.state === 'taken'
                  )}
                />
                {signupError?.fields?.username ? (
                  <p className="bpa-field-msg error">{signupError.fields.username}</p>
                ) : usernameStatus.state === 'taken' ? (
                  <p className="bpa-field-msg error">{usernameStatus.message}</p>
                ) : usernameStatus.state === 'available' ? (
                  <p className="bpa-field-msg ok">{usernameStatus.message}</p>
                ) : usernameStatus.state === 'checking' ? (
                  <p className="bpa-field-msg">Checking username...</p>
                ) : (
                  <p className="bpa-field-msg">{authConfig.usernameRuleText}</p>
                )}
              </div>

              <div className="bpa-field">
                <PasswordInput
                  ref={signupPassRef}
                  className="bpa-input"
                  placeholder={`Password (min ${authConfig.minPasswordLength} characters)`}
                  value={signupPassword}
                  onChange={(e) => {
                    setSignupPassword(e.target.value);
                    if (signupError?.fields?.password) setSignupError(null);
                  }}
                  onCapsLockChange={setCapsLockOn}
                  autoComplete="new-password"
                  aria-label="Password"
                  aria-invalid={Boolean(signupError?.fields?.password)}
                />
                {capsLockOn && (
                  <p className="bpa-caps">
                    <ShieldAlert size={12} aria-hidden /> Caps Lock is on
                  </p>
                )}
                {signupPassword.length > 0 && (
                  <div className="bpa-strength" aria-live="polite">
                    <div className="bpa-strength-bars" aria-hidden="true">
                      <span className={strength.score >= 1 ? strength.level : ''} />
                      <span className={strength.score >= 2 ? strength.level : ''} />
                      <span className={strength.score >= 3 ? strength.level : ''} />
                    </div>
                    <span className="bpa-field-msg">Strength: {strength.label}</span>
                  </div>
                )}
                {signupError?.fields?.password && (
                  <p className="bpa-field-msg error">{signupError.fields.password}</p>
                )}
              </div>

              <div className="bpa-field">
                <PasswordInput
                  ref={signupRepeatRef}
                  className="bpa-input"
                  placeholder="Repeat password"
                  value={signupRepeatPassword}
                  onChange={(e) => {
                    setSignupRepeatPassword(e.target.value);
                    if (signupError?.fields?.repeatPassword) setSignupError(null);
                  }}
                  onBlur={() => setRepeatTouched(true)}
                  onCapsLockChange={setCapsLockOn}
                  autoComplete="new-password"
                  aria-label="Repeat password"
                  aria-invalid={Boolean(signupError?.fields?.repeatPassword)}
                />
                {signupError?.fields?.repeatPassword ? (
                  <p className="bpa-field-msg error">{signupError.fields.repeatPassword}</p>
                ) : showRepeatMatch ? (
                  passwordsMatch ? (
                    <p className="bpa-field-msg ok">Passwords match</p>
                  ) : signupRepeatPassword.length > 0 ? (
                    <p className="bpa-field-msg error">Passwords do not match</p>
                  ) : null
                ) : null}
              </div>
            </div>

            <button
              type="submit"
              className="bpa-cta yellow"
              disabled={busy || submitSuccess === 'signup'}
            >
              {submitSuccess === 'signup' ? (
                <>
                  <CheckCircle2 size={15} aria-hidden />
                  <span>Account Created!</span>
                </>
              ) : busy ? (
                <>
                  <Loader2 size={15} className="auth-spin" aria-hidden />
                  <span>Creating Account...</span>
                </>
              ) : (
                <span>{upMeta.btn}</span>
              )}
            </button>

            <p className="bpa-legal">
              By signing up you agree to our{' '}
              <button type="button" onClick={() => handleOpenLegalTopic('terms')}>
                Terms
              </button>{' '}
              &amp;{' '}
              <button type="button" onClick={() => handleOpenLegalTopic('privacy')}>
                Privacy Policy
              </button>
              .
            </p>
          </form>
        </div>

        {/* LOGIN PANEL (Left on desktop when default) */}
        <div className={`bpa-form-panel bpa-sign-in ${!isSignUpPanel ? 'is-visible-mobile' : ''}`}>
          <form
            className="bpa-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (forgotMode) void handleVerifyForgot();
              else void handleLoginSubmit();
            }}
          >
            <div className="bpa-brand-row">
              <img
                src={`${import.meta.env.BASE_URL}assets/aistudio/Buyoll_Shopping_Cart_Logo_23c2cc30.png`}
                alt="Buyoll Logo"
                className="bpa-logo"
              />
            </div>

            <h2 className="bpa-heading">
              <InIcon size={20} aria-hidden />
              <span>
                {loginRole === 'admin' && !adminConfigured
                  ? 'Set Admin Password'
                  : forgotMode
                    ? `Reset ${loginRole[0].toUpperCase() + loginRole.slice(1)} Password`
                    : inMeta.title}
              </span>
            </h2>

            <div className="bpa-role-tabs" role="tablist" aria-label="Login role">
              {(['member', 'merchant', 'lender', 'admin'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  role="tab"
                  aria-selected={loginRole === r}
                  className={loginRole === r ? 'active' : ''}
                  onClick={() => handleSelectRole(r)}
                >
                  {r[0].toUpperCase() + r.slice(1)}
                </button>
              ))}
            </div>

            <p className="bpa-hint">
              {loginRole === 'admin' && !adminConfigured
                ? 'First-time setup: choose a unique admin password to secure the Admin dashboard.'
                : forgotMode
                  ? `Enter your ${loginRole} username to open a private screen and set a new password.`
                  : inMeta.hint}
            </p>

            {loginError && (
              <div className="bpa-alert error" role="alert" aria-live="polite">
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden />
                <span>{loginError.message}</span>
                {loginError.canRetry && (
                  <button
                    type="button"
                    className="bpa-retry"
                    onClick={() => void handleLoginSubmit()}
                  >
                    Retry
                  </button>
                )}
              </div>
            )}

            {forgotMode && loginRole !== 'admin' ? (
              <div className="bpa-fields">
                <div className="bpa-field">
                  <input
                    type="text"
                    className="bpa-input"
                    placeholder={`Enter your ${loginRole} username`}
                    value={forgotUsername}
                    onChange={(e) => {
                      setForgotUsername(e.target.value);
                      if (loginError) setLoginError(null);
                    }}
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-label="Username for password reset"
                    aria-invalid={Boolean(loginError?.fields?.username)}
                  />
                  {loginError?.fields?.username && (
                    <p className="bpa-field-msg error">{loginError.fields.username}</p>
                  )}
                </div>
                <div className="bpa-inline-links">
                  <button
                    type="button"
                    className="bpa-text-link"
                    onClick={() => {
                      setForgotMode(false);
                      setLoginError(null);
                    }}
                  >
                    ← Back to Login
                  </button>
                </div>
                <button type="submit" className="bpa-cta" disabled={busy}>
                  {busy ? (
                    <>
                      <Loader2 size={15} className="auth-spin" aria-hidden />
                      <span>Checking...</span>
                    </>
                  ) : (
                    <span>Verify Username</span>
                  )}
                </button>
              </div>
            ) : (
              <>
                <div className="bpa-fields">
                  {loginRole !== 'admin' && (
                    <div className="bpa-field">
                      <input
                        ref={loginUserRef}
                        type="text"
                        className="bpa-input"
                        placeholder={inMeta.placeholder}
                        value={loginUsername}
                        onChange={(e) => {
                          setLoginUsername(e.target.value);
                          if (loginError) setLoginError(null);
                        }}
                        autoComplete="username"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        aria-label={inMeta.placeholder}
                        aria-invalid={Boolean(loginError?.fields?.username)}
                      />
                      {loginError?.fields?.username && (
                        <p className="bpa-field-msg error">{loginError.fields.username}</p>
                      )}
                    </div>
                  )}

                  <div className="bpa-field">
                    <PasswordInput
                      ref={loginPassRef}
                      className="bpa-input"
                      placeholder={
                        loginRole === 'admin' && !adminConfigured
                          ? 'Choose admin password (min 4 chars)'
                          : 'Password'
                      }
                      value={loginPassword}
                      onChange={(e) => {
                        setLoginPassword(e.target.value);
                        if (loginError) setLoginError(null);
                      }}
                      onCapsLockChange={setCapsLockOn}
                      autoComplete="current-password"
                      aria-label="Password"
                      aria-invalid={Boolean(loginError?.fields?.password)}
                    />
                    {capsLockOn && (
                      <p className="bpa-caps">
                        <ShieldAlert size={12} aria-hidden /> Caps Lock is on
                      </p>
                    )}
                    {loginError?.fields?.password && (
                      <p className="bpa-field-msg error">{loginError.fields.password}</p>
                    )}
                  </div>
                </div>

                {loginRole !== 'admin' && (
                  <button
                    type="button"
                    className={`bpa-forgot-link ${failedLoginCount >= 3 ? 'accent' : ''}`}
                    onClick={() => {
                      setForgotUsername(loginUsername.trim());
                      setLoginError(null);
                      setForgotMode(true);
                    }}
                  >
                    Forgot your password?
                  </button>
                )}

                <button
                  type="submit"
                  className="bpa-cta"
                  disabled={busy || submitSuccess === 'login'}
                >
                  {submitSuccess === 'login' ? (
                    <>
                      <CheckCircle2 size={15} aria-hidden />
                      <span>Signed In!</span>
                    </>
                  ) : busy ? (
                    <>
                      <Loader2 size={15} className="auth-spin" aria-hidden />
                      <span>Signing In...</span>
                    </>
                  ) : loginRole === 'admin' && !adminConfigured ? (
                    <span>Set Admin Password</span>
                  ) : (
                    <span>{inMeta.btn}</span>
                  )}
                </button>

                {authConfig.enableDemoFill && loginRole !== 'admin' && (
                  <button
                    type="button"
                    className="bpa-demo-link"
                    onClick={() => {
                      setLoginError(null);
                      setLoginUsername(demo.username);
                      setLoginPassword(demo.password);
                      onToast(`Demo filled for ${demo.username}`);
                    }}
                  >
                    Fill demo ({demo.username})
                  </button>
                )}
              </>
            )}
          </form>
        </div>

        {/* SLIDING CORAL-RED BRAND OVERLAY (Desktop >= 700px) */}
        <div className="bpa-overlay-container" aria-hidden="false">
          <div className="bpa-overlay">
            <div className="bpa-overlay-panel bpa-overlay-left">
              <div className="bpa-overlay-logo-pill">
                <img
                  src={`${import.meta.env.BASE_URL}assets/aistudio/Buyoll_Shopping_Cart_Logo_23c2cc30.png`}
                  alt="Buyoll"
                  className="bpa-logo-sm"
                />
              </div>
              <h3>{inMeta.ovTitle}</h3>
              <p>{inMeta.ovText}</p>
              <button type="button" className="bpa-ghost" onClick={handleOpenSignIn}>
                {inMeta.btn}
              </button>
            </div>

            <div className="bpa-overlay-panel bpa-overlay-right">
              <div className="bpa-overlay-logo-pill">
                <img
                  src={`${import.meta.env.BASE_URL}assets/aistudio/Buyoll_Shopping_Cart_Logo_23c2cc30.png`}
                  alt="Buyoll"
                  className="bpa-logo-sm"
                />
              </div>
              <h3>{upMeta.ovTitle}</h3>
              <p>{upMeta.ovText}</p>
              <button type="button" className="bpa-ghost" onClick={handleOpenSignUp}>
                {upMeta.btn}
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Private New Password Modal for Forgot Password */}
      {resetModal && (
        <div
          className="mod auth-backdrop"
          style={{ zIndex: 40 }}
          onClick={(e) => {
            e.stopPropagation();
            if (e.target === e.currentTarget) setResetModal(null);
          }}
        >
          <div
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
                aria-label="Close password reset"
                onClick={() => setResetModal(null)}
              >
                <X size={20} aria-hidden />
              </button>
            </div>

            <div className="auth-body">
              <p className="auth-role-desc">
                Private reset for <strong>@{resetModal.username}</strong> ({resetModal.role}).
              </p>

              {resetError && (
                <div className="auth-banner error" role="alert" aria-live="polite">
                  <span>{resetError.message}</span>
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
                  <button
                    type="button"
                    className="auth-submit"
                    onClick={() => setResetModal(null)}
                  >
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
                    <label htmlFor="bpa-reset-pw" className="auth-label">
                      New password
                    </label>
                    <PasswordInput
                      ref={resetNewRef}
                      id="bpa-reset-pw"
                      placeholder={`At least ${authConfig.minPasswordLength} characters`}
                      value={resetNewPassword}
                      onChange={(e) => {
                        setResetNewPassword(e.target.value);
                        if (resetError) setResetError(null);
                      }}
                      autoComplete="new-password"
                      aria-invalid={Boolean(resetError?.fields?.password)}
                    />
                    {resetError?.fields?.password && (
                      <p className="auth-field-error">{resetError.fields.password}</p>
                    )}
                  </div>

                  <div className="auth-field-group">
                    <label htmlFor="bpa-reset-repeat" className="auth-label">
                      Repeat new password
                    </label>
                    <PasswordInput
                      ref={resetRepeatRef}
                      id="bpa-reset-repeat"
                      placeholder="Repeat your new password"
                      value={resetRepeatPassword}
                      onChange={(e) => {
                        setResetRepeatPassword(e.target.value);
                        if (resetError) setResetError(null);
                      }}
                      autoComplete="new-password"
                      aria-invalid={Boolean(resetError?.fields?.repeatPassword)}
                    />
                    {resetError?.fields?.repeatPassword && (
                      <p className="auth-field-error">{resetError.fields.repeatPassword}</p>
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
    </>
  );
};
