import type { UserSettings } from '../types/buyoll';

const GUEST_SETTINGS_KEY = 'buyoll_guest_settings_v1';

export const DEFAULT_USER_SETTINGS: UserSettings = {
  privateAlerts: true,
  groupReminders: true,
};

export function loadGuestSettings(): UserSettings {
  if (typeof window === 'undefined') return { ...DEFAULT_USER_SETTINGS };
  try {
    const raw = window.localStorage.getItem(GUEST_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_USER_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<UserSettings>;
    return {
      privateAlerts: typeof parsed.privateAlerts === 'boolean' ? parsed.privateAlerts : true,
      groupReminders: typeof parsed.groupReminders === 'boolean' ? parsed.groupReminders : true,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    };
  } catch {
    return { ...DEFAULT_USER_SETTINGS };
  }
}

export function saveGuestSettings(settings: UserSettings): UserSettings {
  const clean: UserSettings = {
    privateAlerts: Boolean(settings.privateAlerts),
    groupReminders: Boolean(settings.groupReminders),
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(GUEST_SETTINGS_KEY, JSON.stringify(clean));
    } catch {
      // Ignore storage quota / private mode failures
    }
  }
  return clean;
}
