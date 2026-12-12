import { describe, expect, it } from "vitest";
import {
  getDefaultReactionEmojiCategories,
  getDefaultReactionEmojis,
} from "./default-reaction-emojis.js";

describe("default reaction emoji snapshot", () => {
  it("contains the seven selected PiliApp categories without flags", () => {
    const categories = getDefaultReactionEmojiCategories();
    const emojis = getDefaultReactionEmojis();
    expect(Object.keys(categories)).toEqual([
      "smileysPeople",
      "animalsNature",
      "foodDrink",
      "activities",
      "travelPlaces",
      "objects",
      "symbols",
    ]);
    expect(categories.smileysPeople).toContain("😀");
    expect(categories.animalsNature).toContain("🐶");
    expect(categories.foodDrink).toContain("🍇");
    expect(categories.activities).toContain("⚽");
    expect(categories.travelPlaces).toContain("🌍");
    expect(categories.objects).toContain("👓");
    expect(categories.symbols).toContain("🏧");
    expect(emojis).not.toContain("🇹🇼");
  });

  it("ships a complete deduplicated static pool and caches it lazily", () => {
    const emojis = getDefaultReactionEmojis();
    const categories = getDefaultReactionEmojiCategories();
    expect(emojis).toHaveLength(1644);
    expect(new Set(emojis).size).toBe(1644);
    expect(getDefaultReactionEmojis()).toBe(emojis);
    expect(getDefaultReactionEmojiCategories()).toBe(categories);
    for (const entries of Object.values(categories)) {
      expect(entries.length).toBeGreaterThan(100);
      expect(
        entries.every((emoji) => emoji.length > 0 && !/\s/u.test(emoji)),
      ).toBe(true);
    }
  });
});
