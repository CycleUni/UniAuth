// The result of a test sign-in. Everything in it came from the school's server, so it only ever goes into text nodes; the element
// maker is passed in, which lets test/sso.test.ts check that without a browser.
export interface TestResult {
  claims: Record<string, string | number | boolean>;
  mapped: { subject: string | null; email: string | null; name: string | null; affiliation: string | null; inDomains: boolean } | null;
  /** The first thing a real sign-in would have stopped at: an error code, or "changed". */
  problem: string | null;
}

export interface Words {
  t(key: string): string;
  errorText(code: string): string;
}
export type Make = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string) => HTMLElementTagNameMap[K];

export function problemText(r: TestResult, w: Words): string | null {
  if (r.problem === null) return null;
  if (r.problem === "changed") return w.t("ssoTestChanged");
  if (r.problem === "anyPassword") return w.t("ssoTestAnyPassword");
  // The one way a person who was read is still refused: an address nobody vouches for.
  if (r.problem === "auth.errSchoolSsoFailed" && r.mapped?.email && !r.mapped.inDomains) return w.t("ssoTestUnproven");
  return w.errorText(r.problem);
}

export function testNodes(r: TestResult, make: Make, w: Words): HTMLElement[] {
  const row = (list: HTMLElement, name: string, value: string) => {
    const d = make("div");
    d.append(make("dt", name), make("dd", value));
    list.append(d);
  };
  const problem = problemText(r, w);
  const out: HTMLElement[] = [make("p", problem ?? w.t("ssoTestOk"), problem ? "msg error" : "msg ok")];
  const m = r.mapped;
  if (m) {
    const facts = make("dl", undefined, "facts");
    const none = w.t("detailNone");
    row(facts, w.t("ssoClaimSubject"), m.subject ?? none);
    row(facts, w.t("ssoClaimEmail"), m.email ?? none);
    row(facts, w.t("ssoClaimName"), m.name ?? none);
    row(facts, w.t("ssoClaimAffiliation"), m.affiliation ?? none);
    row(facts, w.t("ssoTestInDomains"), w.t(m.inDomains ? "yes" : "no"));
    out.push(facts);
  }
  const claims = Object.entries(r.claims);
  if (claims.length) {
    const fold = make("details", undefined, "fold");
    const list = make("dl", undefined, "facts mono");
    for (const [name, value] of claims) row(list, name, String(value));
    fold.append(make("summary", w.t("ssoTestClaims")), list);
    out.push(fold);
  }
  return out;
}
