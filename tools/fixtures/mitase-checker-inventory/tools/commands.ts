async function main(): Promise<void> {
  const [command] = Deno.args;
  switch (command) {
    case "verify":
      await verifyCheck();
      break;
    case "fail":
      await failCheck();
      break;
    default:
      throw new Error("unknown command");
  }
}

async function verifyCheck(): Promise<void> {
  if (Deno.args.length < 1) {
    throw new Error("checker did not receive a command");
  }
}

async function failCheck(): Promise<void> {
  throw new Error("fixture checker failure");
}

if (import.meta.main) await main();
