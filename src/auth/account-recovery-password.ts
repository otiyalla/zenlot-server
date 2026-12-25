// Keep this recovery-only rule compatible with mobile sign-in and the
// signup strength check. ASCII limits bcrypt input to 72 bytes without
// changing how existing passwords are authenticated.
export const RECOVERY_PASSWORD_PATTERN =
  /^(?=.*[A-Za-z])(?=.*\d)(?=.*[!@#$%^&*._-])[A-Za-z\d!@#$%^&*._-]{8,72}$/;

export const RECOVERY_PASSWORD_MESSAGE =
  'Use 8–72 characters with a letter, a number and a symbol. Allowed symbols: ! @ # $ % ^ & * . _ -';
