import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

export interface PasswordInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  onCapsLockChange?: (capsLockOn: boolean) => void;
}

export const PasswordInput = React.forwardRef<HTMLInputElement, PasswordInputProps>(
  ({ className = '', onCapsLockChange, onKeyDown, onKeyUp, onBlur, ...props }, ref) => {
    const [visible, setVisible] = useState(false);

    const syncCaps = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (onCapsLockChange && typeof e.getModifierState === 'function') {
        onCapsLockChange(Boolean(e.getModifierState('CapsLock')));
      }
    };

    return (
      <div className="pw-wrap">
        <input
          ref={ref}
          {...props}
          type={visible ? 'text' : 'password'}
          className={`pw-field ${className}`.trim()}
          onKeyDown={(e) => {
            syncCaps(e);
            onKeyDown?.(e);
          }}
          onKeyUp={(e) => {
            syncCaps(e);
            onKeyUp?.(e);
          }}
          onBlur={(e) => {
            onCapsLockChange?.(false);
            onBlur?.(e);
          }}
        />
        <button
          type="button"
          className="pw-eye"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? 'Hide password' : 'Show password'}
          aria-pressed={visible}
          title={visible ? 'Hide password' : 'Show password'}
        >
          {visible ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
      </div>
    );
  }
);

PasswordInput.displayName = 'PasswordInput';
