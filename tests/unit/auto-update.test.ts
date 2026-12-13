import { describe, it, expect } from "vitest";
import { shouldReloadForBuild } from "@/lib/auto-update";

const base = { mine: "aaa", latest: "bbb", typing: false, modalOpen: false, alreadyReloadedFor: "" };
describe("shouldReloadForBuild", () => {
  it("reloads when a newer build is live", () => expect(shouldReloadForBuild(base)).toBe(true));
  it("never when the builds match or either is unknown (local dev)", () => {
    expect(shouldReloadForBuild({ ...base, latest: "aaa" })).toBe(false);
    expect(shouldReloadForBuild({ ...base, mine: "" })).toBe(false);
    expect(shouldReloadForBuild({ ...base, latest: "" })).toBe(false);
  });
  it("never interrupts typing or an open dialog (tries again next minute)", () => {
    expect(shouldReloadForBuild({ ...base, typing: true })).toBe(false);
    expect(shouldReloadForBuild({ ...base, modalOpen: true })).toBe(false);
  });
  it("does not loop: once reloaded for a build it will not reload for it again", () => {
    expect(shouldReloadForBuild({ ...base, alreadyReloadedFor: "bbb" })).toBe(false);
    expect(shouldReloadForBuild({ ...base, latest: "ccc", alreadyReloadedFor: "bbb" })).toBe(true);
  });
});
