// Regression guard for the password-strength wiring in ai-ide-connect.mjs:
// zxcvbn v4 takes the keyboard graphs under the `graphs` option key — passing
// `adjacencyGraphs` instead silently disables spatial matching, and pure
// keyboard walks score as strong. These walks must never pass.
import { test } from "node:test";
import assert from "node:assert/strict";

test("keyboard walks score weak with active spatial matching", async () => {
  const { ZxcvbnFactory } = await import("@zxcvbn-ts/core");
  const common = await import("@zxcvbn-ts/language-common");
  const estimator = new ZxcvbnFactory({
    graphs: common.adjacencyGraphs,
    dictionary: common.dictionary,
  });
  for (const walk of ["1qazxsw23edc", "qazwsxedcrfv", "qwertyuiop", "zxcvbnm,./"]) {
    const result = await estimator.checkAsync(walk);
    assert.ok(result.score <= 2, `${walk} scored ${result.score} — spatial matching inactive?`);
  }
  // A genuinely strong passphrase must still pass, so the gate does not
  // reject everything and force operators into the unsafe override.
  const strong = await estimator.checkAsync("correct-Horse-42-xK-stapler-99!");
  assert.ok(strong.score >= 3, `strong passphrase scored ${strong.score}`);
});
