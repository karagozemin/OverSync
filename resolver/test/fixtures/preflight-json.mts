import { printPreflightJson } from "../../src/commands/preflight-report.js";

// Stubbed pass/fail/skipped outcomes whose detail/guidance carry values that
// must never leak into the JSON document.
process.exitCode = printPreflightJson([
  { name: "Ethereum Resolver Address parses correctly", status: "PASS", detail: "derived address 0xSECRETADDRESS" },
  { name: "Ethereum network matches expected network configuration", status: "FAIL", guidance: "provider said: SECRET_PROVIDER_MESSAGE" },
  { name: "Stellar stake threshold can be read", status: "SKIPPED", guidance: "env SECRET_ENV_VALUE" },
]);
