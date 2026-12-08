import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { contrastRatio, parseColor, resolveTokens } from "../contrast";

// read with node:fs (Vitest blanks CSS modules, ?raw included)
const tokensCss = readFileSync(fileURLToPath(new URL("../../styles/tokens.css", import.meta.url)), "utf8");

const ACCENTS = ["indigo", "blue", "teal", "orange", "pink"];
const THEMES = ["light", "dark"] as const;

describe("contrast helpers", () => {
  it("parses colours", () => {
    expect(parseColor("#fff")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor("#4f46e5")).toEqual({ r: 79, g: 70, b: 229, a: 1 });
    expect(parseColor("rgba(20, 20, 15, 0.5)")).toEqual({ r: 20, g: 20, b: 15, a: 0.5 });
    expect(parseColor("nonsense")).toBeNull();
  });

  it("computes WCAG ratios", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
  });
});

describe("tokens.css contrast (≥ 4.5:1)", () => {
  for (const theme of THEMES) {
    for (const accent of ACCENTS) {
      const t = resolveTokens(tokensCss, theme, accent);
      describe(`${theme} / ${accent}`, () => {
        for (const fg of ["--text-1", "--text-2"]) {
          for (const bg of ["--bg-app", "--bg-surface"]) {
            it(`${fg} on ${bg}`, () => {
              expect(t[fg], fg).toBeTruthy();
              expect(t[bg], bg).toBeTruthy();
              expect(contrastRatio(t[fg], t[bg])).toBeGreaterThanOrEqual(4.5);
            });
          }
        }
        it("--on-accent on --accent-solid", () => {
          expect(contrastRatio(t["--on-accent"], t["--accent-solid"])).toBeGreaterThanOrEqual(4.5);
        });
        it("--accent text on --bg-app", () => {
          expect(contrastRatio(t["--accent"], t["--bg-app"])).toBeGreaterThanOrEqual(4.5);
        });
      });
    }
  }

  it("resolves theme/accent overrides by specificity and order", () => {
    expect(resolveTokens(tokensCss, "dark", "indigo")["--bg-app"]).toBe("#161616");
    expect(resolveTokens(tokensCss, "light", "teal")["--accent"]).toBe("#0f766e");
    expect(resolveTokens(tokensCss, "dark", "teal")["--accent"]).toBe("#14b8a6");
    expect(resolveTokens(tokensCss, "light", "missing")["--accent-solid"]).toBe("#4f46e5");
  });
});
