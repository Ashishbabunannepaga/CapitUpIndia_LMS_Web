import { describe, expect, it } from "vitest";

import { MOTION, holdProgress, originFor, pillTransform } from "./motion";

describe("holdProgress", () => {
  it("runs from 0 to 1 over the hold time and stops at 1", () => {
    expect(holdProgress(0)).toBe(0);
    expect(holdProgress(MOTION.holdMs / 2)).toBeCloseTo(0.5);
    expect(holdProgress(MOTION.holdMs)).toBe(1);
    expect(holdProgress(MOTION.holdMs * 3)).toBe(1);
  });

  it("treats bad input as no progress", () => {
    expect(holdProgress(-20)).toBe(0);
    expect(holdProgress(Number.NaN)).toBe(0);
    expect(holdProgress(500, 0)).toBe(0);
  });

  it("a tap never gets near firing", () => {
    expect(holdProgress(MOTION.tapMs)).toBeLessThan(0.5);
  });
});

describe("pillTransform", () => {
  it("moves and scales the pill using transform only", () => {
    expect(pillTransform({ left: 4, width: 100 }, 100)).toBe("translateX(4px) scaleX(1)");
    expect(pillTransform({ left: 108.256, width: 150 }, 100)).toBe("translateX(108.26px) scaleX(1.5)");
  });

  it("does not divide by zero before the pill is measured", () => {
    expect(pillTransform({ left: 10, width: 80 }, 0)).toBe("translateX(10px) scaleX(1)");
  });
});

describe("originFor", () => {
  it("grows a menu from the edge that touches its trigger", () => {
    expect(originFor("bottom", "start")).toBe("left top");
    expect(originFor("top", "start")).toBe("left bottom");
    expect(originFor("top", "end")).toBe("right bottom");
    expect(originFor("right", "start")).toBe("left top");
    expect(originFor("left")).toBe("right center");
  });
});
