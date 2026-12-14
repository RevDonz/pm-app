import { expect, test } from "vitest";
import { publicVia, shareWarning } from "./pageShare";

test("a page is public by its own link or by its parent's", () => {
  expect(publicVia({ is_public: true }, undefined)).toBe("self");
  expect(publicVia({ is_public: true }, { is_public: true })).toBe("self");
  expect(publicVia({}, { is_public: true })).toBe("parent");
  expect(publicVia({ is_public: false }, { is_public: false })).toBeNull();
  expect(publicVia({}, undefined)).toBeNull(); // an api from before sharing sends no flag
});

test("the warning says who can read and how much goes with it", () => {
  expect(shareWarning(0, false)).toBe("Siapa pun yang punya tautan ini bisa membacanya tanpa masuk. Sub-halaman yang ditambahkan nanti juga ikut terbaca.");
  expect(shareWarning(3, false)).toBe("Siapa pun yang punya tautan ini bisa membacanya tanpa masuk, termasuk 3 sub-halaman. Sub-halaman yang ditambahkan nanti juga ikut terbaca.");
  expect(shareWarning(0, true)).toBe("Siapa pun yang punya tautan ini bisa membacanya tanpa masuk.");
});
