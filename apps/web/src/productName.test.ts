import { expect, it } from "vite-plus/test";
import { productNamePlugin } from "../vite/productName.ts";

it("rewrites T3 Code to 1001 Code in source and index HTML while preserving kept upstream phrases", () => {
  const plugin = productNamePlugin();

  expect(typeof plugin.apply).toBe("function");
  const apply = plugin.apply as (config: object, env: { mode: string }) => boolean;
  expect(apply({}, { mode: "development" })).toBe(true);
  expect(apply({}, { mode: "production" })).toBe(true);
  expect(apply({}, { mode: "test" })).toBe(false);

  const transform = plugin.transform as {
    readonly handler: (code: string) => { code: string; map: null } | null;
  };
  const transformed = transform.handler(
    [
      'const heading = "Welcome to T3 Code";',
      'const link = "https://example.com/?app=T3%20Code";',
      'const store = "Install T3 Code on your phone";',
      'const mobile = "T3 Code app for iPhone and Android";',
      'const gnome = "T3 Code GNOME extension";',
      'const snap = "T3 Code SnapShots";',
    ].join("\n"),
  );
  expect(transformed).toEqual({
    code: [
      'const heading = "Welcome to 1001 Code";',
      'const link = "https://example.com/?app=1001%20Code";',
      'const store = "Install T3 Code on your phone";',
      'const mobile = "T3 Code app for iPhone and Android";',
      'const gnome = "T3 Code GNOME extension";',
      'const snap = "T3 Code SnapShots";',
    ].join("\n"),
    map: null,
  });
  expect(transform.handler('const unchanged = "1001 Code";')).toBeNull();

  const transformIndexHtml = plugin.transformIndexHtml as (html: string) => string;
  expect(transformIndexHtml("<title>T3 Code</title>")).toBe("<title>1001 Code</title>");
});
