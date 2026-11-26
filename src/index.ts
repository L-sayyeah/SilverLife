import { normalizeQuery } from "./normalize-query.ts";

const query = "   SilverLife    Agent Harness   ";

const result = normalizeQuery(query);

console.log("Original:", query);
console.log("Normalized:", result);
