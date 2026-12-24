import { expect, test } from "bun:test";
import config from "../../apps/web/next.config";

test("every web route sends clickjacking, sniffing and referrer protections", async () => {
  const rules = (await (config.headers as () => Promise<{ source: string; headers: { key: string; value: string }[] }[]>)());
  expect(rules.map((rule) => rule.source)).toEqual(["/:path*"]);
  expect(Object.fromEntries(rules[0]!.headers.map(({ key, value }) => [key, value]))).toEqual({
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  });
});
