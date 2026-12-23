-- Whether the account's picture is shown (PATCH /me `showAvatar`). 0: every reader but the person's own account page gets none
-- (src/lib/avatar.ts), while avatar_url keeps the address, so switching it on again needs no new Google sign-in. Additive with a default:
-- the previous Worker keeps working.
ALTER TABLE users ADD COLUMN IF NOT EXISTS show_avatar INTEGER NOT NULL DEFAULT 1 CHECK (show_avatar IN (0, 1));
