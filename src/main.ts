import { run } from "./run";

run(process.env, { log: (line) => console.log(line) }).then(
  (code) => process.exit(code),
  (err) => {
    console.log(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
