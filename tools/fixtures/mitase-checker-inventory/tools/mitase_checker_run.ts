async function main(): Promise<void> {
  if (!Deno.args.length) throw new Error("expected wrapper arguments");
}

if (import.meta.main) await main();
