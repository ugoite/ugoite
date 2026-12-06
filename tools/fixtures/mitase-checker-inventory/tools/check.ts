async function main(): Promise<void> {
  if (!Deno.args.length) throw new Error("expected checker input");
}

if (import.meta.main) await main();
