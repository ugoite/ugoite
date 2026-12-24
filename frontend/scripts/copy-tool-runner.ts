const source = new URL("../src/lib/tool-runtime/runner.html", import.meta.url);
const target = new URL("../public/tool-runner.html", import.meta.url);
const sourceText = await Deno.readTextFile(source);
let targetText = "";
try {
  targetText = await Deno.readTextFile(target);
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) throw error;
}
if (targetText !== sourceText) await Deno.writeTextFile(target, sourceText);
