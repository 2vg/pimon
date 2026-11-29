// Entry point. Bun links a module's whole static import graph before evaluating any of it, so
// child_process must be patched before daemon.ts (and everything it imports) is even linked.
import "./windows-hide-install.ts";
await import("./daemon.ts");
