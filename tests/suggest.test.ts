import { describe, expect, test } from "bun:test";
import { damerauLevenshtein, rankByName } from "../src/suggest";

const row = (name: string, lastUsed: string | null = null) => ({ name, lastUsed });

describe("damerauLevenshtein", () => {
  test("a transposition counts as one edit", () => {
    expect(damerauLevenshtein("auar-api", "aura-api")).toBe(1);
  });
  test("a substitution counts as one edit", () => {
    expect(damerauLevenshtein("aura-apo", "aura-api")).toBe(1);
  });
});

describe("rankByName", () => {
  const aura = [
    row("notebook", "2026-12-01T00:00:00.000Z"),
    row("aura-api", "2026-11-01T00:00:00.000Z"),
    row("aura-ui", "2026-12-20T00:00:00.000Z"),
    row("aura2.0", "2026-10-01T00:00:00.000Z"),
    row("aura2.0-diagram"),
  ];

  test("prefix matches come first, closest first", () => {
    const ranked = rankByName(aura, "aura");
    expect(ranked.filter((r) => r.suggested).map((r) => r.name)).toEqual([
      "aura-ui",
      "aura2.0",
      "aura-api",
      "aura2.0-diagram",
    ]);
    expect(ranked.filter((r) => !r.suggested).map((r) => r.name)).toEqual(["notebook"]);
    expect(ranked.map((r) => r.name).slice(0, 4)).toEqual(ranked.filter((r) => r.suggested).map((r) => r.name));
  });

  test("matching ignores case", () => {
    expect(rankByName(aura, "AURA").filter((r) => r.suggested).map((r) => r.name)).toContain("aura-api");
  });

  test("substring matches names that contain the typed text", () => {
    const ranked = rankByName([row("aura-api"), row("shop-api"), row("notebook")], "api");
    expect(ranked.filter((r) => r.suggested).map((r) => r.name).sort()).toEqual(["aura-api", "shop-api"]);
  });

  test("a transposition typo is suggested", () => {
    const ranked = rankByName([row("aura-api"), row("notebook")], "auar-api");
    expect(ranked[0]).toMatchObject({ name: "aura-api", suggested: true });
    expect(ranked[1]).toMatchObject({ name: "notebook", suggested: false });
  });

  test("typed length 4 allows distance 1 only", () => {
    const ranked = rankByName([row("aura"), row("shop")], "aurr");
    expect(ranked.find((r) => r.name === "aura")?.suggested).toBe(true);
    expect(rankByName([row("aura")], "axxx")[0].suggested).toBe(false);
  });

  test("typed length over 4 allows distance 2", () => {
    expect(rankByName([row("aura-api")], "aura-axx")[0].suggested).toBe(true);
  });

  test("nothing close leaves last-used order and suggested false", () => {
    const ranked = rankByName(aura, "zzzz");
    expect(ranked.every((r) => r.suggested === false)).toBe(true);
    expect(ranked.map((r) => r.name)).toEqual(aura.map((r) => r.name));
  });

  test("prefix beats typo", () => {
    const ranked = rankByName([row("aurr"), row("aura-api")], "aura");
    expect(ranked.map((r) => r.name)).toEqual(["aura-api", "aurr"]);
    expect(ranked.every((r) => r.suggested)).toBe(true);
  });

  test("same rank keeps last-used order", () => {
    const ranked = rankByName(
      [row("aura-ui", "2026-12-20T00:00:00.000Z"), row("aura-db", "2026-12-01T00:00:00.000Z")],
      "aura",
    );
    expect(ranked.map((r) => r.name)).toEqual(["aura-ui", "aura-db"]);
  });

  test("exact name ranks first", () => {
    const ranked = rankByName([row("aura-ui"), row("aura-api")], "aura-api");
    expect(ranked[0]).toMatchObject({ name: "aura-api", suggested: true });
  });
});
