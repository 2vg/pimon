// Side-effect import, the only static import of daemon/main.ts, which loads the daemon with a
// dynamic import afterwards: Node and Bun then link every child_process binding after this patch.
import { installWindowsHide } from "./windows-hide.ts";

if (process.platform === "win32") installWindowsHide();
