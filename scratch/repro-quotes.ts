import { openDb } from "../src/server/db.ts";
import { getQuotes } from "../src/server/quotes.ts";

openDb({ file: ":memory:" });
const codes = (process.argv[2] ?? "US.AAPL").split(",");
console.log("calling getQuotes", codes);
const { quotes, failed } = await getQuotes(codes);
console.log("RESULT", JSON.stringify(quotes), JSON.stringify(failed));
process.exit(0);
