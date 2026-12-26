SET LOCAL lock_timeout = '5s';
-- Who sees the account's picture (PATCH /me `avatarVisibility`), kept in show_avatar: 0 = the person alone, 1 = everyone, and now
-- 2 = their friends too (src/lib/avatar.ts). The previous Worker shows a picture only at 1, so it hides one that is for friends.
-- NOT VALID: checked for new rows at once; 0014 checks the existing ones without a long lock.
ALTER TABLE users DROP CONSTRAINT users_show_avatar_check;
ALTER TABLE users ADD CONSTRAINT users_show_avatar_check CHECK (show_avatar IN (0, 1, 2)) NOT VALID;
