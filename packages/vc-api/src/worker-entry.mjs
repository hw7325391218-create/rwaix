// The first file of a thread. Not every supported Node version passes the loader of the main program on to a thread,
// so this one is JavaScript and registers tsx itself.
import { register } from "tsx/esm/api";

register();
await import("./worker.ts");
