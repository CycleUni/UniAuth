/**
 * The picture anyone may be given for an account: none while its owner has switched it off. Everything that hands `avatar_url` out goes
 * through here (the products' profile, other people's profiles, the browser's account chooser); only `getMe` also tells the owner what is stored.
 */
export const shownAvatar = (u: { avatar_url: string | null; show_avatar: number }): string | null =>
  u.show_avatar === 1 ? u.avatar_url : null;
