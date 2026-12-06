async function main(): Promise<void> {
  const result = await new Deno.Command("deno", {
    args: ["task", "test"],
  }).output();
  if (!result.success) throw new Error("nested task failed");
}

if (import.meta.main) await main();
