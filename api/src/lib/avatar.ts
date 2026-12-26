/** Who sees an account's picture. The person always does; `friends` are those the product knows as such (UniCou), nobody where there are none. */
export const AVATAR_VISIBILITIES = ['self', 'friends', 'everyone'] as const;
export type AvatarVisibility = (typeof AVATAR_VISIBILITIES)[number];

/** As stored in `users.show_avatar`, which began as an on / off switch (migration 0013). */
export const STORED_VISIBILITY: Record<AvatarVisibility, number> = { self: 0, everyone: 1, friends: 2 };

interface Stored {
  avatar_url: string | null;
  show_avatar: number;
}

export const avatarVisibility = (u: Pick<Stored, 'show_avatar'>): AvatarVisibility =>
  AVATAR_VISIBILITIES.find((v) => STORED_VISIBILITY[v] === u.show_avatar) ?? 'self';

/**
 * The picture anyone may be given for an account: none unless it is for everyone. Everything that hands `avatar_url` out without saying
 * whom it is for goes through here.
 */
export const shownAvatar = (u: Stored): string | null => (avatarVisibility(u) === 'everyone' ? u.avatar_url : null);

/** The picture as a product is given it: `avatarUrl` for anyone to see, `picture` only for those `avatarVisibility` names. */
export const avatarFields = (u: Stored) => ({
  avatarUrl: shownAvatar(u),
  picture: u.avatar_url,
  avatarVisibility: avatarVisibility(u),
});
