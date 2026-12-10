/// <reference types="astro/client" />

// Third-party scripts the pages load on demand (Turnstile, Google Identity Services, Sign in with Apple JS).
interface Window {
  turnstile?: {
    render(container: HTMLElement, options: Record<string, unknown>): string;
    reset(id: string): void;
  };
  google?: {
    accounts: {
      id: {
        initialize(options: Record<string, unknown>): void;
        renderButton(container: HTMLElement, options: Record<string, unknown>): void;
      };
    };
  };
  AppleID?: {
    auth: {
      init(options: Record<string, unknown>): void;
      signIn(): Promise<{
        authorization: { id_token: string };
        user?: { name?: { firstName?: string; lastName?: string } };
      }>;
    };
  };
}
